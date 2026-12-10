// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CommandResolutionCache,
  resolveCommandPath,
  resolveSpawnCommand,
} from "@t3tools/shared/shell";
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
import * as Schedule from "effect/Schedule";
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
import type {
  ManagedHarnessInstaller,
  ManagedHarnessStartOptions,
} from "./ManagedHarnessInstaller.ts";

const DRIVER = ProviderDriverKind.make("claudeAgent");
const CLAUDE_NATIVE_RELEASES_BASE = "https://downloads.claude.ai/claude-code-releases";
const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
const UPDATE_CHECK_FAILURE_BACKOFF_MS = 60_000;
const STAGING_STALE_AFTER_MS = 24 * 60 * 60_000;
const UPDATE_CHECK_TIMEOUT = "15 seconds";
const DOWNLOAD_HEADER_TIMEOUT = "30 seconds";
const VERIFY_TIMEOUT = "15 seconds";
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const RECORD_MAX_BYTES = 8 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const SAFE_BINARY_NAME = /^[A-Za-z0-9._-]+$/u;

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const ActiveRelease = Schema.Struct({ version: Version });
const InstalledRelease = Schema.Struct({
  version: Version,
  target: Schema.String,
  sha256: Schema.String,
});
const ClaudePlatformRelease = Schema.Struct({
  checksum: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number),
  binary: Schema.optional(Schema.String),
});
const ClaudeReleaseManifest = Schema.Struct({
  version: Schema.optional(Schema.String),
  platforms: Schema.Record(Schema.String, ClaudePlatformRelease),
});

const decodeVersion = Schema.decodeUnknownEffect(Version);
const decodeReleaseManifest = Schema.decodeUnknownEffect(ClaudeReleaseManifest);
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));
const encodeInstalled = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));

class ClaudeInstallationError extends Schema.TaggedError<ClaudeInstallationError>()(
  "ClaudeInstallationError",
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

const isInstallationError = Schema.is(ClaudeInstallationError);
const installationError = (operation: string, detail: string, cause?: unknown) =>
  new ClaudeInstallationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

export interface ClaudeExecutable {
  readonly executablePath: string;
  readonly source: "managed" | "local";
  readonly version: string;
  readonly managedVersionDirectory: string | null;
}

export interface ClaudeInstallationService extends ManagedHarnessInstaller {
  readonly resolve: () => Effect.Effect<ClaudeExecutable, ClaudeInstallationError>;
  readonly acquire: () => Effect.Effect<ClaudeExecutable, ClaudeInstallationError, Scope.Scope>;
  readonly refreshLocal: () => Effect.Effect<void>;
  readonly start: (
    options?: ManagedHarnessStartOptions,
  ) => Effect.Effect<ProviderInstallState, ClaudeInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, ClaudeInstallationError>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, ClaudeInstallationError>;
}

export class ClaudeInstallation extends Context.Service<
  ClaudeInstallation,
  ClaudeInstallationService
>()("t3/provider/ClaudeInstallation") {
  static readonly layer = Layer.effect(
    ClaudeInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* makeClaudeInstallation({ baseDir: config.baseDir });
    }),
  );
}

export interface ClaudeInstallationOptions {
  readonly baseDir: string;
}

function isRunning(state: ProviderInstallState): boolean {
  return (
    state.phase === "downloading" || state.phase === "extracting" || state.phase === "verifying"
  );
}

function uniqueSortedVersions(versions: ReadonlyArray<string | null | undefined>): string[] {
  const unique = new Set<string>();
  for (const version of versions) {
    if (version && version.trim().length > 0) unique.add(version.trim());
  }
  return [...unique].toSorted((left, right) => compareSemverVersions(right, left));
}

function claudePlatformTarget(
  platform: NodeJS.Platform,
  arch: string,
  musl: boolean,
): string | null {
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
    return `darwin-${arch}`;
  }
  if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
    return musl ? `linux-${arch}-musl` : `linux-${arch}`;
  }
  if (platform === "win32" && (arch === "arm64" || arch === "x64")) {
    return `win32-${arch}`;
  }
  return null;
}

const makeClaudeInstallation = Effect.fn("makeClaudeInstallation")(function* (
  options: ClaudeInstallationOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const localEnvironment = yield* withVendorCliInstallPath(environment).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
  );

  const isMusl =
    platform === "linux" &&
    (yield* fs
      .exists(arch === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1")
      .pipe(Effect.orElseSucceed(() => false)));
  const target = claudePlatformTarget(platform, arch, isMusl);
  const managedDirectory = path.join(options.baseDir, "tools", "claude");
  const activePath = path.join(managedDirectory, "active.json");
  const localProbePath = path.join(options.baseDir, "caches", "claude-local-probe.json");
  const executableName = platform === "win32" ? "claude.exe" : "claude";
  const gate = yield* Semaphore.make(1);
  const updateCheckGate = yield* Semaphore.make(1);
  const leases = new Map<string, number>();
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  let latestVersion: string | null = null;
  let stableVersion: string | null = null;
  let lastUpdateCheckAt: number | null = null;
  let lastUpdateAttemptFailedAt: number | null = null;
  const discoveredVersions = new Set<string>();
  const localProbeCache = makeLocalBinaryProbeCache({
    probePath: localProbePath,
    fs,
    path,
    shouldRetry: (version) => version === null,
  });

  const state = yield* SubscriptionRef.make<ProviderInstallState>({
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    latestVersion: null,
    availableVersions: [],
    executablePath: null,
    source: null,
    canRemove: false,
    message: null,
  });

  const readRecord = Effect.fn("ClaudeInstallation.readRecord")(function* <A>(
    filePath: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(filePath);
    if (info.type !== "File" || Number(info.size) > RECORD_MAX_BYTES) {
      return yield* installationError(
        "resolve",
        "The managed Claude Code installation record is invalid. Reinstall Claude Code.",
      );
    }
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      yield* fs.readFileString(filePath),
    );
  });

  const runCommand = Effect.fn("ClaudeInstallation.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
    timeout: Duration.Input = VERIFY_TIMEOUT,
    env: NodeJS.ProcessEnv = environment,
  ) {
    const resolved = yield* resolveSpawnCommand(command, args, { env }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        env,
        shell: resolved.shell,
        forceKillAfter: "2 seconds",
      }),
    );
    const [stdout, , exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
        child.stderr.pipe(Stream.runDrain),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(installationError("verify", "Claude Code verification timed out.")),
      }),
    );
    if (exitCode !== 0) {
      return yield* installationError("verify", "Could not run the downloaded Claude Code binary.");
    }
    return stdout.text;
  }, Effect.scoped);

  const sha256File = Effect.fn("ClaudeInstallation.sha256File")(function* (filePath: string) {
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

  const renameWithRetry = (from: string, to: string) => {
    const rename = fs.rename(from, to);
    return platform === "win32"
      ? rename.pipe(Effect.retry({ times: 10, schedule: Schedule.spaced("100 millis") }))
      : rename;
  };

  const verifyBinaryVersion = Effect.fn("ClaudeInstallation.verifyBinaryVersion")(function* (
    binaryPath: string,
    expectedVersion: string,
  ) {
    const versionOutput = yield* runCommand(binaryPath, ["--version"], VERIFY_TIMEOUT);
    const reportedVersion = versionOutput.trim().match(/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)/u)?.[1];
    if (!reportedVersion || reportedVersion !== expectedVersion) {
      return yield* installationError(
        "verify",
        reportedVersion
          ? `The downloaded Claude Code binary reported version ${reportedVersion} instead of ${expectedVersion}.`
          : "The downloaded Claude Code binary did not report a valid version.",
      );
    }
  });

  const completedRelease = Effect.fn("ClaudeInstallation.completedRelease")(function* (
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
        "The managed Claude Code installation record has the wrong version.",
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
        "The managed Claude Code binary is missing or not executable. Reinstall Claude Code.",
      );
    }
    return {
      executablePath,
      source: "managed",
      version,
      managedVersionDirectory: directory,
    } satisfies ClaudeExecutable;
  });

  const refreshAvailableVersions = (installedVersion: string | null) => {
    if (installedVersion) discoveredVersions.add(installedVersion);
    if (latestVersion) discoveredVersions.add(latestVersion);
    if (stableVersion) discoveredVersions.add(stableVersion);
    return uniqueSortedVersions([
      ...discoveredVersions,
      installedVersion,
      latestVersion,
      stableVersion,
    ]);
  };

  const fetchReleaseChannel = (channel: "latest" | "stable") =>
    http.execute(HttpClientRequest.get(`${CLAUDE_NATIVE_RELEASES_BASE}/${channel}`)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.map((text) => text.trim()),
      Effect.flatMap(decodeVersion),
      Effect.timeout(UPDATE_CHECK_TIMEOUT),
      Effect.orElseSucceed(() => null),
    );

  const checkForUpdate = (checkOptions?: { readonly force?: boolean }) =>
    updateCheckGate
      .withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const force = checkOptions?.force === true;
          const cacheValid =
            !force &&
            ((lastUpdateCheckAt !== null && now - lastUpdateCheckAt < UPDATE_CHECK_INTERVAL_MS) ||
              (lastUpdateAttemptFailedAt !== null &&
                now - lastUpdateAttemptFailedAt < UPDATE_CHECK_FAILURE_BACKOFF_MS));
          if (!cacheValid) {
            const [fetchedLatest, fetchedStable] = yield* Effect.all(
              [fetchReleaseChannel("latest"), fetchReleaseChannel("stable")],
              { concurrency: "unbounded" },
            );
            if (fetchedLatest !== null) {
              latestVersion = fetchedLatest;
              discoveredVersions.add(fetchedLatest);
            }
            if (fetchedStable !== null) {
              stableVersion = fetchedStable;
              discoveredVersions.add(fetchedStable);
            }
            if (fetchedLatest !== null && fetchedStable !== null) {
              lastUpdateCheckAt = now;
              lastUpdateAttemptFailedAt = null;
            } else {
              lastUpdateAttemptFailedAt = now;
            }
          }
          yield* SubscriptionRef.update(state, (current) =>
            isRunning(current)
              ? current
              : {
                  ...current,
                  version: latestVersion ?? current.installedVersion,
                  latestVersion,
                  availableVersions: refreshAvailableVersions(current.installedVersion),
                },
          );
        }),
      )
      .pipe(Effect.ignore);

  const resolveLocal = Effect.fn("ClaudeInstallation.resolveLocal")(
    function* () {
      const executablePath = yield* resolveCommandPath("claude", { env: localEnvironment }).pipe(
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
        run: runCommand(executablePath, ["--version"], "5 seconds", localEnvironment).pipe(
          Effect.map(
            (output) => output.trim().match(/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)/u)?.[1] ?? null,
          ),
          Effect.orElseSucceed(() => null),
        ),
      });
      if (!version) return null;
      return {
        executablePath,
        source: "local",
        version,
        managedVersionDirectory: null,
      } satisfies ClaudeExecutable;
    },
    Effect.orElseSucceed(() => null),
  );

  let localProbeGeneration = 0;

  const applyLocalProbe = Effect.fn("ClaudeInstallation.applyLocalProbe")(function* () {
    const probeGen = ++localProbeGeneration;
    const local = yield* resolveLocal();
    if (probeGen !== localProbeGeneration) return;
    if (local !== null) {
      discoveredVersions.add(local.version);
      yield* SubscriptionRef.update(state, (current): ProviderInstallState => {
        if (isRunning(current) || current.source === "managed") return current;
        return {
          ...current,
          installedVersion: local.version,
          version: latestVersion ?? local.version,
          latestVersion,
          availableVersions: refreshAvailableVersions(local.version),
          executablePath: local.executablePath,
          source: "local",
        };
      });
      return;
    }
    yield* SubscriptionRef.update(state, (current): ProviderInstallState => {
      if (isRunning(current) || current.source !== "local") return current;
      return {
        ...current,
        installedVersion: null,
        version: latestVersion,
        latestVersion,
        availableVersions: refreshAvailableVersions(null),
        executablePath: null,
        source: null,
      };
    });
  });

  const refreshLocal = Effect.fn("ClaudeInstallation.refreshLocal")(function* () {
    localProbeGeneration++;
    localProbeCache.clear();
    (yield* CommandResolutionCache).clear();
    yield* applyLocalProbe();
  });

  const resolveManaged = Effect.fn("ClaudeInstallation.resolveManaged")(
    function* () {
      const active = yield* readRecord(activePath, ActiveRelease);
      return yield* completedRelease(active.version);
    },
    Effect.mapError(
      wrapFailure("resolve", "Claude Code is not installed in T3 Code. Install it to continue."),
    ),
  );

  const resolve = Effect.fn("ClaudeInstallation.resolve")(function* () {
    const managed = yield* resolveManaged().pipe(Effect.option);
    if (Option.isSome(managed)) return managed.value;
    const local = yield* resolveLocal();
    if (local !== null) return local;
    return yield* resolveManaged();
  });

  const acquire = Effect.fn("ClaudeInstallation.acquire")(function* () {
    return yield* Effect.acquireRelease(
      gate.withPermit(
        resolve().pipe(
          Effect.tap((executable) =>
            Effect.sync(() => {
              const key = executable.managedVersionDirectory;
              if (executable.source === "managed" && key !== null) {
                leases.set(key, (leases.get(key) ?? 0) + 1);
              }
            }),
          ),
        ),
      ),
      (executable) =>
        Effect.sync(() => {
          const key = executable.managedVersionDirectory;
          if (executable.source !== "managed" || key === null) return;
          const remaining = (leases.get(key) ?? 1) - 1;
          if (remaining > 0) leases.set(key, remaining);
          else leases.delete(key);
        }),
    );
  });

  const pruneInactiveReleasesUnlocked = Effect.gen(function* () {
    const active = yield* readRecord(activePath, ActiveRelease);
    for (const entry of yield* fs.readDirectory(managedDirectory)) {
      if (
        entry === active.version ||
        Option.isNone(yield* decodeVersion(entry).pipe(Effect.option))
      ) {
        continue;
      }
      const directory = path.join(managedDirectory, entry);
      if (leases.has(directory)) continue;
      yield* fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  });

  const pruneInactiveReleases = pruneInactiveReleasesUnlocked.pipe(
    gate.withPermitsIfAvailable(1),
    Effect.ignore,
  );

  const installVersion = Effect.fn("ClaudeInstallation.installVersion")(
    function* (version: string) {
      if (target === null) {
        return yield* installationError(
          "install",
          `Claude Code does not publish a native managed binary for ${platform}-${arch}.`,
        );
      }
      yield* decodeVersion(version);
      yield* fs.makeDirectory(managedDirectory, { recursive: true });
      yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));

      const destination = path.join(managedDirectory, version);
      const activate = Effect.fn("ClaudeInstallation.activate")(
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
          yield* renameWithRetry(pointer, activePath);
          yield* pruneInactiveReleasesUnlocked.pipe(Effect.ignore);
          localProbeGeneration++;
          discoveredVersions.add(version);
          yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
            ...current,
            phase: "succeeded",
            source: "managed",
            installedVersion: version,
            version: latestVersion ?? version,
            latestVersion,
            availableVersions: refreshAvailableVersions(version),
            executablePath: executable.executablePath,
            message: null,
          }));
        },
        Effect.scoped,
        Effect.uninterruptible,
      );

      if (yield* fs.exists(destination)) {
        const existingOk = yield* Effect.gen(function* () {
          const record = yield* readRecord(
            path.join(destination, ".install-complete.json"),
            InstalledRelease,
          );
          if (record.version !== version || !SHA256_PATTERN.test(record.sha256)) return false;
          const existing = yield* completedRelease(version);
          const actualDigest = yield* sha256File(existing.executablePath);
          if (actualDigest !== record.sha256) return false;
          yield* verifyBinaryVersion(existing.executablePath, version);
          return true;
        }).pipe(Effect.orElseSucceed(() => false));
        if (existingOk) {
          yield* gate.withPermit(activate());
          return;
        }
      }

      const manifestUrl = `${CLAUDE_NATIVE_RELEASES_BASE}/${version}/manifest.json`;
      const manifest = yield* http.execute(HttpClientRequest.get(manifestUrl)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((manifestResponse) => manifestResponse.json),
        Effect.flatMap(decodeReleaseManifest),
        Effect.timeoutOrElse({
          duration: UPDATE_CHECK_TIMEOUT,
          orElse: () =>
            Effect.fail(
              installationError(
                "download",
                `Timed out fetching the Claude Code v${version} release manifest.`,
              ),
            ),
        }),
      );
      const platformInfo = manifest.platforms[target];
      if (!platformInfo) {
        return yield* installationError(
          "download",
          `Claude Code v${version} does not include a binary for ${target}.`,
        );
      }
      const rawBinary = platformInfo.binary?.trim();
      if (
        rawBinary !== undefined &&
        rawBinary.length > 0 &&
        (!SAFE_BINARY_NAME.test(rawBinary) || rawBinary === "." || rawBinary === "..")
      ) {
        return yield* installationError(
          "download",
          "The Claude Code release manifest contains an invalid binary filename.",
        );
      }
      const binaryName = rawBinary || executableName;
      const downloadUrl = `${CLAUDE_NATIVE_RELEASES_BASE}/${version}/${target}/${binaryName}`;
      const expectedChecksum = platformInfo.checksum?.trim().toLowerCase() ?? "";
      if (!SHA256_PATTERN.test(expectedChecksum)) {
        return yield* installationError(
          "download",
          `Claude Code v${version} for ${target} is missing a valid SHA-256 checksum. Nothing was installed.`,
        );
      }

      const response = yield* http.execute(HttpClientRequest.get(downloadUrl)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.timeoutOrElse({
          duration: DOWNLOAD_HEADER_TIMEOUT,
          orElse: () =>
            Effect.fail(
              installationError(
                "download",
                `Timed out starting the Claude Code v${version} download.`,
              ),
            ),
        }),
      );
      const contentLengthHeader = response.headers["content-length"];
      const parsedLength = contentLengthHeader
        ? Number.parseInt(contentLengthHeader, 10)
        : Number.NaN;
      const totalBytes =
        typeof platformInfo.size === "number" && platformInfo.size > 0
          ? platformInfo.size
          : Number.isFinite(parsedLength) && parsedLength > 0
            ? parsedLength
            : null;
      yield* SubscriptionRef.update(state, (current) => ({ ...current, totalBytes }));

      const staging = yield* fs.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".install-",
      });
      const runtime = path.join(staging, "runtime");
      yield* fs.makeDirectory(runtime);
      const binaryPath = path.join(runtime, executableName);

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
                "The Claude Code download exceeded the maximum allowed release size.",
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
        Stream.run(fs.sink(binaryPath, { flag: "wx", mode: 0o700 })),
        Effect.timeout("30 minutes"),
      );

      const digest = hash.digest("hex");
      if (digest !== expectedChecksum) {
        return yield* installationError(
          "download",
          "The Claude Code download failed its SHA-256 verification check. Nothing was installed.",
        );
      }

      if (platform !== "win32") {
        yield* fs.chmod(binaryPath, 0o755);
      }

      yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
        ...current,
        phase: "verifying",
        message: "Verifying Claude Code.",
      }));

      yield* verifyBinaryVersion(binaryPath, version);

      yield* fs.writeFileString(
        path.join(runtime, ".install-complete.json"),
        yield* encodeInstalled({ version, target, sha256: digest }),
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
                "An active Claude Code session uses this installation directory. Stop active sessions and retry.",
              );
            }
            yield* renameWithRetry(destination, backup);
            movedExisting = true;
          }
          const swapExit = yield* Effect.exit(renameWithRetry(runtime, destination));
          if (Exit.isFailure(swapExit)) {
            if (movedExisting) {
              yield* renameWithRetry(backup, destination).pipe(Effect.ignore);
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
        "Could not install Claude Code. Check your internet connection and disk space, then try again.",
      ),
    ),
  );

  const start = Effect.fn("ClaudeInstallation.start")(function* (
    startOptions?: ManagedHarnessStartOptions,
  ) {
    const initial = yield* SubscriptionRef.get(state);
    if (isRunning(initial)) return initial;
    if (target === null) {
      return yield* installationError(
        "start",
        `Claude Code does not publish a managed binary for ${platform}-${arch}.`,
      );
    }
    let targetVersion = startOptions?.version?.trim() || latestVersion;
    if (!targetVersion) {
      const fetched = yield* fetchReleaseChannel("latest");
      if (fetched) {
        latestVersion = fetched;
        discoveredVersions.add(fetched);
        targetVersion = fetched;
      }
    }
    if (!targetVersion) {
      return yield* installationError(
        "start",
        "Could not determine the latest Claude Code release from downloads.claude.ai.",
      );
    }
    yield* decodeVersion(targetVersion).pipe(
      Effect.mapError(() =>
        installationError(
          "start",
          `Invalid Claude Code version "${targetVersion}". Expected a semantic version like 2.1.0.`,
        ),
      ),
    );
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
            latestVersion,
            availableVersions: refreshAvailableVersions(current.installedVersion),
            message: `Downloading Claude Code v${targetVersion}.`,
          };
          yield* SubscriptionRef.set(state, next);
          const work = installVersion(targetVersion).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? SubscriptionRef.update(state, (value): ProviderInstallState => {
                    if (value.operationId !== operationId || value.phase === "succeeded") {
                      return value;
                    }
                    const error = Cause.findErrorOption(exit.cause);
                    const cancelled = Cause.hasInterruptsOnly(exit.cause);
                    return {
                      ...value,
                      phase: cancelled ? "cancelled" : "failed",
                      message: cancelled
                        ? "Installation cancelled. The previous Claude Code runtime is unchanged."
                        : Option.isSome(error)
                          ? error.value.detail
                          : "Could not finish the Claude Code installation.",
                    };
                  })
                : Effect.void,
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
      .pipe(Effect.mapError(wrapFailure("start", "Could not start the Claude Code installation.")));
  });

  const cancel = Effect.fn("ClaudeInstallation.cancel")(function* (operationId: string) {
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

  const remove = Effect.fn("ClaudeInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        Effect.gen(function* () {
          if (isRunning(yield* SubscriptionRef.get(state)) || leases.size > 0) {
            return yield* installationError(
              "remove",
              "Stop active Claude Code sessions before removing its managed runtime.",
            );
          }
          const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
          if (Option.isSome(realManaged)) {
            for (const binary of protectedBinaryPaths) {
              const resolved = yield* fs.realPath(binary).pipe(Effect.option);
              const candidate = Option.getOrElse(resolved, () => path.resolve(binary));
              if (candidate.startsWith(`${realManaged.value}${path.sep}`)) {
                return yield* installationError(
                  "remove",
                  "A provider instance uses a custom path inside managed Claude Code. Clear that path before removing it.",
                );
              }
            }
          }
          yield* fs.remove(managedDirectory, { recursive: true, force: true });
          localProbeGeneration++;
          localProbeCache.clear();
          yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
            ...current,
            operationId: null,
            phase: "idle",
            downloadedBytes: 0,
            totalBytes: null,
            version: latestVersion,
            latestVersion,
            installedVersion: null,
            availableVersions: refreshAvailableVersions(null),
            executablePath: null,
            source: null,
            canRemove: false,
            message: null,
          }));
        }).pipe(Effect.uninterruptible),
      );
      yield* applyLocalProbe();
    },
    Effect.mapError(wrapFailure("remove", "Could not remove the managed Claude Code runtime.")),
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
    if (yield* fs.exists(activePath)) {
      const active = yield* readRecord(activePath, ActiveRelease);
      const installed = yield* completedRelease(active.version);
      discoveredVersions.add(installed.version);
      yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
        ...current,
        installedVersion: installed.version,
        version: latestVersion ?? installed.version,
        latestVersion,
        availableVersions: refreshAvailableVersions(installed.version),
        executablePath: installed.executablePath,
        source: "managed",
      }));
      yield* pruneInactiveReleases;
      return;
    }
    yield* Effect.forkIn(applyLocalProbe().pipe(Effect.ignore), serviceScope);
  }).pipe(Effect.ignore);

  return ClaudeInstallation.of({
    driver: DRIVER,
    managedDirectory,
    defaultBinaryName: "claude",
    resolve,
    acquire,
    refreshLocal,
    start,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    checkForUpdate,
    remove,
  });
});
