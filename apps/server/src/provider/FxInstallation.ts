// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { cliArchiveTarCommand, parseChecksums } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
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

const DRIVER = ProviderDriverKind.make("fx");
const FX_RELEASES_BASE_URL = "https://releases.fx.sh";
const FX_LATEST_URL = `${FX_RELEASES_BASE_URL}/latest.txt`;
const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
const UPDATE_CHECK_FAILURE_BACKOFF_MS = 60_000;
const STAGING_STALE_AFTER_MS = 24 * 60 * 60_000;
const UPDATE_CHECK_TIMEOUT = "15 seconds";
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

const decodeVersion = Schema.decodeUnknownEffect(Version);
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));
const encodeInstalled = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));

class FxInstallationError extends Schema.TaggedError<FxInstallationError>()("FxInstallationError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

const isInstallationError = Schema.is(FxInstallationError);
const installationError = (operation: string, detail: string, cause?: unknown) =>
  new FxInstallationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

export interface FxExecutable {
  readonly executablePath: string;
  readonly fxHome: string;
  readonly source: "managed" | "local";
  readonly version: string;
  readonly managedVersionDirectory: string | null;
}

export interface FxInstallationService extends ManagedHarnessInstaller {
  readonly fxHome: string;
  readonly supported: boolean;
  readonly resolve: () => Effect.Effect<FxExecutable, FxInstallationError>;
  readonly acquire: () => Effect.Effect<FxExecutable, FxInstallationError, Scope.Scope>;
  readonly start: (
    options?: ManagedHarnessStartOptions,
  ) => Effect.Effect<ProviderInstallState, FxInstallationError>;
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
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* makeFxInstallation({ baseDir: config.baseDir });
    }),
  );
}

export interface FxInstallationOptions {
  readonly baseDir: string;
}

function fxPlatformTarget(platform: NodeJS.Platform, arch: string): string | null {
  const key = `${platform}-${arch}`;
  switch (key) {
    case "darwin-arm64":
      return "darwin-arm64";
    case "darwin-x64":
      return "darwin-x64";
    case "linux-arm64":
      return "linux-arm64";
    case "linux-x64":
      return "linux-x64";
    default:
      return null;
  }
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

const makeFxInstallation = Effect.fn("makeFxInstallation")(function* (
  options: FxInstallationOptions,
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

  const target = fxPlatformTarget(platform, arch);
  const managedDirectory = path.join(options.baseDir, "tools", "fx");
  // Keep fx user state outside managedDirectory so removing the runtime never deletes auth/settings.
  const fxHome = path.join(options.baseDir, "tools", "fx-home");
  const activePath = path.join(managedDirectory, "active.json");
  const localProbePath = path.join(options.baseDir, "caches", "fx-local-probe.json");
  const executableName = "fx";
  const gate = yield* Semaphore.make(1);
  const updateCheckGate = yield* Semaphore.make(1);
  const leases = new Map<string, number>();
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  let latestVersion: string | null = null;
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
      readonly extraEnv?: NodeJS.ProcessEnv;
      readonly timeout?: Duration.Input;
      readonly maxOutputBytes?: number;
    },
  ) {
    const env = options?.extraEnv ? { ...environment, ...options.extraEnv } : environment;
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
    const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_COMMAND_MAX_OUTPUT_BYTES;
    const [stdout, , exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: maxOutputBytes }),
        child.stderr.pipe(Stream.runDrain),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.timeoutOrElse({
        duration: options?.timeout ?? VERIFY_TIMEOUT,
        orElse: () => Effect.fail(installationError("verify", "fx verification timed out.")),
      }),
    );
    if (exitCode !== 0) {
      return yield* installationError("verify", "Could not run the downloaded fx binary.");
    }
    if (stdout.truncated) {
      return yield* installationError(
        "verify",
        "fx command output exceeded the maximum allowed size.",
      );
    }
    return stdout.text;
  }, Effect.scoped);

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

  const renameWithRetry = (from: string, to: string) => {
    const rename = fs.rename(from, to);
    return platform === "win32"
      ? rename.pipe(Effect.retry({ times: 10, schedule: Schedule.spaced("100 millis") }))
      : rename;
  };

  const verifyBinaryVersion = Effect.fn("FxInstallation.verifyBinaryVersion")(function* (
    binaryPath: string,
    expectedVersion: string,
  ) {
    const versionOutput = yield* runCommand(binaryPath, ["--version"], {
      extraEnv: { FX_HOME: fxHome },
      timeout: VERIFY_TIMEOUT,
    });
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
    return {
      executablePath,
      fxHome,
      source: "managed",
      version,
      managedVersionDirectory: directory,
    } satisfies FxExecutable;
  });

  const lookupLatestVersion = Effect.gen(function* () {
    const response = yield* http
      .execute(HttpClientRequest.get(FX_LATEST_URL))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const body = yield* response.text;
    const match = body.trim().match(/^v?(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)$/u);
    return match?.[1] ?? null;
  });

  const refreshAvailableVersions = (installedVersion: string | null) => {
    if (installedVersion) discoveredVersions.add(installedVersion);
    if (latestVersion) discoveredVersions.add(latestVersion);
    return uniqueSortedVersions([...discoveredVersions, installedVersion, latestVersion]);
  };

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
            const fetched = yield* lookupLatestVersion.pipe(
              Effect.timeout(UPDATE_CHECK_TIMEOUT),
              Effect.orElseSucceed(() => null),
            );
            if (fetched !== null) {
              latestVersion = fetched;
              discoveredVersions.add(fetched);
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
      return {
        executablePath,
        fxHome,
        source: "local",
        version,
        managedVersionDirectory: null,
      } satisfies FxExecutable;
    },
    Effect.orElseSucceed(() => null),
  );

  const resolveManaged = Effect.fn("FxInstallation.resolveManaged")(
    function* () {
      const active = yield* readRecord(activePath, ActiveRelease);
      return yield* completedRelease(active.version);
    },
    Effect.mapError(
      wrapFailure("resolve", "fx is not installed in T3 Code. Install it to continue."),
    ),
  );

  const resolve = Effect.fn("FxInstallation.resolve")(function* () {
    const managed = yield* resolveManaged().pipe(Effect.option);
    if (Option.isSome(managed)) return managed.value;
    const local = yield* resolveLocal();
    if (local !== null) return local;
    return yield* resolveManaged();
  });

  const acquire = Effect.fn("FxInstallation.acquire")(function* () {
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
        entry === "home" ||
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

  const fetchChecksums = Effect.fn("FxInstallation.fetchChecksums")(function* (version: string) {
    for (const checksumUrl of [
      `${FX_RELEASES_BASE_URL}/v${version}/checksums.txt`,
      `${FX_RELEASES_BASE_URL}/v${version}/SHA256SUMS`,
    ]) {
      const text = yield* http.execute(HttpClientRequest.get(checksumUrl)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      );
      if (text !== null) {
        const parsed = parseChecksums(text);
        if (parsed.size > 0) return parsed;
      }
    }
    return null;
  });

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
      yield* fs.makeDirectory(fxHome, { recursive: true });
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
          yield* renameWithRetry(pointer, activePath);
          yield* pruneInactiveReleasesUnlocked.pipe(Effect.ignore);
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
          const expectedBinHash = (record.binarySha256 ?? record.sha256).trim().toLowerCase();
          if (record.version !== version || !SHA256_PATTERN.test(expectedBinHash)) return false;
          const existing = yield* completedRelease(version);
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

      const checksums = yield* fetchChecksums(version);
      if (checksums === null) {
        return yield* installationError(
          "download",
          `Could not fetch SHA-256 checksums for fx v${version}. Nothing was installed.`,
        );
      }

      const staging = yield* fs.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".install-",
      });
      const runtime = path.join(staging, "runtime");
      yield* fs.makeDirectory(runtime);

      const candidates = [
        {
          fileName: `fx-${target}.tar.gz`,
          url: `${FX_RELEASES_BASE_URL}/v${version}/fx-${target}.tar.gz`,
          isTarGz: true,
        },
        {
          fileName: `fx-${target}`,
          url: `${FX_RELEASES_BASE_URL}/v${version}/fx-${target}`,
          isTarGz: false,
        },
      ] as const;

      let selectedCandidate: (typeof candidates)[number] | null = null;
      let expectedChecksum: string | null = null;
      let response: HttpClientResponse.HttpClientResponse | null = null;
      let timedOut = false;
      for (const candidate of candidates) {
        const candidateChecksum = checksums.get(candidate.fileName)?.trim().toLowerCase() ?? "";
        if (!SHA256_PATTERN.test(candidateChecksum)) continue;
        const fetched = yield* http.execute(HttpClientRequest.get(candidate.url)).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.timeoutOrElse({
            duration: DOWNLOAD_HEADER_TIMEOUT,
            orElse: () =>
              Effect.sync(() => {
                timedOut = true;
                return null;
              }),
          }),
          Effect.orElseSucceed(() => null),
        );
        if (fetched !== null) {
          selectedCandidate = candidate;
          expectedChecksum = candidateChecksum;
          response = fetched;
          break;
        }
      }

      if (selectedCandidate === null || expectedChecksum === null || response === null) {
        return yield* installationError(
          "download",
          timedOut
            ? `Timed out starting the fx v${version} download.`
            : `Could not find a SHA-256 verified fx v${version} release for ${target} on releases.fx.sh.`,
        );
      }

      const contentLengthHeader = response.headers["content-length"];
      const parsedTotal = contentLengthHeader
        ? Number.parseInt(contentLengthHeader, 10)
        : Number.NaN;
      const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;
      yield* SubscriptionRef.update(state, (current) => ({ ...current, totalBytes }));

      const downloadPath = path.join(staging, selectedCandidate.fileName);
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
      if (selectedCandidate.isTarGz) {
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
      } else {
        yield* fs.rename(downloadPath, binaryPath);
      }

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
      const binarySha256 = selectedCandidate.isTarGz ? yield* sha256File(binaryPath) : digest;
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
        "Could not install fx. Check your internet connection and disk space, then try again.",
      ),
    ),
  );

  const start = Effect.fn("FxInstallation.start")(function* (
    startOptions?: ManagedHarnessStartOptions,
  ) {
    const initial = yield* SubscriptionRef.get(state);
    if (isRunning(initial)) return initial;
    if (target === null) {
      return yield* installationError(
        "start",
        `fx does not publish a managed binary for ${platform}-${arch}.`,
      );
    }
    let targetVersion = startOptions?.version?.trim() || latestVersion;
    if (!targetVersion) {
      const fetched = yield* lookupLatestVersion.pipe(
        Effect.timeout(UPDATE_CHECK_TIMEOUT),
        Effect.orElseSucceed(() => null),
      );
      if (fetched) {
        latestVersion = fetched;
        discoveredVersions.add(fetched);
        targetVersion = fetched;
      }
    }
    if (!targetVersion) {
      return yield* installationError(
        "start",
        "Could not determine the latest fx release from releases.fx.sh.",
      );
    }
    yield* decodeVersion(targetVersion).pipe(
      Effect.mapError(() =>
        installationError(
          "start",
          `Invalid fx version "${targetVersion}". Expected a semantic version like 0.0.14.`,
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
            message: `Downloading fx v${targetVersion}.`,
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
                        ? "Installation cancelled. The previous fx runtime is unchanged."
                        : Option.isSome(error)
                          ? error.value.detail
                          : "Could not finish the fx installation.",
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
      .pipe(Effect.mapError(wrapFailure("start", "Could not start the fx installation.")));
  });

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
          const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
          if (Option.isSome(realManaged)) {
            for (const binary of protectedBinaryPaths) {
              const resolved = yield* fs.realPath(binary).pipe(Effect.option);
              const candidate = Option.getOrElse(resolved, () => path.resolve(binary));
              if (candidate.startsWith(`${realManaged.value}${path.sep}`)) {
                return yield* installationError(
                  "remove",
                  "A provider instance uses a custom path inside managed fx. Clear that path before removing it.",
                );
              }
            }
          }
          yield* fs.remove(managedDirectory, { recursive: true, force: true });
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
      const local = yield* resolveLocal();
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
      }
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
    yield* Effect.forkIn(
      resolveLocal().pipe(
        Effect.flatMap((local) => {
          if (local === null) return Effect.void;
          discoveredVersions.add(local.version);
          return SubscriptionRef.update(state, (current): ProviderInstallState => {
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
        }),
        Effect.ignore,
      ),
      serviceScope,
    );
  }).pipe(Effect.ignore);

  return FxInstallation.of({
    driver: DRIVER,
    managedDirectory,
    fxHome,
    supported: target !== null,
    defaultBinaryName: "fx",
    resolve,
    acquire,
    start,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    checkForUpdate,
    remove,
  });
});
