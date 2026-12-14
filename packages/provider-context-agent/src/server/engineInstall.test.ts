import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  EngineInstallState,
  EngineSource,
  makeEngineInstall,
  pinnedEngine,
  resolveEngineSource,
} from "./engineInstall.ts";
import type { EngineRelease } from "./engineRelease.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

/** Writes a stand-in engine at `file` that reports `reports` as its version. */
const writeFakeEngine = Effect.fn(function* (file: string, reports: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, `#!/bin/sh\necho "context-agent ${reports} (stable, test)"\n`);
  yield* fs.chmod(file, 0o755);
});

/** A release archive whose `context-agent` reports `reports` as its version, and its sha256. */
const releaseArchive = Effect.fn(function* (reports: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped();
  yield* writeFakeEngine(path.join(directory, "context-agent"), reports);
  const archive = path.join(directory, "engine.tar.gz");
  yield* spawner.string(
    ChildProcess.make("tar", ["-czf", archive, "-C", directory, "context-agent"]),
  );
  const bytes = yield* fs.readFile(archive);
  const digest = yield* Digest.Digest;
  return { bytes, sha256: yield* digest.digestHex(Digest.sha256, bytes) };
}, Effect.provide(Digest.layerWebCrypto));

const release = (sha256: string): EngineRelease => ({
  version: "9.9.9",
  repository: "example/engine",
  sha256: { "darwin-test": sha256 },
});

/** The installer of `release` under `baseDir`, served `bytes` for every download it asks for. */
const installerServing = Effect.fn(function* (
  baseDir: string,
  pinned: EngineRelease,
  bytes: Uint8Array,
  asked: Array<string>,
) {
  const path = yield* Path.Path;
  const engine = Option.getOrThrow(
    pinnedEngine({ path, baseDir, release: pinned, platform: "darwin", arch: "test" }),
  );
  const install = yield* makeEngineInstall({
    engine,
    environment: yield* HostProcess.Environment,
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        asked.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(new Blob([new Uint8Array(bytes)]))),
        );
      }),
    ),
  );
  return { engine, install, tools: path.dirname(engine.directory) };
});

describe("context-agent engine install", () => {
  it.effect.skipIf(windowsHost)(
    "runs a configured command that resolves, and the pinned engine instead of a missing one",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const own = path.join(directory, "my-context-agent");
        yield* writeFakeEngine(own, "0.0.1");
        const pinned = pinnedEngine({
          path,
          baseDir: directory,
          release: release("0".repeat(64)),
          platform: "darwin",
          arch: "test",
        });
        const source = (configuredCommand: Option.Option<string>, pin = pinned) =>
          resolveEngineSource({ configuredCommand, pinned: pin, environment: { PATH: "" } });
        const pinnedSource = EngineSource.Pinned({ engine: Option.getOrThrow(pinned) });

        assert.deepStrictEqual(
          yield* source(Option.some(own)),
          EngineSource.Configured({ command: own }),
        );
        assert.deepStrictEqual(
          yield* source(Option.some(path.join(directory, "gone"))),
          pinnedSource,
        );
        assert.deepStrictEqual(yield* source(Option.none()), pinnedSource);
        // Without an asset for the platform, the configured command stays, found or not.
        assert.deepStrictEqual(
          yield* source(Option.some("gone"), Option.none()),
          EngineSource.Configured({ command: "gone" }),
        );
        assert.deepStrictEqual(yield* source(Option.none(), Option.none()), EngineSource.OnPath());
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(windowsHost)(
    "downloads, checks and installs the pinned engine once, and removes other versions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const archive = yield* releaseArchive("9.9.9");
        const older = path.join(baseDir, "tools", "context-agent", "1.0.0");
        yield* fs.makeDirectory(older, { recursive: true });
        const asked: Array<string> = [];
        const { engine, install, tools } = yield* installerServing(
          baseDir,
          release(archive.sha256),
          archive.bytes,
          asked,
        );

        assert.isTrue(EngineInstallState.$is("Missing")(yield* install.state));
        assert.strictEqual(yield* install.ensure, engine.executable);
        assert.strictEqual(yield* install.ensure, engine.executable);
        assert.deepStrictEqual(asked, [
          "https://github.com/example/engine/releases/download/9.9.9/context-agent-9.9.9-darwin-test.tar.gz",
        ]);
        assert.isTrue(EngineInstallState.$is("Installed")(yield* install.state));
        assert.deepStrictEqual(yield* fs.readDirectory(tools), ["9.9.9"]);
        assert.deepStrictEqual(yield* fs.readDirectory(engine.directory), ["context-agent"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(windowsHost)(
    "installs nothing when the download is not the pinned asset or the engine another version",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pinnedArchive = yield* releaseArchive("9.9.9");
        const otherVersion = yield* releaseArchive("1.2.3");
        const failures = [
          // A working engine of the pinned version, but not the bytes the pin names.
          { pinned: release("0".repeat(64)), served: pinnedArchive.bytes },
          // The pinned asset, whose engine reports another version.
          { pinned: release(otherVersion.sha256), served: otherVersion.bytes },
        ];
        for (const { pinned, served } of failures) {
          const baseDir = yield* fs.makeTempDirectoryScoped();
          const { install, tools } = yield* installerServing(baseDir, pinned, served, []);
          const exit = yield* Effect.exit(install.ensure);
          assert.isTrue(Exit.isFailure(exit));
          assert.isTrue(EngineInstallState.$is("Failed")(yield* install.state));
          assert.deepStrictEqual(yield* fs.readDirectory(tools), []);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(windowsHost)("awaitInstalled waits until installation succeeds or fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const archive = yield* releaseArchive("9.9.9");
      const downloadStarted = yield* Deferred.make<void>();
      const releaseDownload = yield* Deferred.make<void>();
      const engine = Option.getOrThrow(
        pinnedEngine({
          path,
          baseDir,
          release: release(archive.sha256),
          platform: "darwin",
          arch: "test",
        }),
      );
      const install = yield* makeEngineInstall({
        engine,
        environment: yield* HostProcess.Environment,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(downloadStarted, undefined);
              yield* Deferred.await(releaseDownload);
              return HttpClientResponse.fromWeb(
                request,
                new Response(new Blob([new Uint8Array(archive.bytes)])),
              );
            }),
          ),
        ),
      );

      const waiter = yield* install.awaitInstalled.pipe(Effect.forkChild);
      const installer = yield* install.ensure.pipe(Effect.forkChild);
      yield* Deferred.await(downloadStarted);
      assert.isUndefined(waiter.pollUnsafe());

      yield* Deferred.succeed(releaseDownload, undefined);
      assert.strictEqual(yield* Fiber.join(installer), engine.executable);
      assert.strictEqual(yield* Fiber.join(waiter), engine.executable);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
