import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as CheckpointWorker from "./CheckpointWorker.ts";

const ref = (ordinal: number) => CheckpointRef.make(`refs/t3/checkpoints/worker/${ordinal}`);
const notLocal = Effect.die("ran in the server");

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(
      ChildProcess.make("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd }),
    ),
  );

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("CheckpointWorker", () => {
  it.live("captures and summarizes a turn in the worker, and in the server without one", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      const cwd = `${root}/repo`;
      yield* fileSystem.makeDirectory(cwd);
      yield* git(cwd, "init", "-q");
      yield* fileSystem.writeFileString(`${cwd}/a.txt`, "one\n");
      yield* git(cwd, "add", ".");
      yield* git(cwd, "commit", "-qm", "init");

      // The worker's first output says that it is ready.
      const ready = yield* Deferred.make<void>();
      let worker: ChildProcessSpawner.ChildProcessHandle | undefined;
      const observed = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (native) =>
          ChildProcessSpawner.make((command) =>
            Effect.map(native.spawn(command), (child) => {
              worker = child;
              return ChildProcessSpawner.makeHandle({
                ...child,
                stdout: child.stdout.pipe(
                  // Pulled only once the message before it was handled.
                  Stream.flatMap((chunk) =>
                    Stream.concat(
                      Stream.make(chunk),
                      Stream.fromEffectDrain(Deferred.succeed(ready, undefined)),
                    ),
                  ),
                ),
              });
            }),
          ),
        ),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const service = yield* CheckpointWorker.CheckpointWorker;
        const capture = (ordinal: number, local = notLocal as Effect.Effect<null>) =>
          service.captureCheckpoint(
            { cwd, checkpointRef: ref(ordinal), previousCheckpointRef: ref(ordinal - 1) },
            local,
          );

        expect(yield* capture(1, Effect.succeed(null))).toBeNull();
        expect(yield* git(cwd, "for-each-ref", "refs/t3")).toBe("");

        yield* service.warm;
        yield* Deferred.await(ready);
        expect(yield* service.discoverFolders(root, notLocal)).toEqual([
          { path: cwd, name: "repo", discovered: true },
        ]);
        expect(yield* capture(1)).toBeNull();
        yield* fileSystem.writeFileString(`${cwd}/a.txt`, "one\ntwo\n");
        const range = yield* capture(2);
        expect(range?.to).toBe((yield* git(cwd, "rev-parse", ref(2))).trim());
        const refs = { cwd, fromCheckpointRef: ref(1), toCheckpointRef: ref(2) };
        expect(
          yield* service.diffCheckpoints(
            { ...refs, fallbackFromToHead: false, ignoreWhitespace: false, format: "numstat" },
            notLocal,
          ),
        ).toBe("1\t0\ta.txt\0");
        expect(yield* service.listAuthoredPaths(refs, notLocal)).toBeNull();
        expect(
          (yield* Metric.snapshot).filter(({ id }) => id === "t3_git_commands_total"),
        ).not.toEqual([]);

        const failed = yield* Effect.flip(
          service.captureCheckpoint({ cwd: root, checkpointRef: ref(3) }, notLocal),
        );
        expect(failed._tag).toBe("VcsUnsupportedOperationError");

        // An interrupted capture has let go of the folder by the time its caller goes on.
        const interrupted = yield* capture(4).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(interrupted);
        expect(
          (yield* fileSystem.readDirectory(`${cwd}/.git`)).filter((name) =>
            name.startsWith("t3-checkpoint-index-"),
          ),
        ).toEqual([]);

        // A capture the worker dies under is taken again by the server.
        const lost = yield* capture(5, Effect.succeed(null)).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* worker!.kill({ killSignal: "SIGKILL" });
        expect(yield* Fiber.join(lost)).toBeNull();
      }).pipe(
        Effect.provide(
          CheckpointWorker.layer.pipe(
            Layer.provide(observed),
            Layer.provide(ServerConfig.layerTest(root, `${root}/home`)),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
