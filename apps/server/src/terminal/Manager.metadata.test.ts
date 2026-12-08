import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_TERMINAL_ID, ThreadId } from "@t3tools/contracts";
import type { PtyExitEvent } from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions } from "./Manager.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node)));

const createManager = (overrides: Partial<Parameters<typeof makeWithOptions>[0]> = {}) =>
  Effect.gen(function* () {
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
      ...overrides,
    }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));

    const input = (threadId: string) => ({
      cwd,
      threadId: ThreadId.make(threadId),
      terminalId: DEFAULT_TERMINAL_ID,
    });
    return { manager, input, exitListeners, cwd };
  });

it.layer(services, { excludeTestServices: true })("terminal metadata", (it) => {
  it.effect("recovers a stalled metadata feed with a snapshot and later changes", () =>
    Effect.gen(function* () {
      const { manager, input } = yield* createManager();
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

  it.effect("marks a prompt holding typed text until it is submitted or cancelled", () =>
    Effect.gen(function* () {
      const { manager, input } = yield* createManager();
      const typed = input("typed");
      const cancelled = input("cancelled");
      const scripted = input("scripted");
      yield* manager.open(typed);
      yield* manager.open(cancelled);
      yield* manager.open(scripted);
      yield* manager.write({ ...typed, data: "c" });
      yield* manager.write({ ...cancelled, data: "c" });
      yield* manager.write({ ...cancelled, data: "\x03" });
      yield* manager.write({ ...scripted, data: " pwd\r", projectScript: true });
      yield* manager.write({ ...scripted, data: "\x1b[I" });

      const summaries = yield* manager.listMetadata;
      const hasPendingInput = (threadId: string) =>
        summaries.find((summary) => summary.threadId === threadId)?.hasPendingInput;
      expect(hasPendingInput(typed.threadId)).toBe(true);
      expect(hasPendingInput(cancelled.threadId)).toBe(false);
      expect(hasPendingInput(scripted.threadId)).toBe(false);
    }),
  );

  it.effect("treats a shell that ran a line as moved until its live cwd is the launch one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let shellCwd: string | null = null;
      let cwdReads = 0;
      const { manager, input, cwd } = yield* createManager({
        shellCwd: () => Effect.sync(() => (cwdReads++, shellCwd)),
        subprocessInspector: () =>
          Effect.succeed({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
      });
      const moved = input("moved");
      const home = yield* fs.realPath(cwd);
      const cwdChanged = Effect.map(
        manager.listMetadata,
        (summaries) => summaries.find((summary) => summary.threadId === moved.threadId)?.cwdChanged,
      );
      // Each poll also queries the real process table, so step the clock until one has run.
      const tickUntil = (done: () => Effect.Effect<boolean>) =>
        TestClock.adjust("1 second").pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.andThen(Effect.suspend(done)),
          Effect.repeat({ until: (value) => value }),
        );

      yield* manager.open(moved);
      yield* manager.write({ ...moved, data: " cd sub\r", projectScript: true });
      expect(yield* cwdChanged).toBe(true);
      // A platform that cannot read the shell's cwd never clears it.
      yield* tickUntil(() => Effect.succeed(cwdReads > 0));
      expect(yield* cwdChanged).toBe(true);
      shellCwd = home;
      yield* tickUntil(() => Effect.map(cwdChanged, (value) => value === false));
      yield* manager.write({ ...moved, data: "cd sub\r" });
      expect(yield* cwdChanged).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
