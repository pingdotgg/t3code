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

it.layer(services, { excludeTestServices: true })("terminal metadata", (it) => {
  it.effect("delivers eviction across a cancelled close and an overlapping reopen", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const first = { cwd, threadId: ThreadId.make("first"), terminalId: DEFAULT_TERMINAL_ID };
      const second = { ...first, threadId: ThreadId.make("second") };
      const exitListeners = new Map<number, (event: PtyExitEvent) => void>();
      let nextPid = 9000;
      const manager = yield* makeWithOptions({
        logsDir: cwd,
        maxRetainedInactiveSessions: 1,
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

      const exited = yield* Deferred.make<void>();
      const removing = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const closedSecond = yield* Deferred.make<void>();
      const reopened = yield* Deferred.make<void>();
      const delivery: string[] = [];

      yield* Effect.acquireRelease(
        manager.subscribe((event) => {
          if (event.type === "closed" && event.threadId === second.threadId) {
            return Deferred.succeed(closedSecond, undefined);
          }
          if (
            event.type === "started" &&
            event.threadId === first.threadId &&
            event.snapshot.pid !== 9000
          ) {
            return Deferred.succeed(reopened, undefined);
          }
          return Effect.void;
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      yield* Effect.acquireRelease(
        manager.subscribeMetadata((event) => {
          if (event.type === "upsert" && event.terminal.threadId === first.threadId) {
            if (event.terminal.status === "exited") return Deferred.succeed(exited, undefined);
            return Effect.sync(() => {
              delivery.push("running");
            });
          }
          if (event.type !== "remove" || event.threadId !== first.threadId) return Effect.void;
          return Deferred.succeed(removing, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(
              Effect.sync(() => {
                delivery.push("removed");
              }),
            ),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          );
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      yield* manager.open(first);
      yield* manager.open(second);
      exitListeners.get(9000)!({ exitCode: 0, signal: null });
      yield* Deferred.await(exited);
      delivery.length = 0;
      const closing = yield* manager
        .close(second)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(removing);
      yield* Fiber.interrupt(closing);
      expect(yield* Deferred.isDone(interrupted)).toBe(false);

      const cleanup = yield* manager
        .close(second)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(closedSecond);
      const opening = yield* manager.open(first).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(reopened);
      // Let the publisher reach metadata delivery while the removal is still paused.
      yield* Effect.yieldNow;
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(cleanup);
      yield* Fiber.join(opening);
      expect(delivery).toEqual(["removed", "running"]);
    }),
  );
});
