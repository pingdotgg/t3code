import { sha256 } from "@noble/hashes/sha2";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "./HostProcess.ts";

import * as RelayClient from "./relayClient.ts";

// POSIX exec-bit checks do not apply on NTFS.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const layerHostRuntime = (env: Record<string, string> = {}, platform: NodeJS.Platform = "linux") =>
  Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, platform),
    Layer.succeed(HostProcess.Architecture, "x64"),
    Layer.succeed(HostProcess.Environment, env),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
  );

function makeHandle(exitCode = 0, output = "") {
  const stdout = output ? Stream.make(new TextEncoder().encode(output)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(100),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout,
    stderr: Stream.empty,
    all: stdout,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const layerHttpClient = (bytes: Uint8Array) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(bytes.buffer as ArrayBuffer)),
      ),
    ),
  );

const layerSpawner = (commands: Array<string>, versions: Record<string, string> = {}) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) {
          commands.push("piped-command");
          return makeHandle();
        }
        commands.push(command.command);
        if (command.args[0] === "version") {
          const version = versions[command.command] ?? RelayClient.CLOUDFLARED_VERSION;
          return makeHandle(0, `cloudflared version ${version} (built 2026-01-01-00:00 UTC)\n`);
        }
        return makeHandle();
      }),
    ),
  );

const writeExecutable = (filePath: string, contents = "cloudflared") =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.makeDirectory(filePath.slice(0, filePath.lastIndexOf("/")), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(filePath, contents);
    yield* fileSystem.chmod(filePath, 0o755);
  });

type RelayClientTestServices =
  | Layer.Success<
      ReturnType<typeof layerHostRuntime> | typeof NodeServices.layer | typeof NodeCrypto.layer
    >
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner;

const managedPathFor = (baseDir: string, version: string) =>
  `${baseDir}/tools/cloudflared/${version}/linux-x64/cloudflared`;

const renameError = (code: string, path: string) =>
  PlatformError.systemError({
    _tag: code === "EBUSY" ? "Busy" : code === "EACCES" ? "PermissionDenied" : "Unknown",
    module: "FileSystem",
    method: "rename",
    pathOrDescriptor: path,
    cause: Object.assign(new Error(code), { code }),
  });

type InstallRename = "staging" | "activation";

const makeLockedRenames = (
  fileSystem: FileSystem.FileSystem,
  input: { readonly rename: InstallRename; readonly failures: number; readonly code: string },
) =>
  Effect.gen(function* () {
    const firstAttempt = yield* Deferred.make<void>();
    const renames = { attempts: 0 };
    const locked = FileSystem.make({
      ...fileSystem,
      rename: (from, to) =>
        Effect.suspend(() => {
          if ((to.endsWith(".tmp") ? "staging" : "activation") !== input.rename) {
            return fileSystem.rename(from, to);
          }
          renames.attempts += 1;
          return renames.attempts <= input.failures
            ? Deferred.succeed(firstAttempt, undefined).pipe(
                Effect.andThen(Effect.fail(renameError(input.code, to))),
              )
            : fileSystem.rename(from, to);
        }),
    });
    return { locked, renames, firstAttempt };
  });

const testBinary = new TextEncoder().encode("test-cloudflared-binary");
const testReleaseAsset = {
  url: "https://example.test/cloudflared",
  sha256: Hex.encode(sha256(testBinary)),
  archive: "binary",
} as const;

const layerInstallRuntime = (platform: NodeJS.Platform) =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    layerHttpClient(testBinary),
    layerSpawner([]),
    layerHostRuntime({ PATH: "" }, platform),
  );

describe("RelayClient", () => {
  it.effect("cancels a contended install without removing the other installer's lock", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-cloudflared-test-" });
      const directory = `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64`;
      const lockPath = `${directory}/cloudflared.lock`;
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      yield* fileSystem.writeFileString(lockPath, "other-installer");
      const contended = yield* Deferred.make<void>();
      const manager = yield* RelayClient.makeCloudflaredRelayClient({ baseDir }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          rename: (from, to) =>
            fileSystem
              .rename(from, to)
              .pipe(
                Effect.tapError(() =>
                  to === lockPath ? Deferred.succeed(contended, undefined) : Effect.void,
                ),
              ),
        }),
      );
      const installing = yield* manager.install.pipe(Effect.forkChild);
      yield* Deferred.await(contended);
      yield* Fiber.interrupt(installing);
      expect(yield* fileSystem.readFileString(lockPath)).toBe("other-installer");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerHttpClient(new Uint8Array()),
          layerSpawner([]),
          layerHostRuntime({ PATH: "" }),
        ),
      ),
    ),
  );

  it.effect.each(["live owner", "recent legacy"] as const)("keeps a lock with a %s", (kind) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-cloudflared-test-" });
      const lockPath = `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64/cloudflared.lock`;
      const owner = `${process.pid}-still-running`;
      yield* fileSystem.makeDirectory(lockPath.slice(0, lockPath.lastIndexOf("/")), {
        recursive: true,
      });
      if (kind === "live owner") {
        yield* fileSystem.makeDirectory(lockPath);
        yield* fileSystem.writeFileString(`${lockPath}/${owner}`, "");
      } else {
        yield* fileSystem.writeFileString(lockPath, "");
      }
      const written = yield* fileSystem.stat(lockPath);
      yield* TestClock.setTime(
        Option.getOrThrow(written.mtime).getTime() + (kind === "live owner" ? 3_600_000 : 6_000),
      );
      const waiting = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      const manager = yield* RelayClient.makeCloudflaredRelayClient({
        baseDir,
        releaseAsset: testReleaseAsset,
      });
      const installing = yield* manager.install.pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: () => Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(waiting);
      yield* Fiber.interrupt(installing);
      if (kind === "live owner") {
        expect(yield* fileSystem.readDirectory(lockPath)).toEqual([owner]);
      } else {
        expect(yield* fileSystem.readFileString(lockPath)).toBe("");
      }
    }).pipe(Effect.scoped, Effect.provide(layerInstallRuntime("linux"))),
  );

  it.effect.skipIf(windowsHost)("replaces an install lock left by an exited installer", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-cloudflared-test-",
      });
      const lockPath = `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64/cloudflared.lock`;
      yield* fileSystem.makeDirectory(lockPath.slice(0, lockPath.lastIndexOf("/")), {
        recursive: true,
      });
      yield* fileSystem.makeDirectory(lockPath);
      yield* fileSystem.writeFileString(`${lockPath}/2147483647-exited-installer`, "");
      const manager = yield* RelayClient.makeCloudflaredRelayClient({
        baseDir,
        releaseAsset: testReleaseAsset,
      });

      expect(yield* manager.install).toMatchObject({ status: "available" });
      expect(yield* fileSystem.exists(lockPath)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerInstallRuntime("linux"))),
  );

  it.effect.skipIf(windowsHost)("replaces an empty install lock left by an exited installer", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-cloudflared-test-",
      });
      const lockPath = `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64/cloudflared.lock`;
      yield* fileSystem.makeDirectory(lockPath.slice(0, lockPath.lastIndexOf("/")), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(lockPath, "");
      const written = yield* fileSystem.stat(lockPath);
      const mtime = Option.getOrThrow(written.mtime).getTime();
      // File mtimes use wall time; advance the test clock past legacy expiry.
      yield* TestClock.setTime(mtime + 60 * 60 * 1_000);
      const manager = yield* RelayClient.makeCloudflaredRelayClient({
        baseDir,
        releaseAsset: testReleaseAsset,
      });

      expect(yield* manager.install).toMatchObject({ status: "available" });
      expect(yield* fileSystem.exists(lockPath)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerInstallRuntime("linux"))),
  );

  it.effect("keeps a replacement lock when a stale contender resumes cleanup", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-cloudflared-test-" });
      const lockPath = `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64/cloudflared.lock`;
      const abandoned = "2147483647-exited-installer";
      const replacement = `${process.pid}-replacement`;
      yield* fileSystem.makeDirectory(lockPath, { recursive: true });
      yield* fileSystem.writeFileString(`${lockPath}/${abandoned}`, "");
      const checked = yield* Deferred.make<void>();
      let replaced = false;
      const manager = yield* RelayClient.makeCloudflaredRelayClient({ baseDir }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readDirectory: (path) =>
            fileSystem.readDirectory(path).pipe(
              Effect.tap((entries) =>
                Effect.gen(function* () {
                  if (path !== lockPath) return;
                  if (replaced) {
                    expect(entries).toEqual([replacement]);
                    yield* Deferred.succeed(checked, undefined);
                    return;
                  }
                  replaced = true;
                  yield* fileSystem.rename(lockPath, `${lockPath}.old`);
                  yield* fileSystem.makeDirectory(lockPath);
                  yield* fileSystem.writeFileString(`${lockPath}/${replacement}`, "");
                }),
              ),
            ),
        }),
      );
      const installing = yield* manager.install.pipe(Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Fiber.interrupt(installing);
      expect(yield* fileSystem.readDirectory(lockPath)).toEqual([replacement]);
    }).pipe(Effect.scoped, Effect.provide(layerInstallRuntime("linux"))),
  );

  it.effect("releases the install lock when a download is cancelled", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-cloudflared-test-" });
      const lockPath = `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64/cloudflared.lock`;
      const downloading = yield* Deferred.make<void>();
      const manager = yield* RelayClient.makeCloudflaredRelayClient({ baseDir });
      const installing = yield* manager
        .installWithProgress((event) =>
          event.type === "progress" && event.stage === "downloading"
            ? Deferred.succeed(downloading, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(downloading);
      expect(yield* fileSystem.exists(lockPath)).toBe(true);
      yield* Fiber.interrupt(installing);
      expect(yield* fileSystem.exists(lockPath)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerHttpClient(new Uint8Array()),
          layerSpawner([]),
          layerHostRuntime({ PATH: "" }),
        ),
      ),
    ),
  );

  it.effect.skipIf(windowsHost)("releases a lock acquired while installation is cancelled", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-cloudflared-test-" });
      const lockPath = `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64/cloudflared.lock`;
      const acquired = yield* Deferred.make<void>();
      const completeWrite = yield* Deferred.make<void>();
      let pauseWrite = true;
      const manager = yield* RelayClient.makeCloudflaredRelayClient({
        baseDir,
        releaseAsset: {
          url: "https://example.test/cloudflared",
          sha256: Hex.encode(sha256(new TextEncoder().encode("test-binary"))),
          archive: "binary",
        },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          rename: (from, to) =>
            fileSystem
              .rename(from, to)
              .pipe(
                Effect.tap(() =>
                  to === lockPath && pauseWrite
                    ? Deferred.succeed(acquired, undefined).pipe(
                        Effect.andThen(Deferred.await(completeWrite)),
                      )
                    : Effect.void,
                ),
              ),
        }),
      );

      const installing = yield* manager.install.pipe(Effect.forkChild);
      yield* Deferred.await(acquired);
      const cancelling = yield* Fiber.interrupt(installing).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(completeWrite, undefined);
      yield* Fiber.join(cancelling);
      expect(yield* fileSystem.exists(lockPath)).toBe(false);

      pauseWrite = false;
      expect(yield* manager.install).toMatchObject({ status: "available" });
      expect(yield* fileSystem.exists(lockPath)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerHttpClient(new TextEncoder().encode("test-binary")),
          layerSpawner([]),
          layerHostRuntime({ PATH: "" }),
        ),
      ),
    ),
  );

  it.effect.skipIf(windowsHost)(
    "removes a staged client whose rename lands after cancellation",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const scope = yield* Effect.scope;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-cloudflared-test-",
        });
        const directory = `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64`;
        const renamePending = yield* Deferred.make<void>();
        const allowRename = yield* Deferred.make<void>();
        const renameFinished = yield* Deferred.make<void, PlatformError.PlatformError>();
        const manager = yield* RelayClient.makeCloudflaredRelayClient({
          baseDir,
          releaseAsset: testReleaseAsset,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            // Like Node's rename, the staging rename completes even if its caller is interrupted.
            rename: (from, to) =>
              to.endsWith(".tmp")
                ? Effect.forkIn(
                    Deferred.complete(
                      renameFinished,
                      Deferred.await(allowRename).pipe(Effect.andThen(fileSystem.rename(from, to))),
                    ),
                    scope,
                  ).pipe(
                    Effect.andThen(Deferred.succeed(renamePending, undefined)),
                    Effect.andThen(Deferred.await(renameFinished)),
                  )
                : fileSystem.rename(from, to),
            // Land the rename before the install temp directory is removed.
            remove: (path, options) =>
              path.endsWith(".tmp")
                ? fileSystem
                    .remove(path, options)
                    .pipe(
                      Effect.andThen(Deferred.succeed(allowRename, undefined)),
                      Effect.andThen(Deferred.await(renameFinished)),
                    )
                : fileSystem.remove(path, options),
          }),
        );

        const installing = yield* manager.install.pipe(Effect.forkChild);
        yield* Deferred.await(renamePending);
        yield* Effect.yieldNow;
        const cancelling = yield* Fiber.interrupt(installing).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(allowRename, undefined);
        yield* Fiber.join(cancelling);
        yield* Deferred.await(renameFinished);

        expect(yield* fileSystem.readDirectory(directory)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerInstallRuntime("linux"))),
  );

  it.effect.skipIf(windowsHost)(
    "downloads, verifies, validates, and atomically installs the managed executable",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-cloudflared-test-",
        });
        const bytes = new TextEncoder().encode("test-cloudflared-binary");
        const manager = yield* RelayClient.makeCloudflaredRelayClient({
          baseDir,
          releaseAsset: {
            url: "https://example.test/cloudflared",
            sha256: Hex.encode(sha256(bytes)),
            archive: "binary",
          },
        });

        const progress: Array<string> = [];
        const installed = yield* manager.installWithProgress((event) =>
          Effect.sync(() => {
            if (event.type === "progress") {
              if (progress.at(-1) !== event.stage) {
                progress.push(event.stage);
              }
            }
          }),
        );
        const managedPath = `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64/cloudflared`;
        expect(installed).toEqual({
          status: "available",
          executablePath: managedPath,
          source: "managed",
          version: RelayClient.CLOUDFLARED_VERSION,
        });
        expect(new TextDecoder().decode(yield* fileSystem.readFile(managedPath))).toBe(
          "test-cloudflared-binary",
        );
        expect(progress).toEqual([
          "checking",
          "waiting_for_lock",
          "downloading",
          "verifying",
          "installing",
          "validating",
          "activating",
        ]);
        expect(yield* manager.resolve).toEqual(installed);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerHttpClient(new TextEncoder().encode("test-cloudflared-binary")),
            layerSpawner([]),
            layerHostRuntime(),
          ),
        ),
      ),
  );

  it.effect.each(["identity", "gzip"] as const)(
    "reports byte progress with %s encoding",
    (encoding) => {
      const bytes = new Uint8Array(2 * 1024 * 1024 + 17);
      const chunkSize = 512 * 1024;
      let offset = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.length) {
            controller.close();
            return;
          }
          const nextOffset = Math.min(offset + chunkSize, bytes.length);
          controller.enqueue(bytes.subarray(offset, nextOffset));
          offset = nextOffset;
        },
      });
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-cloudflared-test-",
        });
        const manager = yield* RelayClient.makeCloudflaredRelayClient({
          baseDir,
          releaseAsset: {
            url: "https://example.test/cloudflared",
            sha256: Hex.encode(sha256(bytes)),
            archive: "binary",
          },
        });
        const byteProgress: Array<[number, number | undefined]> = [];
        yield* manager.installWithProgress((event) =>
          Effect.sync(() => {
            if (
              event.type === "progress" &&
              event.stage === "downloading" &&
              event.downloadedBytes !== undefined
            ) {
              byteProgress.push([event.downloadedBytes, event.totalBytes]);
            }
          }),
        );

        expect(byteProgress.length).toBeGreaterThan(1);
        expect(byteProgress.at(-1)).toEqual([
          bytes.length,
          encoding === "identity" ? bytes.length : undefined,
        ]);
        const downloadedValues = byteProgress.map(([downloaded]) => downloaded);
        expect(downloadedValues).toEqual(downloadedValues.toSorted((a, b) => a - b));
        expect(downloadedValues.some((downloaded) => downloaded < bytes.length)).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(body, {
                      headers: {
                        "content-length": String(2 * 1024 * 1024 + 17),
                        "content-encoding": encoding,
                      },
                    }),
                  ),
                ),
              ),
            ),
            layerSpawner([]),
            layerHostRuntime({ PATH: "" }),
          ),
        ),
      );
    },
  );

  it.effect.skipIf(windowsHost)(
    "installs when the downloaded binary's first launch is held by an antivirus scan",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-cloudflared-test-",
        });
        const scanning = yield* Deferred.make<void>();
        const manager = yield* RelayClient.makeCloudflaredRelayClient({
          baseDir,
          releaseAsset: testReleaseAsset,
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Deferred.succeed(scanning, undefined).pipe(
                Effect.andThen(Effect.sleep("25 seconds")),
                Effect.as(
                  makeHandle(
                    0,
                    `cloudflared version ${RelayClient.CLOUDFLARED_VERSION} (built 2026-01-01-00:00 UTC)\n`,
                  ),
                ),
              ),
            ),
          ),
        );

        const installing = yield* manager.install.pipe(Effect.forkChild);
        yield* Deferred.await(scanning);
        yield* TestClock.adjust("25 seconds");

        expect(yield* Fiber.join(installing)).toMatchObject({
          status: "available",
          source: "managed",
          version: RelayClient.CLOUDFLARED_VERSION,
        });
      }).pipe(Effect.scoped, Effect.provide(layerInstallRuntime("linux"))),
  );

  it.effect("rejects downloads whose checksum does not match the pinned manifest", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-cloudflared-test-",
      });
      const manager = yield* RelayClient.makeCloudflaredRelayClient({
        baseDir,
        releaseAsset: {
          url: "https://example.test/cloudflared",
          sha256: Hex.encode(sha256(new TextEncoder().encode("expected"))),
          archive: "binary",
        },
      });

      const error = yield* manager.install.pipe(Effect.flip);
      expect(error).toBeInstanceOf(RelayClient.RelayClientInstallError);
      expect(error.reason).toBe("invalid_checksum");
      expect(
        yield* fileSystem.exists(
          `${baseDir}/tools/cloudflared/${RelayClient.CLOUDFLARED_VERSION}/linux-x64/cloudflared.lock`,
        ),
      ).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerHttpClient(new TextEncoder().encode("tampered")),
          layerSpawner([]),
          layerHostRuntime(),
        ),
      ),
    ),
  );

  it.effect.skipIf(windowsHost)("serializes concurrent installs within one runtime", () => {
    const commands: Array<string> = [];
    const bytes = new TextEncoder().encode("test-cloudflared-binary");
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-cloudflared-test-",
      });
      const manager = yield* RelayClient.makeCloudflaredRelayClient({
        baseDir,
        releaseAsset: {
          url: "https://example.test/cloudflared",
          sha256: Hex.encode(sha256(bytes)),
          archive: "binary",
        },
      });

      const [first, second] = yield* Effect.all([manager.install, manager.install], {
        concurrency: "unbounded",
      });
      expect(second).toEqual(first);
      expect(commands).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerHttpClient(bytes),
          layerSpawner(commands),
          layerHostRuntime(),
        ),
      ),
    );
  });

  it.effect("observes hydrated PATH changes after the manager has been constructed", () => {
    const platform = windowsHost ? "win32" : "linux";
    const executableName = windowsHost ? "cloudflared.exe" : "cloudflared";
    const configEnv = { PATH: "" };
    const hostEnv = { PATH: "" };
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-cloudflared-test-",
      });
      const binDir = `${baseDir}/bin`;
      const executablePath = `${binDir}/${executableName}`;
      const resolvedExecutablePath = windowsHost
        ? executablePath.replaceAll("/", "\\")
        : executablePath;
      const manager = yield* RelayClient.makeCloudflaredRelayClient({
        baseDir,
      });

      const resolveWithStaleConfig = manager.resolve.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: configEnv }),
        ),
        Effect.provideService(HostProcess.Environment, hostEnv),
      );

      expect(yield* resolveWithStaleConfig).toEqual({
        status: "missing",
        version: RelayClient.CLOUDFLARED_VERSION,
      });

      yield* fileSystem.makeDirectory(binDir);
      yield* fileSystem.writeFileString(executablePath, "cloudflared");
      if (!windowsHost) yield* fileSystem.chmod(executablePath, 0o755);
      hostEnv.PATH = binDir;

      expect(yield* resolveWithStaleConfig).toEqual({
        status: "available",
        executablePath: resolvedExecutablePath,
        source: "path",
        version: RelayClient.CLOUDFLARED_VERSION,
      });

      const resolveWithOverride = manager.resolve.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: { PATH: "", T3CODE_CLOUDFLARED_PATH: executablePath },
          }),
        ),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
      );
      expect(yield* resolveWithOverride).toEqual({
        status: "available",
        executablePath,
        source: "override",
        version: RelayClient.CLOUDFLARED_VERSION,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerHttpClient(new Uint8Array()),
          layerSpawner([]),
          layerHostRuntime(configEnv, platform),
        ),
      ),
    );
  });

  describe("version selection", () => {
    const run = <A, E>(
      body: (baseDir: string) => Effect.Effect<A, E, RelayClientTestServices>,
      options: { readonly versions?: Record<string, string> } = {},
    ) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-cloudflared-test-",
        });
        return yield* body(baseDir);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerHttpClient(new Uint8Array()),
            layerSpawner([], options.versions),
            layerHostRuntime({ PATH: "" }),
          ),
        ),
      );

    it.effect.skipIf(windowsHost)("skips binaries older than the minimum version", () => {
      const versions: Record<string, string> = {};
      return run(
        (baseDir) =>
          Effect.gen(function* () {
            const oldPath = `${baseDir}/old/cloudflared`;
            const newPath = `${baseDir}/new/cloudflared`;
            yield* writeExecutable(oldPath);
            yield* writeExecutable(newPath);
            const managed = managedPathFor(baseDir, "2026.10.0");
            yield* writeExecutable(managed);
            versions[managed] = "2026.10.0";
            versions[oldPath] = "2026.10.2";
            versions[newPath] = "2026.10.3";
            const manager = yield* RelayClient.makeCloudflaredRelayClient({ baseDir });
            const env = { PATH: `${baseDir}/old:${baseDir}/new` };
            expect(
              yield* manager.resolve.pipe(
                Effect.provideService(
                  ConfigProvider.ConfigProvider,
                  ConfigProvider.fromEnv({ env }),
                ),
                Effect.provideService(HostProcess.Environment, env),
              ),
            ).toEqual({
              status: "available",
              executablePath: newPath,
              source: "path",
              version: RelayClient.CLOUDFLARED_MIN_VERSION,
            });
          }),
        { versions },
      );
    });

    it.effect.skipIf(windowsHost)(
      "finds a PATH binary through an empty entry by its absolute path",
      () =>
        run((baseDir) =>
          Effect.gen(function* () {
            const cwd = `${baseDir}/work`;
            const inCwd = `${cwd}/cloudflared`;
            yield* writeExecutable(inCwd);
            const manager = yield* RelayClient.makeCloudflaredRelayClient({ baseDir });
            const resolveWith = (searchPath: string) => {
              const env = { PATH: searchPath };
              return manager.resolve.pipe(
                Effect.provideService(
                  ConfigProvider.ConfigProvider,
                  ConfigProvider.fromEnv({ env }),
                ),
                Effect.provideService(HostProcess.Environment, env),
                Effect.provideService(HostProcess.WorkingDirectory, cwd),
              );
            };
            const found = {
              status: "available",
              executablePath: inCwd,
              source: "path",
              version: RelayClient.CLOUDFLARED_VERSION,
            };

            expect(yield* resolveWith(`:${baseDir}/missing`)).toEqual(found);
            expect(yield* resolveWith(`${baseDir}/missing:`)).toEqual(found);
            const missing = { status: "missing", version: RelayClient.CLOUDFLARED_VERSION };
            // An empty PATH searches nothing, not even the working directory.
            expect(yield* resolveWith("")).toEqual(missing);
            // A whitespace entry is not an empty one.
            expect(yield* resolveWith(` :${baseDir}/missing`)).toEqual(missing);
            expect(yield* resolveWith(`${baseDir}/missing: `)).toEqual(missing);
          }),
        ),
    );

    it.effect.skipIf(windowsHost)(
      "preserves trailing whitespace and quotes in POSIX PATH entries",
      () =>
        run((baseDir) =>
          Effect.gen(function* () {
            const trailingSpaceDir = `${baseDir}/path entry `;
            const trailingSpaceBin = `${trailingSpaceDir}/cloudflared`;
            const trailingQuoteDir = `${baseDir}/quoted"`;
            const trailingQuoteBin = `${trailingQuoteDir}/cloudflared`;
            yield* writeExecutable(trailingSpaceBin);
            yield* writeExecutable(trailingQuoteBin);
            const manager = yield* RelayClient.makeCloudflaredRelayClient({ baseDir });
            const resolveWith = (searchPath: string) => {
              const env = { PATH: searchPath };
              return manager.resolve.pipe(
                Effect.provideService(
                  ConfigProvider.ConfigProvider,
                  ConfigProvider.fromEnv({ env }),
                ),
                Effect.provideService(HostProcess.Environment, env),
              );
            };

            expect(yield* resolveWith(trailingSpaceDir)).toEqual({
              status: "available",
              executablePath: trailingSpaceBin,
              source: "path",
              version: RelayClient.CLOUDFLARED_VERSION,
            });
            expect(yield* resolveWith(trailingQuoteDir)).toEqual({
              status: "available",
              executablePath: trailingQuoteBin,
              source: "path",
              version: RelayClient.CLOUDFLARED_VERSION,
            });
          }),
        ),
    );

    it.effect.skipIf(windowsHost)("reports an outdated override as missing", () => {
      const versions: Record<string, string> = {};
      return run(
        (baseDir) =>
          Effect.gen(function* () {
            const overridePath = `${baseDir}/override/cloudflared`;
            yield* writeExecutable(overridePath);
            versions[overridePath] = "2026.10.2";
            const manager = yield* RelayClient.makeCloudflaredRelayClient({ baseDir });
            const env = { PATH: "", T3CODE_CLOUDFLARED_PATH: overridePath };
            const withEnv = Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env }),
            );
            expect(yield* manager.resolve.pipe(withEnv)).toEqual({
              status: "missing",
              version: RelayClient.CLOUDFLARED_VERSION,
            });
            const error = yield* manager.install.pipe(withEnv, Effect.flip);
            expect(error.reason).toBe("override_missing");
          }),
        { versions },
      );
    });

    it.effect.skipIf(windowsHost)(
      "prefers the pinned release, then the newest older managed release, then PATH",
      () => {
        const versions: Record<string, string> = {};
        return run(
          (baseDir) =>
            Effect.gen(function* () {
              const fileSystem = yield* FileSystem.FileSystem;
              const pathBinary = `${baseDir}/bin/cloudflared`;
              const older = managedPathFor(baseDir, "2025.9.0");
              const newer = managedPathFor(baseDir, "2026.1.0");
              const pinned = managedPathFor(baseDir, RelayClient.CLOUDFLARED_VERSION);
              const newerServer = managedPathFor(baseDir, "2099.1.0");
              const olderBackupFile = `${baseDir}/tools/cloudflared/backup-of-2025.8.0.txt`;
              const newerBackupFile = `${baseDir}/tools/cloudflared/backup-of-2026.10.2.txt`;
              const nonDirectoryVersion = `${baseDir}/tools/cloudflared/2026.10.3`;
              versions[newerServer] = "2099.1.0";
              yield* writeExecutable(newerServer);
              versions[pathBinary] = "2026.10.3";
              versions[older] = "2025.9.0";
              versions[newer] = "2026.10.3";
              yield* writeExecutable(pathBinary);
              yield* writeExecutable(older);
              yield* writeExecutable(newer);
              yield* fileSystem.writeFileString(olderBackupFile, "keep-older");
              yield* fileSystem.writeFileString(newerBackupFile, "keep-newer");
              yield* fileSystem.writeFileString(nonDirectoryVersion, "not-a-release-dir");
              const manager = yield* RelayClient.makeCloudflaredRelayClient({ baseDir });
              const resolveWith = manager.resolve.pipe(
                Effect.provideService(
                  ConfigProvider.ConfigProvider,
                  ConfigProvider.fromEnv({ env: { PATH: `${baseDir}/bin` } }),
                ),
                Effect.provideService(HostProcess.Environment, { PATH: `${baseDir}/bin` }),
              );

              expect(yield* resolveWith).toMatchObject({ source: "managed", version: "2026.10.3" });

              yield* writeExecutable(pinned);
              expect(yield* resolveWith).toMatchObject({
                executablePath: pinned,
                source: "managed",
                version: RelayClient.CLOUDFLARED_VERSION,
              });

              yield* manager.pruneManagedVersions;
              expect(
                (yield* fileSystem.readDirectory(`${baseDir}/tools/cloudflared`)).sort(),
              ).toEqual([
                "2026.1.0",
                "2026.10.3",
                RelayClient.CLOUDFLARED_VERSION,
                "2099.1.0",
                "backup-of-2025.8.0.txt",
                "backup-of-2026.10.2.txt",
              ]);

              yield* fileSystem.remove(pinned);
              expect(yield* resolveWith).toMatchObject({ source: "managed", version: "2026.10.3" });
              yield* fileSystem.remove(`${baseDir}/tools/cloudflared/2026.1.0`, {
                recursive: true,
              });
              expect(yield* resolveWith).toMatchObject({ source: "path", version: "2026.10.3" });
            }),
          { versions },
        );
      },
    );

    it.effect.skipIf(windowsHost)(
      "keeps a self-updated managed binary as a fallback but still installs the pin",
      () => {
        const versions: Record<string, string> = {};
        return run(
          (baseDir) =>
            Effect.gen(function* () {
              const pinned = managedPathFor(baseDir, RelayClient.CLOUDFLARED_VERSION);
              versions[pinned] = "2026.10.3";
              yield* writeExecutable(pinned);
              const manager = yield* RelayClient.makeCloudflaredRelayClient({ baseDir });
              const resolved = yield* manager.resolve;
              expect(resolved).toEqual({
                status: "available",
                executablePath: pinned,
                source: "managed",
                version: "2026.10.3",
              });
              expect(
                resolved.status === "available" && RelayClient.isPinnedManagedRelayClient(resolved),
              ).toBe(false);
            }),
          { versions },
        );
      },
    );
  });

  it("orders and parses cloudflared versions", () => {
    expect(
      RelayClient.parseCloudflaredVersionOutput(
        "cloudflared version 2026.5.2 (built 2026-05-20-10:00 UTC)",
      ),
    ).toBe("2026.5.2");
    expect(RelayClient.parseCloudflaredVersionOutput("Incorrect Usage")).toBeNull();
    expect(RelayClient.compareCloudflaredVersions("2025.10.0", "2025.6.1")).toBeGreaterThan(0);
    expect(RelayClient.compareCloudflaredVersions("2023.8.2", "2025.6.1")).toBeLessThan(0);
  });

  it.effect.each([
    ["linux", "EBUSY"],
    ["win32", "EXDEV"],
  ] as const)("fails staging at once on %s for %s", ([platform, code]) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-cloudflared-test-",
      });
      const { locked, renames } = yield* makeLockedRenames(fileSystem, {
        rename: "staging",
        failures: Infinity,
        code,
      });
      const manager = yield* RelayClient.makeCloudflaredRelayClient({
        baseDir,
        releaseAsset: testReleaseAsset,
      }).pipe(Effect.provideService(FileSystem.FileSystem, locked));

      const error = yield* manager.install.pipe(Effect.flip);

      expect(error.message).toBe("Could not stage the relay client.");
      expect(renames.attempts).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(layerInstallRuntime(platform))),
  );
});
