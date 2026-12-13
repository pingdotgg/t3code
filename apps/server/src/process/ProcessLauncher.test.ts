// oxlint-disable effecttsgo/node-builtin-import -- observes the test's real launcher and its children.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessLauncher from "./ProcessLauncher.ts";
import type { LauncherEvent } from "./processLauncherWorker.ts";

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "fails a late spawn, sends new work to a new launcher, and lets the running child finish",
  () =>
    Effect.gen(function* () {
      const workers = new Map<number, NodeChildProcess.ChildProcess>();
      const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
        "node:child_process",
      );
      const spawn = childProcess.spawn;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
            const worker = spawn(...args);
            if (worker.pid !== undefined) workers.set(worker.pid, worker);
            return worker;
          }) as typeof spawn;
          NodeModule.syncBuiltinESMExports();
        }),
        () =>
          Effect.sync(() => {
            childProcess.spawn = spawn;
            NodeModule.syncBuiltinESMExports();
          }),
      );
      const context = yield* Layer.build(Layer.effectContext(ProcessLauncher.make("500 millis")));
      const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);
      const launcher = Context.get(context, ProcessLauncher.ProcessLauncher);
      const command = ChildProcess.make(process.execPath, ["-e", "process.stdin.resume()"], {
        stdin: { stream: "pipe", endOnDone: false },
      });
      const running = yield* spawner.spawn(command);
      const worker = workers.get((yield* launcher.currentPid) ?? 0);
      assert(worker !== undefined);

      const latePid = yield* Deferred.make<number>();
      const lateExit = yield* Deferred.make<NodeJS.Signals | null>();
      const workerExited = yield* Deferred.make<void>();
      let lateId: number | undefined;
      worker.on("message", (event: LauncherEvent) => {
        if (event.type === "pid") {
          lateId = event.id;
          Deferred.doneUnsafe(latePid, Exit.succeed(event.pid));
        } else if (event.type === "exit" && event.id === lateId) {
          Deferred.doneUnsafe(lateExit, Exit.succeed(event.signal));
        }
      });
      worker.once("exit", () => Deferred.doneUnsafe(workerExited, Exit.void));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          worker.kill("SIGCONT");
        }),
      );
      expect(worker.kill("SIGSTOP")).toBe(true);

      const timeout = yield* spawner.spawn(command).pipe(Effect.flip);
      expect(yield* running.isRunning).toBe(true);
      expect(timeout.reason.cause).toHaveProperty("code", "ETIMEDOUT");
      const replacement = yield* spawner.spawn(ChildProcess.make(process.execPath, ["-e", ""]));
      expect(yield* replacement.exitCode).toBe(0);
      const replacementPid = yield* launcher.currentPid;
      assert(worker.pid !== undefined && replacementPid !== undefined);
      expect(replacementPid).not.toBe(worker.pid);
      expect(yield* launcher.pids).toEqual(new Set([worker.pid, replacementPid]));

      expect(worker.kill("SIGCONT")).toBe(true);
      expect(yield* Deferred.await(latePid)).not.toBe(running.pid);
      expect(yield* Deferred.await(lateExit)).toBe("SIGKILL");
      expect(yield* running.isRunning).toBe(true);
      yield* running.kill();
      yield* Deferred.await(workerExited);
      expect(yield* launcher.pids).toEqual(new Set([replacementPid]));
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(NodeServices.layer),
    ),
);
