import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as VibeInstallation from "./VibeInstallation.ts";

it.effect("finds Vibe immediately after uv installs it on PATH", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vibe-install-" });
    const suffix = platform === "win32" ? ".exe" : "";
    const writeExecutable = (name: string) => {
      const binary = path.join(directory, name + suffix);
      return fs.writeFileString(binary, "test").pipe(Effect.andThen(fs.chmod(binary, 0o755)));
    };
    yield* writeExecutable("uv");
    const dependencies = Layer.mergeAll(
      SecureRandom.layerWebCrypto,
      NodeServices.layer,
      Layer.succeed(HostProcess.Environment, { PATH: directory }),
      Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
        exitCode: () =>
          writeExecutable("vibe-app-server").pipe(
            Effect.as(ChildProcessSpawner.ExitCode(0)),
            Effect.orDie,
          ),
      }),
    );
    yield* Effect.gen(function* () {
      const installer = yield* VibeInstallation.VibeInstallation;
      const started = yield* installer.start;
      expect(started.phase).toBe("downloading");
      const terminal = yield* installer.changes.pipe(
        Stream.filter(
          (state) => state.operationId === started.operationId && state.phase !== "downloading",
        ),
        Stream.runHead,
      );
      expect(Option.getOrThrow(terminal).phase).toBe("succeeded");
    }).pipe(Effect.provide(VibeInstallation.layer.pipe(Layer.provideMerge(dependencies))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
