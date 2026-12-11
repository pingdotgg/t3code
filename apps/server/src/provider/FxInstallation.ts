// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest.
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { ProviderLatestVersions } from "@t3tools/provider-core/server/ProviderLatestVersions";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { fetchLatestFxVersion } from "@t3tools/provider-fx/server";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { providerBinaryPaths } from "./providerBinaryPaths.ts";
import * as ServerSettings from "../serverSettings.ts";
import { cliArchiveTarCommand, parseChecksums } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import {
  isLauncherExecutable,
  localBinaryFingerprint,
  makeLocalBinaryProbeCache,
} from "./localBinaryProbe.ts";

const DRIVER = ProviderDriverKind.make("fx");
const FX_RELEASES_BASE_URL = "https://releases.fx.sh";
const STAGING_STALE_AFTER_MS = 24 * 60 * 60_000;
const DOWNLOAD_HEADER_TIMEOUT = "30 seconds";
const VERIFY_TIMEOUT = "15 seconds";
const DEFAULT_COMMAND_MAX_OUTPUT_BYTES = 64 * 1024;
const TAR_LISTING_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const RECORD_MAX_BYTES = 8 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const ActiveRelease = Schema.Struct({ version: Version });
const InstalledRelease = Schema.Struct({
  version: Version,
  target: Schema.String,
  sha256: Schema.String,
  binarySha256: Schema.optional(Schema.String),
});

const isVersion = Schema.is(Version);
const decodeVersion = Schema.decodeUnknownEffect(Version);
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));
const encodeInstalled = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));

export class FxInstallationError extends Schema.TaggedError<FxInstallationError>()(
  "FxInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}

const isInstallationError = Schema.is(FxInstallationError);
const installationError = (operation: string, detail: string, cause?: unknown) =>
  new FxInstallationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

export interface FxInstallationService {
  readonly supported: boolean;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly acquire: Effect.Effect<string | null, never, Scope.Scope>;
  readonly start: Effect.Effect<ProviderInstallState, FxInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, FxInstallationError>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, FxInstallationError>;
}

export class FxInstallation extends Context.Service<FxInstallation, FxInstallationService>()(
  "t3/provider/FxInstallation",
) {
  static readonly layer = Layer.effect(
    FxInstallation,
    Effect.suspend(() => makeFxInstallation()),
  );
}

function isRunning(state: ProviderInstallState): boolean {
  return (
    state.phase === "downloading" || state.phase === "extracting" || state.phase === "verifying"
  );
}

const makeFxInstallation = Effect.fn("makeFxInstallation")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;

  const os = platform === "darwin" ? "macos" : platform === "linux" ? "linux" : null;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : null;
  const target = os && cpu ? `${os}-${cpu}` : null;
  const managedDirectory = path.join(baseDir, "tools", "fx");
  const activePath = path.join(managedDirectory, "active.json");
  const localProbePath = path.join(baseDir, "caches", "fx-local-probe.json");
  const executableName = "fx";
  const gate = yield* Semaphore.make(1);
  const versions = yield* ProviderLatestVersions;
  const leases = new Map<string, number>();
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  let latestVersion: string | null = null;
  const localProbeCache = makeLocalBinaryProbeCache({
    probePath: localProbePath,
    fs,
    path,
    shouldRetry: (version) => version === null,
  });

  const idle: ProviderInstallState = {
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    executablePath: null,
    source: null,
    canRemove: false,
    message: null,
  };
  const state = yield* SubscriptionRef.make(idle);

  const readRecord = Effect.fn("FxInstallation.readRecord")(function* <A>(
    filePath: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(filePath);
    if (info.type !== "File" || Number(info.size) > RECORD_MAX_BYTES) {
      return yield* installationError(
        "resolve",
        "The managed fx installation record is invalid. Reinstall fx.",
      );
    }
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      yield* fs.readFileString(filePath),
    );
  });

  const runCommand = Effect.fn("FxInstallation.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly timeout?: Duration.Input;
      readonly maxOutputBytes?: number;
    },
  ) {
    const resolved = yield* resolveSpawnCommand(command, args, { env: environment }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
    );
    const result = yield* spawnAndCollect(
      command,
      ChildProcess.make(resolved.command, resolved.args, {
        env: environment,
        shell: resolved.shell,
      }),
      { maxStdoutBytes: options?.maxOutputBytes ?? DEFAULT_COMMAND_MAX_OUTPUT_BYTES },
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeoutOrElse({
        duration: options?.timeout ?? VERIFY_TIMEOUT,
        orElse: () => Effect.fail(installationError("verify", "fx verification timed out.")),
      }),
    );
    if (result.code !== 0) {
      return yield* installationError("verify", "Could not run the downloaded fx binary.");
    }
    return result.stdout;
  });

  const sha256File = Effect.fn("FxInstallation.sha256File")(function* (filePath: string) {
    const hash = NodeCrypto.createHash("sha256");
    yield* fs.stream(filePath).pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          hash.update(chunk);
        }),
      ),
    );
    return hash.digest("hex");
  });

  const verifyBinaryVersion = Effect.fn("FxInstallation.verifyBinaryVersion")(function* (
    binaryPath: string,
    expectedVersion: string,
  ) {
    const versionOutput = yield* runCommand(binaryPath, ["--version"]);
    const reportedVersion = versionOutput.trim().match(/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)/u)?.[1];
    if (!reportedVersion || reportedVersion !== expectedVersion) {
      return yield* installationError(
        "verify",
        reportedVersion
          ? `The downloaded fx binary reported version ${reportedVersion} instead of ${expectedVersion}.`
          : "The downloaded fx binary did not report a valid version.",
      );
    }
  });

  const completedRelease = Effect.fn("FxInstallation.completedRelease")(function* (
    version: string,
  ) {
    yield* decodeVersion(version);
    const directory = path.join(managedDirectory, version);
    const record = yield* readRecord(
      path.join(directory, ".install-complete.json"),
      InstalledRelease,
    );
    if (record.version !== version) {
      return yield* installationError(
        "resolve",
        "The managed fx installation record has the wrong version.",
      );
    }
    const executablePath = path.join(directory, executableName);
    const info = yield* fs.stat(executablePath);
    if (
      info.type !== "File" ||
      Number(info.size) === 0 ||
      (platform !== "win32" && (info.mode & 0o111) === 0)
    ) {
      return yield* installationError(
        "verify",
        "The managed fx binary is missing or not executable. Reinstall fx.",
      );
    }
    return { executablePath, version, directory, record };
  });

  const lookupLatestVersion = versions.cached(
    "managed:fx",
    fetchLatestFxVersion().pipe(Effect.provideService(HttpClient.HttpClient, http)),
    { fallbackToStale: true },
  );
  const offer = (installed: string | null) =>
    latestVersion && (!installed || compareSemverVersions(latestVersion, installed) > 0)
      ? latestVersion
      : installed;

  const checkForUpdate = Effect.gen(function* () {
    latestVersion = yield* lookupLatestVersion;
    yield* SubscriptionRef.update(state, (current) =>
      isRunning(current) ? current : { ...current, version: offer(current.installedVersion) },
    );
  });

  const resolveLocal = Effect.fn("FxInstallation.resolveLocal")(
    function* () {
      const executablePath = yield* resolveCommandPath("fx", { env: environment }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (executablePath === null) return null;
      const realExecutable = yield* fs.realPath(executablePath);
      const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
      if (
        realExecutable.startsWith(
          `${Option.getOrElse(realManaged, () => managedDirectory)}${path.sep}`,
        )
      ) {
        return null;
      }
      const info = yield* fs.stat(executablePath);
      const launcher = yield* isLauncherExecutable({
        realExecutablePath: realExecutable,
        platform,
        fs,
        path,
      });
      const fingerprint = localBinaryFingerprint({ realExecutablePath: realExecutable, info });
      const version = yield* localProbeCache.probe({
        executablePath,
        fingerprint,
        persists: !launcher,
        run: runCommand(executablePath, ["--version"], { timeout: "5 seconds" }).pipe(
          Effect.map(
            (output) => output.trim().match(/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)/u)?.[1] ?? null,
          ),
          Effect.orElseSucceed(() => null),
        ),
      });
      if (!version) return null;
      return { executablePath, version };
    },
    Effect.orElseSucceed(() => null),
  );

  const probeLocal = resolveLocal().pipe(
    Effect.flatMap((local) =>
      local === null
        ? Effect.void
        : SubscriptionRef.update(state, (current): ProviderInstallState =>
            isRunning(current) || current.source === "managed"
              ? current
              : {
                  ...current,
                  installedVersion: local.version,
                  version: offer(local.version),
                  executablePath: local.executablePath,
                  source: "local",
                },
          ),
    ),
  );

  const resolveManaged = Effect.gen(function* () {
    const active = yield* readRecord(activePath, ActiveRelease);
    return yield* completedRelease(active.version);
  }).pipe(Effect.orElseSucceed(() => null));

  const acquire = Effect.acquireRelease(
    gate.withPermit(
      resolveManaged.pipe(
        Effect.tap((release) =>
          Effect.sync(() => {
            if (release) leases.set(release.directory, (leases.get(release.directory) ?? 0) + 1);
          }),
        ),
      ),
    ),
    (release) =>
      Effect.sync(() => {
        if (!release) return;
        const remaining = (leases.get(release.directory) ?? 1) - 1;
        if (remaining > 0) leases.set(release.directory, remaining);
        else leases.delete(release.directory);
      }),
  ).pipe(Effect.map((release) => release?.executablePath ?? null));

  const protectedPaths = Effect.fn("FxInstallation.protectedPaths")(function* (
    paths: readonly string[],
  ) {
    const resolved: string[] = [];
    for (const binary of paths) {
      resolved.push(
        path.resolve(binary),
        yield* fs.realPath(binary).pipe(Effect.orElseSucceed(() => path.resolve(binary))),
      );
    }
    return resolved;
  });

  const prune = Effect.fn("FxInstallation.prune")(function* (active: string) {
    const entries = (yield* settings.getSettings).providerInstances;
    const paths = yield* providerBinaryPaths(entries).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.flatMap(protectedPaths),
    );
    const root = yield* fs.realPath(managedDirectory);
    for (const version of yield* fs.readDirectory(managedDirectory)) {
      if (version === active || !isVersion(version)) continue;
      const directory = path.join(managedDirectory, version);
      if (
        leases.has(directory) ||
        paths.some((binary) => binary.startsWith(path.join(root, version) + path.sep))
      )
        continue;
      yield* fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  }, Effect.ignore());

  const installVersion = Effect.fn("FxInstallation.installVersion")(
    function* (version: string) {
      if (target === null) {
        return yield* installationError(
          "install",
          `fx does not publish a managed binary for ${platform}-${arch}.`,
        );
      }
      yield* decodeVersion(version);
      yield* fs.makeDirectory(managedDirectory, { recursive: true });
      yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));

      const destination = path.join(managedDirectory, version);
      const activate = Effect.fn("FxInstallation.activate")(
        function* () {
          const executable = yield* completedRelease(version);
          const temporary = yield* fs.makeTempDirectoryScoped({
            directory: managedDirectory,
            prefix: ".active-",
          });
          const pointer = path.join(temporary, "active.json");
          yield* fs.writeFileString(pointer, yield* encodeActive({ version }), {
            mode: 0o600,
            flag: "wx",
          });
          yield* fs.rename(pointer, activePath);
          yield* prune(version);
          yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
            ...current,
            phase: "succeeded",
            source: "managed",
            installedVersion: version,
            version: offer(version),
            executablePath: executable.executablePath,
            message: null,
          }));
        },
        Effect.scoped,
        Effect.uninterruptible,
      );

      if (yield* fs.exists(destination)) {
        const existingOk = yield* Effect.gen(function* () {
          const existing = yield* completedRelease(version);
          const { record } = existing;
          const expectedBinHash = (record.binarySha256 ?? record.sha256).trim().toLowerCase();
          if (!SHA256_PATTERN.test(expectedBinHash)) return false;
          const actualDigest = yield* sha256File(existing.executablePath);
          if (actualDigest !== expectedBinHash) return false;
          yield* verifyBinaryVersion(existing.executablePath, version);
          return true;
        }).pipe(Effect.orElseSucceed(() => false));
        if (existingOk) {
          yield* gate.withPermit(activate());
          return;
        }
      }

      const fileName = `fx-${target}.tar.gz`;
      const url = `${FX_RELEASES_BASE_URL}/v${version}/${fileName}`;
      const expectedChecksum = yield* http.execute(HttpClientRequest.get(`${url}.sha256`)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
        Effect.map((text) => parseChecksums(text).get(fileName)),
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => undefined),
      );
      if (!expectedChecksum) {
        return yield* installationError(
          "download",
          `Could not fetch the SHA-256 checksum for fx v${version}. Nothing was installed.`,
        );
      }

      const staging = yield* fs.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".install-",
      });
      const runtime = path.join(staging, "runtime");
      yield* fs.makeDirectory(runtime);

      const response = yield* http.execute(HttpClientRequest.get(url)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.timeoutOrElse({
          duration: DOWNLOAD_HEADER_TIMEOUT,
          orElse: () =>
            Effect.fail(
              installationError("download", `Timed out starting the fx v${version} download.`),
            ),
        }),
      );
      const contentLengthHeader = response.headers["content-length"];
      const parsedTotal = contentLengthHeader
        ? Number.parseInt(contentLengthHeader, 10)
        : Number.NaN;
      const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;
      yield* SubscriptionRef.update(state, (current) => ({ ...current, totalBytes }));

      const downloadPath = path.join(staging, fileName);
      const hash = NodeCrypto.createHash("sha256");
      let downloadedBytes = 0;
      let lastProgressAt = yield* Clock.currentTimeMillis;

      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          Effect.gen(function* () {
            downloadedBytes += chunk.byteLength;
            if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
              return yield* installationError(
                "download",
                "The fx download exceeded the maximum allowed release size.",
              );
            }
            hash.update(chunk);
            const now = yield* Clock.currentTimeMillis;
            if (now - lastProgressAt >= 250 || downloadedBytes === totalBytes) {
              lastProgressAt = now;
              yield* SubscriptionRef.update(state, (current) => ({ ...current, downloadedBytes }));
            }
          }),
        ),
        Stream.run(fs.sink(downloadPath, { flag: "wx", mode: 0o600 })),
        Effect.timeout("15 minutes"),
      );

      const digest = hash.digest("hex");
      if (digest !== expectedChecksum) {
        return yield* installationError(
          "download",
          "The fx download failed its SHA-256 verification check. Nothing was installed.",
        );
      }

      const binaryPath = path.join(runtime, executableName);
      yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
        ...current,
        phase: "extracting",
        message: "Extracting fx.",
      }));
      const tarCommand = cliArchiveTarCommand(platform, environment);
      const rawEntries = (yield* runCommand(tarCommand, ["-tzf", downloadPath], {
        timeout: "30 seconds",
        maxOutputBytes: TAR_LISTING_MAX_OUTPUT_BYTES,
      })).trim();
      const rawTypes = (yield* runCommand(tarCommand, ["-tvzf", downloadPath], {
        timeout: "30 seconds",
        maxOutputBytes: TAR_LISTING_MAX_OUTPUT_BYTES,
      })).trim();
      const entries = rawEntries ? rawEntries.split(/\r?\n/u) : [];
      const types = rawTypes ? rawTypes.split(/\r?\n/u) : [];
      if (
        entries.length === 0 ||
        entries.length > 1000 ||
        entries.length !== types.length ||
        types.some((line) => !["-", "d"].includes(line[0] ?? "")) ||
        entries.some((entry, index) => {
          if (!entry || entry.includes("\\") || entry.startsWith("/")) return true;
          const normalized = entry.replace(/^(?:\.\/)+/u, "").replace(/\/$/u, "");
          if (normalized === "" || normalized === ".") {
            return (types[index]?.[0] ?? "") !== "d";
          }
          const parts = normalized.split("/");
          return parts.some(
            (part) => part === ".." || part === "." || part === "" || part.includes(":"),
          );
        })
      ) {
        return yield* installationError("extract", "The fx archive contains unsafe entries.");
      }
      yield* runCommand(tarCommand, ["-xzf", downloadPath, "-C", runtime], {
        timeout: "2 minutes",
      });

      const binaryLstat = yield* fs.lstat(binaryPath).pipe(Effect.option);
      const realRuntime = yield* fs.realPath(runtime);
      const realBinary = yield* fs.realPath(binaryPath).pipe(Effect.option);
      if (
        Option.isNone(binaryLstat) ||
        binaryLstat.value.type !== "File" ||
        Number(binaryLstat.value.size) === 0 ||
        Option.isNone(realBinary) ||
        !realBinary.value.startsWith(`${realRuntime}${path.sep}`)
      ) {
        return yield* installationError(
          "extract",
          "The extracted fx executable is missing or unsafe.",
        );
      }

      yield* fs.chmod(binaryPath, 0o755);
      yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
        ...current,
        phase: "verifying",
        message: "Verifying fx.",
      }));
      yield* verifyBinaryVersion(binaryPath, version);
      const binarySha256 = yield* sha256File(binaryPath);
      yield* fs.writeFileString(
        path.join(runtime, ".install-complete.json"),
        yield* encodeInstalled({ version, target, sha256: digest, binarySha256 }),
        { flag: "wx", mode: 0o600 },
      );
      yield* gate.withPermit(
        Effect.gen(function* () {
          const backup = path.join(staging, "backup");
          let movedExisting = false;
          if (yield* fs.exists(destination)) {
            if (leases.has(destination)) {
              return yield* installationError(
                "install",
                "An active fx session uses this installation directory. Stop active sessions and retry.",
              );
            }
            yield* fs.rename(destination, backup);
            movedExisting = true;
          }
          const swapExit = yield* Effect.exit(fs.rename(runtime, destination));
          if (Exit.isFailure(swapExit)) {
            if (movedExisting) {
              yield* fs.rename(backup, destination).pipe(Effect.ignore);
            }
            return yield* Effect.failCause(swapExit.cause);
          }
          if (movedExisting) {
            yield* fs.remove(backup, { recursive: true, force: true }).pipe(Effect.ignore);
          }
          yield* activate();
        }).pipe(Effect.uninterruptible),
      );
    },
    Effect.scoped,
    Effect.mapError(
      wrapFailure(
        "install",
        "Could not install fx. Check your internet connection and disk space, then try again.",
      ),
    ),
  );

  const start = Effect.gen(function* () {
    const initial = yield* SubscriptionRef.get(state);
    if (isRunning(initial)) return initial;
    if (target === null) {
      return yield* installationError(
        "start",
        `fx does not publish a managed binary for ${platform}-${arch}.`,
      );
    }
    latestVersion = yield* lookupLatestVersion;
    const targetVersion = latestVersion && offer(initial.installedVersion);
    if (!targetVersion) {
      return yield* installationError(
        "start",
        "Could not determine the latest fx release from releases.fx.sh.",
      );
    }
    return yield* gate
      .withPermit(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          if (isRunning(current)) return current;
          const operationId = yield* random.uuidV4();
          const next: ProviderInstallState = {
            ...current,
            operationId,
            phase: "downloading",
            downloadedBytes: 0,
            totalBytes: null,
            version: targetVersion,
            message: `Downloading fx v${targetVersion}.`,
          };
          yield* SubscriptionRef.set(state, next);
          const work = installVersion(targetVersion).pipe(
            Effect.onError((cause) =>
              SubscriptionRef.update(state, (value): ProviderInstallState => {
                if (value.operationId !== operationId || value.phase === "succeeded") {
                  return value;
                }
                const error = Cause.findErrorOption(cause);
                const cancelled = Cause.hasInterruptsOnly(cause);
                return {
                  ...value,
                  phase: cancelled ? "cancelled" : "failed",
                  message: cancelled
                    ? "Installation cancelled. The previous fx runtime is unchanged."
                    : Option.isSome(error)
                      ? error.value.detail
                      : "Could not finish the fx installation.",
                };
              }),
            ),
            Effect.ignoreCause,
            Effect.ensuring(
              Effect.sync(() => {
                if (running?.operationId === operationId) running = undefined;
              }),
            ),
          );
          const fiber = yield* Effect.forkIn(Effect.interruptible(work), serviceScope);
          running = { operationId, fiber };
          return next;
        }).pipe(Effect.uninterruptible),
      )
      .pipe(Effect.mapError(wrapFailure("start", "Could not start the fx installation.")));
  }).pipe(Effect.withSpan("FxInstallation.start"));

  const cancel = Effect.fn("FxInstallation.cancel")(function* (operationId: string) {
    return yield* gate.withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (current.operationId !== operationId) {
          return yield* installationError(
            "cancel",
            "This installation is no longer current. Refresh its status before cancelling.",
          );
        }
        if (running?.operationId === operationId && isRunning(current)) {
          yield* Fiber.interrupt(running.fiber);
        }
        return yield* SubscriptionRef.get(state);
      }),
    );
  });

  const remove = Effect.fn("FxInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        Effect.gen(function* () {
          if (isRunning(yield* SubscriptionRef.get(state)) || leases.size > 0) {
            return yield* installationError(
              "remove",
              "Stop active fx sessions before removing its managed runtime.",
            );
          }
          const root = yield* fs
            .realPath(managedDirectory)
            .pipe(Effect.orElseSucceed(() => managedDirectory));
          if (
            (yield* protectedPaths(protectedBinaryPaths)).some((binary) =>
              binary.startsWith(root + path.sep),
            )
          ) {
            return yield* installationError(
              "remove",
              "A provider instance uses a custom path inside managed fx. Clear that path before removing it.",
            );
          }
          yield* fs.remove(managedDirectory, { recursive: true, force: true });
          localProbeCache.clear();
          yield* SubscriptionRef.set(state, { ...idle, version: latestVersion });
        }).pipe(Effect.uninterruptible),
      );
      yield* probeLocal;
    },
    Effect.mapError(wrapFailure("remove", "Could not remove the managed fx runtime.")),
  );

  // Hydrate installed managed state synchronously and probe PATH asynchronously to keep boot fast.
  yield* Effect.gen(function* () {
    let canRemove = false;
    if (yield* fs.exists(managedDirectory)) {
      const entries = yield* fs
        .readDirectory(managedDirectory)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const now = yield* Clock.currentTimeMillis;
      for (const entry of entries) {
        if (!entry.startsWith(".install-") && !entry.startsWith(".active-")) continue;
        const entryPath = path.join(managedDirectory, entry);
        const info = yield* fs.stat(entryPath).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        const modifiedAt = Option.match(info.value.mtime, {
          onNone: () => now,
          onSome: (date) => date.getTime(),
        });
        if (now - modifiedAt < STAGING_STALE_AFTER_MS) continue;
        yield* fs.remove(entryPath, { recursive: true, force: true }).pipe(Effect.ignore);
      }
      const remaining = yield* fs.readDirectory(managedDirectory).pipe(Effect.option);
      canRemove = Option.isNone(remaining) || remaining.value.length > 0;
    }
    yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
  }).pipe(Effect.ignore);

  const installed = yield* resolveManaged;
  if (installed) {
    yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
      ...current,
      installedVersion: installed.version,
      version: installed.version,
      executablePath: installed.executablePath,
      source: "managed",
    }));
    yield* prune(installed.version);
  } else {
    yield* Effect.forkIn(probeLocal, serviceScope);
  }

  return FxInstallation.of({
    supported: target !== null,
    acquire,
    start,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    checkForUpdate,
    remove,
  });
});
