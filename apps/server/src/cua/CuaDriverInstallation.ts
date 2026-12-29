// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest.
import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import type { CuaInstallStatus } from "@t3tools/contracts/cua";
import { cuaDriverRelease, type CuaDriverRelease } from "@t3tools/shared/cuaDriverRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import { openZipArchive } from "../zipArchive.ts";

export class CuaDriverInstallError extends Schema.TaggedError<CuaDriverInstallError>()(
  "CuaDriverInstallError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}
const isInstallError = Schema.is(CuaDriverInstallError);
const wrapFailure = (detail: string) => (cause: unknown) =>
  isInstallError(cause) ? cause : new CuaDriverInstallError({ detail, cause });

/**
 * The pinned Cua Driver for a server that runs without the desktop app. The
 * desktop bundles the same release in its resources; a standalone `t3` server
 * downloads it into T3's home the first time a session needs it.
 */
export class CuaDriverInstallation extends Context.Service<
  CuaDriverInstallation,
  {
    /** Path of the installed executable, installing it first when missing. */
    readonly executable: Effect.Effect<string, CuaDriverInstallError>;
    /** Current installation state and download progress. */
    readonly status: Effect.Effect<CuaInstallStatus>;
    /** Proactively install (or reinstall) the pinned release and return its resulting status. */
    readonly ensureInstalled: (options?: {
      readonly reinstall?: boolean | undefined;
    }) => Effect.Effect<CuaInstallStatus>;
    /** Subscribe to installation progress updates. */
    readonly onStatusChange: (listener: (status: CuaInstallStatus) => void) => () => void;
  }
>()("t3/cua/CuaDriverInstallation") {}

export const make = Effect.fn("CuaDriverInstallation.make")(function* (options: {
  readonly baseDir: string;
  readonly release?: CuaDriverRelease | null;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const release =
    options.release === undefined ? cuaDriverRelease(platform, arch) : options.release;
  const installRoot = path.join(options.baseDir, "tools", "cua-driver");
  const gate = yield* Semaphore.make(1);
  const listeners = new Set<(status: CuaInstallStatus) => void>();
  let currentStatus: CuaInstallStatus =
    release === null
      ? {
          state: "unsupported",
          detail: `Cua publishes no driver for ${platform}-${arch}.`,
        }
      : {
          state: "not-installed",
          version: release.version,
          totalBytes: release.bytes,
        };
  let lastProgressEmitMs = 0;

  const setStatus = (next: CuaInstallStatus, force = true) => {
    currentStatus = next;
    const now = performance.now();
    if (!force && now - lastProgressEmitMs < 200) return;
    lastProgressEmitMs = now;
    for (const listener of listeners) {
      try {
        listener(next);
      } catch {
        // Best-effort progress listeners.
      }
    }
  };

  // The version directory appears by one rename of a fully unpacked tree, so
  // its executable is the complete-install marker.
  const installed = (release: CuaDriverRelease) => {
    const executable = path.join(installRoot, release.version, release.executable);
    return fs.exists(executable).pipe(
      Effect.map((exists) => (exists ? Option.some(executable) : Option.none<string>())),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  };

  const download = Effect.fn("CuaDriverInstallation.download")(
    function* (release: CuaDriverRelease, archivePath: string) {
      const response = yield* http
        .execute(HttpClientRequest.get(release.url))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const hash = NodeCrypto.createHash("sha256");
      let bytes = 0;
      setStatus(
        {
          state: "downloading",
          version: release.version,
          downloadedBytes: 0,
          totalBytes: release.bytes,
        },
        true,
      );
      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          Effect.suspend(() => {
            bytes += chunk.byteLength;
            if (bytes > release.bytes) {
              return Effect.fail(
                new CuaDriverInstallError({
                  detail: "The Cua Driver download was larger than the pinned release.",
                }),
              );
            }
            hash.update(chunk);
            setStatus(
              {
                state: "downloading",
                version: release.version,
                downloadedBytes: bytes,
                totalBytes: release.bytes,
              },
              false,
            );
            return Effect.void;
          }),
        ),
        Stream.run(fs.sink(archivePath, { flag: "wx", mode: 0o600 })),
      );
      if (bytes !== release.bytes || hash.digest("hex") !== release.sha256) {
        return yield* new CuaDriverInstallError({
          detail:
            "The Cua Driver download failed its size or SHA-256 check. Nothing was installed.",
        });
      }
    },
    Effect.timeout("10 minutes"),
    Effect.mapError(
      wrapFailure(
        "Could not download Cua Driver from GitHub. Check this machine's network access.",
      ),
    ),
  );

  const unsafeEntry = new CuaDriverInstallError({
    detail: "The Cua Driver archive contains an unexpected or unsafe entry.",
  });
  const isSafeRelative = (relative: string) => {
    const parts = relative.replace(/\/$/u, "").split("/");
    return (
      relative.length > 0 &&
      !relative.startsWith("/") &&
      !relative.includes("\\") &&
      parts.every((part) => part !== "" && part !== "." && part !== ".." && !part.includes(":"))
    );
  };

  // Linux and macOS archives are flat tarballs; `tar` lists them first so an
  // entry outside the destination never reaches the disk.
  const extractTar = Effect.fn("CuaDriverInstallation.extractTar")(function* (
    archivePath: string,
    destination: string,
  ) {
    const tar = (args: ReadonlyArray<string>) =>
      ChildProcess.make("tar", args, { stdin: "ignore", stderr: "ignore" });
    const unpackFailure = wrapFailure("Could not unpack Cua Driver with tar.");
    const run = (args: ReadonlyArray<string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(tar(args)).pipe(Effect.mapError(unpackFailure));
          const [output, exitCode] = yield* Effect.all([
            child.stdout.pipe(Stream.decodeText(), Stream.mkString, Effect.mapError(unpackFailure)),
            child.exitCode.pipe(Effect.mapError(unpackFailure)),
          ]);
          if (exitCode !== 0) {
            return yield* unpackFailure(`tar exited with ${exitCode}.`);
          }
          return output;
        }),
      );
    const names = (yield* run(["-tzf", archivePath])).trim().split("\n");
    const types = (yield* run(["-tvzf", archivePath])).trim().split("\n");
    if (
      names.length > 1_000 ||
      names.length !== types.length ||
      types.some((line) => !["-", "d"].includes(line[0] ?? "")) ||
      !names.every(isSafeRelative)
    ) {
      return yield* unsafeEntry;
    }
    yield* fs.makeDirectory(destination);
    // `string` ignores the exit status; a failed extraction can leave truncated files.
    const exitCode = yield* spawner
      .exitCode(tar(["-xzf", archivePath, "-C", destination]))
      .pipe(Effect.mapError(unpackFailure));
    if (exitCode !== 0) return yield* unpackFailure(`tar exited with ${exitCode}.`);
  });

  const extractZip = Effect.fn("CuaDriverInstallation.extractZip")(function* (
    archivePath: string,
    destination: string,
  ) {
    const archive = yield* openZipArchive(
      archivePath,
      (detail, cause) => new CuaDriverInstallError({ detail, cause }),
    );
    yield* fs.makeDirectory(destination);
    for (;;) {
      const entry = yield* archive.next;
      if (!entry) break;
      if (!isSafeRelative(entry.fileName) || (entry.generalPurposeBitFlag & 1) !== 0) {
        return yield* unsafeEntry;
      }
      const target = path.join(destination, entry.fileName);
      if (entry.fileName.endsWith("/")) {
        yield* fs.makeDirectory(target, { recursive: true });
        continue;
      }
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* Effect.gen(function* () {
        const readable = yield* archive.streamEntry(entry);
        yield* EffectNodeStream.fromReadable<Uint8Array, CuaDriverInstallError>({
          evaluate: () => readable,
          onError: wrapFailure("Could not unpack Cua Driver."),
        }).pipe(Stream.run(fs.sink(target, { flag: "wx" })));
      }).pipe(Effect.scoped);
    }
  }, Effect.scoped);

  const install = Effect.fn("CuaDriverInstallation.install")(
    function* (release: CuaDriverRelease) {
      yield* fs.makeDirectory(installRoot, { recursive: true });
      // Staging shares the install root's filesystem so publishing is one rename.
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: installRoot,
        prefix: ".install-",
      });
      const archivePath = path.join(staging, release.archiveName);
      const unpacked = path.join(staging, "driver");
      yield* download(release, archivePath);
      setStatus(
        {
          state: "extracting",
          version: release.version,
          downloadedBytes: release.bytes,
          totalBytes: release.bytes,
        },
        true,
      );
      yield* release.format === "zip"
        ? extractZip(archivePath, unpacked)
        : extractTar(archivePath, unpacked);
      for (const file of release.requiredFiles) {
        if (!(yield* fs.exists(path.join(unpacked, file)))) {
          return yield* new CuaDriverInstallError({
            detail: `The Cua Driver archive is missing ${file}.`,
          });
        }
      }
      const destination = path.join(installRoot, release.version);
      const previous = path.join(staging, "previous");
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const replaces = yield* fs.exists(destination);
          if (replaces) yield* fs.rename(destination, previous);
          yield* fs
            .rename(unpacked, destination)
            .pipe(
              Effect.tapError(() =>
                replaces ? Effect.ignore(fs.rename(previous, destination)) : Effect.void,
              ),
            );
        }),
      );
      const stagingName = path.basename(staging);
      for (const name of yield* fs.readDirectory(installRoot)) {
        if (name !== release.version && name !== stagingName) {
          yield* fs.remove(path.join(installRoot, name), { recursive: true, force: true });
        }
      }
      return path.join(destination, release.executable);
    },
    Effect.scoped,
    Effect.mapError(wrapFailure("Could not save Cua Driver in T3's home directory.")),
  );

  const runInstallLocked = (reinstall: boolean) =>
    gate.withPermit(
      Effect.gen(function* () {
        if (release === null) {
          const unsupported: CuaInstallStatus = {
            state: "unsupported",
            detail: `Cua publishes no driver for ${platform}-${arch}.`,
          };
          setStatus(unsupported, true);
          return yield* new CuaDriverInstallError({
            detail: `Cua publishes no driver for ${platform}-${arch}.`,
          });
        }
        if (!reinstall) {
          const existing = yield* installed(release);
          if (Option.isSome(existing)) {
            setStatus({ state: "installed", version: release.version }, true);
            return existing.value;
          }
        }
        yield* Effect.logInfo("Installing Cua Driver.", { version: release.version, reinstall });
        return yield* install(release).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              setStatus({ state: "installed", version: release.version }, true);
            }),
          ),
          Effect.tapError((error) =>
            Effect.sync(() => {
              setStatus(
                {
                  state: "error",
                  version: release.version,
                  detail: error.message,
                },
                true,
              );
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              setStatus(
                {
                  state: "not-installed",
                  version: release.version,
                  totalBytes: release.bytes,
                },
                true,
              );
            }),
          ),
        );
      }),
    );

  const executable = runInstallLocked(false);

  const status = Effect.gen(function* () {
    if (release === null) return currentStatus;
    if (currentStatus.state === "downloading" || currentStatus.state === "extracting") {
      return currentStatus;
    }
    const existing = yield* installed(release);
    if (Option.isSome(existing)) {
      if (currentStatus.state !== "installed") {
        currentStatus = { state: "installed", version: release.version };
      }
      return currentStatus;
    }
    if (currentStatus.state === "installed") {
      currentStatus = {
        state: "not-installed",
        version: release.version,
        totalBytes: release.bytes,
      };
    }
    return currentStatus;
  });

  const ensureInstalled = (installOptions?: { readonly reinstall?: boolean | undefined }) =>
    runInstallLocked(installOptions?.reinstall === true).pipe(
      Effect.as<CuaInstallStatus>({
        state: "installed",
        ...(release !== null ? { version: release.version } : {}),
      }),
      Effect.catch((error) =>
        Effect.succeed<CuaInstallStatus>({
          state: release === null ? "unsupported" : "error",
          ...(release !== null ? { version: release.version } : {}),
          detail: error.message,
        }),
      ),
    );

  return CuaDriverInstallation.of({
    executable,
    status,
    ensureInstalled,
    onStatusChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
});

export const layer = Layer.effect(
  CuaDriverInstallation,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* make({ baseDir: config.baseDir });
  }),
);
