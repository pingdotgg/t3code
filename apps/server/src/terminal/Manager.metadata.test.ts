import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_TERMINAL_ID, ThreadId } from "@t3tools/contracts";
import type { PtyExitEvent } from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions } from "./Manager.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node)));

const createManager = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const exitListeners = new Map<number, (event: PtyExitEvent) => void>();
  let nextPid = 9000;
  const manager = yield* makeWithOptions({
    logsDir: cwd,
    maxRetainedInactiveSessions: 2,
    processKillGraceMs: 0,
    ptyAdapter: {
      spawn: () =>
        Effect.sync(() => {
          const pid = nextPid++;
          return {
            pid,
            write: () => {},
            resize: () => {},
            kill: () => exitListeners.get(pid)?.({ exitCode: 0, signal: null }),
            onData: () => () => {},
            onExit: (listener: (event: PtyExitEvent) => void) => {
              exitListeners.set(pid, listener);
              return () => exitListeners.delete(pid);
            },
          };
        }),
    },
    foregroundProcessGroup: (pid) => Effect.succeed(pid),
  }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));

  const input = (threadId: string) => ({
    cwd,
    threadId: ThreadId.make(threadId),
    terminalId: DEFAULT_TERMINAL_ID,
  });
  return { manager, input, exitListeners };
});

it.layer(services, { excludeTestServices: true })("terminal metadata", (it) => {
  it.effect.each([
    { name: "delivers both removals after a cancelled close", reenter: false },
    { name: "lets a removal listener reopen the terminal", reenter: true },
  ])("$name", ({ reenter }) =>
    Effect.gen(function* () {
      const { manager, input, exitListeners } = yield* createManager;
      const first = input("first");
      const second = input("second");
      const third = input("third");

      const firstExited = yield* Deferred.make<void>();
      const secondExited = yield* Deferred.make<void>();
      const removing = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const closedSecond = yield* Deferred.make<void>();
      const reopened = yield* Deferred.make<void>();
      const delivery: string[] = [];

      yield* Effect.acquireRelease(
        manager.subscribe((event) =>
          event.type === "closed" && event.threadId === second.threadId
            ? Deferred.succeed(closedSecond, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      yield* Effect.acquireRelease(
        manager.subscribeMetadata((event) =>
          Effect.gen(function* () {
            if (event.type === "upsert") {
              const { threadId, status, pid } = event.terminal;
              if (status === "exited" && threadId === first.threadId)
                yield* Deferred.succeed(firstExited, undefined);
              if (status === "exited" && threadId === second.threadId)
                yield* Deferred.succeed(secondExited, undefined);
              if (status === "running" && threadId === first.threadId && pid !== 9000) {
                delivery.push("reopened");
                yield* Deferred.succeed(reopened, undefined);
              }
            }
            if (event.type !== "remove") return;
            if (event.threadId === first.threadId) {
              yield* Deferred.succeed(removing, undefined);
              yield* Deferred.await(resume);
              delivery.push("evicted");
              if (reenter) yield* manager.open(first).pipe(Effect.orDie);
            }
            if (event.threadId === second.threadId) delivery.push("closed");
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );

      yield* manager.open(first);
      yield* manager.open(second);
      yield* manager.open(third);
      exitListeners.get(9000)!({ exitCode: 0, signal: null });
      yield* Deferred.await(firstExited);
      exitListeners.get(9001)!({ exitCode: 0, signal: null });
      yield* Deferred.await(secondExited);

      const evicting = yield* manager
        .close(third)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(removing);
      const closing = yield* manager
        .close(second)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(closedSecond);
      yield* Fiber.interrupt(closing);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(evicting);
      if (!reenter) yield* manager.open(first);
      yield* Deferred.await(reopened);
      expect(delivery).toEqual(["evicted", "closed", "reopened"]);
    }),
  );
  it.effect("keeps separate registrations for the same terminal event listener", () =>
    Effect.gen(function* () {
      const { manager, input } = yield* createManager;
      const terminal = input("shared");
      let calls = 0;
      const listener = () =>
        Effect.sync(() => {
          calls += 1;
        });
      const first = yield* manager.subscribe(listener);
      const second = yield* manager.subscribe(listener);
      yield* Effect.addFinalizer(() => Effect.sync(second));

      yield* manager.open(terminal);
      expect(calls).toBe(2);
      first();
      yield* manager.close(terminal);
      expect(calls).toBe(3);
    }),
  );

  it.effect("recovers a stalled metadata feed with a snapshot and later changes", () =>
    Effect.gen(function* () {
      const { manager, input } = yield* createManager;
      const initial = input("initial");
      const churn = input("churn");
      const marker = input("marker");
      const later = input("later");
      const stalled = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const observed = yield* Deferred.make<void>();
      const afterSnapshot = yield* Deferred.make<void>();
      let snapshots = 0;
      const ids = new Set<string>();

      yield* Effect.acquireRelease(
        manager.subscribeMetadata((event) =>
          Effect.gen(function* () {
            if (event.type === "snapshot") {
              snapshots += 1;
              ids.clear();
              for (const terminal of event.terminals) ids.add(terminal.threadId);
              if (ids.has(marker.threadId)) {
                yield* manager.close(initial).pipe(Effect.orDie);
                yield* manager.open(later).pipe(Effect.orDie);
                yield* Deferred.succeed(observed, undefined);
              }
            } else if (event.type === "upsert") {
              const { threadId } = event.terminal;
              ids.add(threadId);
              if (threadId === initial.threadId) {
                yield* Deferred.succeed(stalled, undefined);
                yield* Deferred.await(resume);
              }
              if (threadId === marker.threadId) yield* Deferred.succeed(observed, undefined);
              if (threadId === later.threadId) yield* Deferred.succeed(afterSnapshot, undefined);
            } else {
              ids.delete(event.threadId);
            }
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );

      yield* manager.open(initial);
      yield* Deferred.await(stalled);
      for (let index = 0; index < 160; index += 1) {
        yield* manager.open(churn);
        yield* manager.close(churn);
      }
      yield* manager.open(marker);
      yield* Deferred.succeed(resume, undefined);
      yield* Deferred.await(observed);
      expect(snapshots).toBe(2);
      yield* Deferred.await(afterSnapshot);
      expect([...ids]).toEqual([marker.threadId, later.threadId]);
    }),
  );
});
