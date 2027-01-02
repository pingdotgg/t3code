// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest or free-space query.
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ModelManifest from "./ModelManifest.ts";
import { cliArchiveTarCommand } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProviderCompatibilityAdvisory } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as EffectAcpErrors from "effect-acp/errors";
import { lock } from "proper-lockfile";

import * as ServerConfig from "../config.ts";
import { fileSystemBlockSize } from "../fileSystemBlockSize.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  commandCandidates,
  isAntigravityCli,
  makeDeleteUnusedReleases,
  withoutEmptyPathEntries,
} from "./managedRelease.ts";
import {
  ANTIGRAVITY_CLI_MANIFEST_BASE,
  antigravityCliTarget,
  parseAntigravityCliRelease,
  type AntigravityCliReleaseAsset,
} from "./antigravityCliRelease.ts";
import { antigravityServesT3Code } from "./acp/AntigravityConfig.ts";
import {
  buildAntigravityAcpSpawnInput,
  prepareAntigravityProfile,
} from "./antigravityAuthSupport.ts";
import {
  isLauncherExecutable,
  localBinaryFingerprint,
  makeLocalBinaryProbeCache,
} from "./localBinaryProbe.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const DOWNLOAD_TIMEOUT = "45 minutes";
const RANGE_BYTES = 4 * 1024 * 1024;
const DOWNLOAD_IDLE_TIMEOUT = "1 minute";
const DOWNLOAD_STALLED_RETRIES = 3;
const isInterruptedTransfer = (
  error: unknown,
): error is HttpClientError.HttpClientError | Cause.TimeoutError =>
  Cause.isTimeoutError(error) ||
  (HttpClientError.isHttpClientError(error) &&
    (error.reason._tag === "TransportError" || error.reason._tag === "DecodeError"));
const VALIDATION_TIMEOUT = "90 seconds";
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024;
const UPDATE_CHECK_INTERVAL = 60 * 60 * 1000;
const FREE_SPACE_MARGIN = 256 * 1024 * 1024;
const RECORD_MAX_BYTES = 8 * 1024;
const PROBE_MAX_OUTPUT_BYTES = 16 * 1024;
const RELEASE_RECORD = ".install-complete.json";
const LARGE_PAGE_KERNEL_MESSAGE =
  "Google's linux-arm64 Antigravity runtime needs a kernel with 4 KiB memory pages, and this kernel uses larger pages (as on Asahi Linux or Raspberry Pi 5). Use a remote environment or a custom Antigravity executable.";

const ReleaseId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const ActiveRelease = Schema.Struct({ releaseId: ReleaseId });
const InstalledRelease = Schema.Struct({
  releaseId: ReleaseId,
  version: Schema.String,
  executable: Schema.Struct({ name: Schema.String, bytes: Schema.Number }),
});
type InstalledRelease = typeof InstalledRelease.Type;
const encodeActiveRelease = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));
const encodeInstalledRelease = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));
const decodeInstalledRelease = Schema.decodeEffect(Schema.fromJsonString(InstalledRelease));
const decodeInstallVersion = Schema.decodeUnknownOption(TrimmedNonEmptyString);

export class AntigravityInstallationError extends Schema.TaggedError<AntigravityInstallationError>()(
  "AntigravityInstallationError",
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
const isInstallationError = Schema.is(AntigravityInstallationError);
const isAcpProcessExitedError = Schema.is(EffectAcpErrors.AcpProcessExitedError);

export interface AntigravityExecutable {
  readonly executablePath: string;
  readonly source: "override" | "managed" | "path";
  readonly version: string | null;
  readonly managedVersionDirectory: string | null;
}

interface AntigravityInstallationService {
  readonly managedDirectory: string;
  readonly supported: boolean;
  readonly resolve: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError>;
  /** Hold the lease until the spawned process has exited. */
  readonly acquire: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError, Scope.Scope>;
  readonly compatibility: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  /** The `agy` on PATH when this release can run it, else null. Never uses the managed runtime. */
  readonly resolveCompatiblePath: (
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable | null, AntigravityInstallationError>;
  readonly start: Effect.Effect<ProviderInstallState, AntigravityInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, AntigravityInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly latestVersion: Effect.Effect<string | null>;
  readonly latestVersionChanges: Stream.Stream<string | null>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly recoverDownload: (input: {
    readonly executablePath: string;
    readonly version: string;
    readonly fingerprint: string;
    readonly onProgress: (message: string) => Effect.Effect<void>;
    readonly canInstall: (version: string) => Effect.Effect<boolean>;
  }) => Effect.Effect<boolean, AntigravityInstallationError>;
  /** Re-fetches Google's raw CLI channel version, even if withdrawn, for update-runner checks. */
  readonly fetchChannelVersion: Effect.Effect<string | null>;
  readonly invalidateUpdateCheck: Effect.Effect<void>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, AntigravityInstallationError>;
}

export class AntigravityInstallation extends Context.Service<
  AntigravityInstallation,
  AntigravityInstallationService
>()("t3/provider/AntigravityInstallation") {
  static readonly layer = Layer.effect(
    AntigravityInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const settings = yield* ServerSettings.ServerSettingsService;
      return yield* makeAntigravityInstallation({
        baseDir: config.baseDir,
        deleteUnusedReleases: yield* makeDeleteUnusedReleases,
        updateChecksEnabled: settings.getSettings.pipe(
          Effect.map((value) => value.enableProviderUpdateChecks),
          Effect.orElseSucceed(() => false),
        ),
      });
    }),
  ).pipe(Layer.provide(ProcessRunner.layer));
}

export interface AntigravityInstallationOptions {
  readonly baseDir: string;
  /** Checks for other users before deleting superseded releases; without it only leases count. */
  readonly deleteUnusedReleases?: Effect.Success<typeof makeDeleteUnusedReleases>;
  readonly releaseAsset?: AntigravityCliReleaseAsset | null;
  readonly updateChecksEnabled?: Effect.Effect<boolean>;
  readonly validate?: (
    executable: AntigravityExecutable,
    expectedVersion: string,
  ) => Effect.Effect<void, AntigravityInstallationError, Scope.Scope>;
}

const installationError = (operation: string, detail: string, cause?: unknown) =>
  new AntigravityInstallationError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

function parseAntigravityCliVersion(output: string): string | null {
  const match = /^(?:v|agy_acp_server_)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(output.trim());
  return match?.[1] ?? null;
}

/** Hashes `env`, or only the keys that differ from `base`; null when nothing differs. */
function hashProbeEnvironment(env: NodeJS.ProcessEnv, base?: NodeJS.ProcessEnv): string | null {
  if (env === base) return null;
  // Spreading process.env reads every value; list its keys alone and read values once below.
  const keys =
    base === undefined
      ? Object.keys(env)
      : [...new Set([...Reflect.ownKeys(base), ...Reflect.ownKeys(env)])].filter(
          (key): key is string => typeof key === "string",
        );
  const entries = keys
    .filter((key) => (base === undefined ? env[key] !== undefined : env[key] !== base[key]))
    .toSorted()
    .map((key) => [key, env[key] ?? null]);
  if (base !== undefined && entries.length === 0) return null;
  return NodeCrypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

interface ProbedExternalAntigravity {
  readonly version: string | null;
  readonly supportsAcp: boolean;
  readonly retryable?: boolean;
}

function isRunning(state: ProviderInstallState) {
  return (
    state.phase === "downloading" || state.phase === "extracting" || state.phase === "verifying"
  );
}

export const makeAntigravityInstallation = Effect.fn("AntigravityInstallation.make")(function* (
  options: AntigravityInstallationOptions,
) {
  const manifestService = yield* ModelManifest.ModelManifest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  let releaseAsset = options.releaseAsset ?? null;
  const supported =
    options.releaseAsset === undefined
      ? antigravityCliTarget(platform, arch) !== null
      : options.releaseAsset !== null;
  const cliExecutableName = platform === "win32" ? "agy.exe" : "antigravity";
  const managedDirectory = path.join(
    options.baseDir,
    "tools",
    "antigravity-acp",
    `${platform}-${arch}`,
  );
  const versionsDirectory = path.join(managedDirectory, "versions");
  const activePath = path.join(managedDirectory, "active.json");
  const manifestVersion = yield* SubscriptionRef.make<string | null>(releaseAsset?.version ?? null);
  // Keep the probe cache outside managedDirectory so PATH-only installs leave canRemove false.
  const localProbeCache = makeLocalBinaryProbeCache<ProbedExternalAntigravity>({
    probePath: path.join(options.baseDir, "tools", "antigravity-local-probe.json"),
    fs,
    path,
    toPersisted: (probed) =>
      probed.supportsAcp && probed.version !== null && !probed.retryable ? probed.version : null,
    fromPersisted: (version) => ({ version, supportsAcp: true }),
    shouldRetry: (probed) => probed?.retryable === true,
  });
  // Windows briefly keeps handles on fresh runtime files after taskkill or an antivirus scan; retry for up to 10 seconds.
  const retryWhileWindowsHoldsHandles = <
    A,
    E extends PlatformError.PlatformError | AntigravityInstallationError,
    R,
  >(
    effect: Effect.Effect<A, E, R>,
  ) =>
    effect.pipe(
      Effect.retry({
        times: platform === "win32" ? 40 : 0,
        schedule: Schedule.spaced("250 millis"),
        while: (error) =>
          error._tag === "PlatformError" &&
          (error.reason._tag === "PermissionDenied" ||
            error.reason._tag === "Busy" ||
            error.reason._tag === "Unknown"),
      }),
    );
  const gate = yield* Semaphore.make(1);
  const refreshLock = yield* Semaphore.make(1);
  const leases = new Map<string, number>();
  // Only the detached root falls outside future removals. Never sweep another server's trees.
  let pendingRootRemoval: Effect.Effect<void, PlatformError.PlatformError> | undefined;
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  const state = yield* SubscriptionRef.make<ProviderInstallState>({
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: releaseAsset?.version ?? null,
    installedVersion: null,
    canRemove: false,
    message: null,
  });

  const compatibility = Effect.fn("AntigravityInstallation.compatibility")(function* (
    version: string,
  ) {
    return ModelManifest.providerCompatibility(yield* manifestService.current, DRIVER, version);
  });
  const isWithdrawn = Effect.fn("AntigravityInstallation.isWithdrawn")(function* (version: string) {
    const status = (yield* compatibility(version))?.status;
    return status === "broken" || status === "unsupported";
  });

  // active.json can change outside this process (another server or a manual rollback). Keep the
  // in-memory state behind setup and version advisories aligned with what resolves on disk.
  const syncManagedState = Effect.fn("AntigravityInstallation.syncManagedState")(function* (
    installed: AntigravityExecutable | null,
  ) {
    const eligibleVersion = Effect.gen(function* () {
      const version = yield* SubscriptionRef.get(manifestVersion);
      return version !== null && !(yield* isWithdrawn(version)) ? version : null;
    });
    yield* SubscriptionRef.updateEffect(state, (current) => {
      if (isRunning(current)) return Effect.succeed(current);
      if (installed === null) {
        return Effect.gen(function* () {
          const canRemove = yield* holdsManagedRuntime;
          const version = yield* eligibleVersion;
          if (
            current.source == null &&
            current.installedVersion === null &&
            current.executablePath == null &&
            current.canRemove === canRemove &&
            current.version === version
          ) {
            return current;
          }
          return {
            ...current,
            source: null,
            installedVersion: null,
            executablePath: null,
            canRemove,
            version,
          } satisfies ProviderInstallState;
        });
      }
      if (installed.version === null) return Effect.succeed(current);
      const installedVersion = installed.version;
      return Effect.gen(function* () {
        const withdrawn = yield* isWithdrawn(installedVersion);
        const eligible = yield* eligibleVersion;
        const keepInstalled =
          !withdrawn &&
          (eligible === null || compareSemverVersions(installedVersion, eligible) > 0);
        const version = keepInstalled ? installedVersion : eligible;
        if (
          current.source === "managed" &&
          current.installedVersion === installedVersion &&
          current.executablePath === installed.executablePath &&
          current.canRemove &&
          current.version === version
        ) {
          return current;
        }
        return {
          ...current,
          source: "managed",
          installedVersion,
          executablePath: installed.executablePath,
          canRemove: true,
          version,
        } satisfies ProviderInstallState;
      });
    });
  });
  const ensureEligible = Effect.fn("AntigravityInstallation.ensureEligible")(function* (
    version: string,
  ) {
    if (yield* isWithdrawn(version))
      return yield* installationError(
        "verify",
        "This Antigravity release was withdrawn. Check for updates and try again.",
      );
  });

  const readRecord = Effect.fn("AntigravityInstallation.readRecord")(function* <A>(
    filePath: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(filePath);
    if (info.type !== "File" || Number(info.size) > RECORD_MAX_BYTES) {
      return yield* installationError(
        "resolve",
        "The managed runtime record is invalid. Reinstall Antigravity.",
      );
    }
    const contents = yield* fs.readFileString(filePath);
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(contents);
  });

  const executableFile = Effect.fn("AntigravityInstallation.executableFile")(function* (
    filePath: string,
    bytes?: number,
  ) {
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    return (
      Option.isSome(info) &&
      info.value.type === "File" &&
      (bytes === undefined || Number(info.value.size) === bytes) &&
      (platform === "win32" || (info.value.mode & 0o111) !== 0)
    );
  });

  const isSymlink = Effect.fn("AntigravityInstallation.isSymlink")(function* (filePath: string) {
    return yield* fs.readLink(filePath).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });

  const isInsideDirectory = Effect.fn("AntigravityInstallation.isInsideDirectory")(function* (
    targetPath: string,
    rootDirectory: string,
  ) {
    const realRoot = yield* fs.realPath(rootDirectory).pipe(Effect.option);
    const realTarget = yield* fs.realPath(targetPath).pipe(Effect.option);
    if (Option.isNone(realRoot) || Option.isNone(realTarget)) return false;
    return (
      realTarget.value === realRoot.value ||
      realTarget.value.startsWith(`${realRoot.value}${path.sep}`)
    );
  });

  const hasSymlinkedManagedRoot = Effect.gen(function* () {
    return (yield* isSymlink(managedDirectory)) || (yield* isSymlink(versionsDirectory));
  });

  // install creates versions/ before downloading, so a failed install can leave it empty with nothing to remove.
  // A directory that exists but cannot be listed still counts: remove() restores access before deleting it.
  const holdsManagedRuntime = Effect.gen(function* () {
    if (pendingRootRemoval) return true;
    if (yield* hasSymlinkedManagedRoot) return true;
    if (!(yield* fs.exists(managedDirectory))) return false;
    const entries = yield* fs.readDirectory(managedDirectory).pipe(Effect.option);
    if (Option.isNone(entries)) return true;
    if (entries.value.some((entry) => entry !== "versions")) return true;
    if (!(yield* fs.exists(versionsDirectory))) return false;
    const versions = yield* fs.readDirectory(versionsDirectory).pipe(Effect.option);
    return Option.isNone(versions) || versions.value.length > 0;
  });

  const ensureRealManagedRoot = Effect.fn("AntigravityInstallation.ensureRealManagedRoot")(
    function* (operation: "install" | "activate" | "resolve") {
      if (yield* hasSymlinkedManagedRoot) {
        return yield* installationError(
          operation,
          "The managed Antigravity directory is a symbolic link. Remove it and reinstall.",
        );
      }
    },
  );

  const isLockContentionError = (cause: unknown) =>
    isInstallationError(cause) &&
    Predicate.isObject(cause.cause) &&
    Predicate.hasProperty(cause.cause, "code") &&
    cause.cause.code === "ELOCKED";

  type LockGuard = Effect.Effect<void, AntigravityInstallationError>;

  // Prevent the native CLI auto-updater from staging and replacing the managed binary in place.
  const lockReleaseDirectory = Effect.fn("AntigravityInstallation.lockReleaseDirectory")(function* (
    directory: string,
    executablePath: string,
    ensureLockHeld: LockGuard,
    strict: boolean,
  ) {
    if (platform === "win32") return;
    const recordPath = path.join(directory, RELEASE_RECORD);
    const apply = Effect.gen(function* () {
      if (
        (yield* hasSymlinkedManagedRoot) ||
        (yield* isSymlink(directory)) ||
        (yield* isSymlink(executablePath)) ||
        (yield* isSymlink(recordPath)) ||
        !(yield* isInsideDirectory(directory, versionsDirectory)) ||
        !(yield* isInsideDirectory(executablePath, directory)) ||
        !(yield* isInsideDirectory(recordPath, directory))
      ) {
        return yield* installationError(
          "activate",
          "The managed Antigravity runtime contains an unexpected symbolic link. Reinstall it.",
        );
      }
      yield* ensureLockHeld;
      yield* fs.chmod(executablePath, 0o555);
      yield* ensureLockHeld;
      yield* fs.chmod(recordPath, 0o400);
      yield* ensureLockHeld;
      yield* fs.chmod(directory, 0o500);
    });
    if (strict) {
      yield* apply;
    } else {
      yield* apply.pipe(Effect.ignore);
    }
  });

  const unlockDirectoryTree = Effect.fn("AntigravityInstallation.unlockDirectoryTree")(function* (
    directory: string,
    ensureLockHeld: LockGuard,
  ): Effect.fn.Return<void, AntigravityInstallationError> {
    if (platform === "win32") return;
    if (
      (yield* hasSymlinkedManagedRoot) ||
      (yield* isSymlink(directory)) ||
      !(yield* isInsideDirectory(directory, managedDirectory))
    ) {
      return;
    }
    const info = yield* fs.stat(directory).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "Directory") return;
    yield* ensureLockHeld;
    yield* fs.chmod(directory, 0o700).pipe(Effect.ignore);
    const entries = yield* fs.readDirectoryEntries(directory).pipe(Effect.orElseSucceed(() => []));
    for (const { name, type } of entries) {
      if (type === "Directory" || type === "Unknown")
        yield* unlockDirectoryTree(path.join(directory, name), ensureLockHeld);
    }
  });

  // A recursive delete cannot be cancelled. Detach the tree so a new lock owner can reuse its path.
  const removeManagedTree = Effect.fn("AntigravityInstallation.removeManagedTree")(function* (
    directory: string,
    ensureLockHeld: LockGuard,
  ) {
    const detached = path.join(path.dirname(directory), `.remove-${yield* random.uuidV4()}`);
    const removeDetached = fs
      .remove(detached, { recursive: true, force: true })
      .pipe(retryWhileWindowsHoldsHandles);
    const restoreForRetry = Effect.gen(function* () {
      if (directory === managedDirectory) {
        pendingRootRemoval = removeDetached;
        yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));
      }
      if ((yield* fs.exists(directory)) || (yield* isSymlink(directory))) return;
      yield* ensureLockHeld;
      yield* fs.rename(detached, directory);
      if (directory === managedDirectory) pendingRootRemoval = undefined;
    });
    yield* ensureLockHeld.pipe(
      Effect.andThen(fs.rename(directory, detached)),
      retryWhileWindowsHoldsHandles,
      Effect.andThen(
        removeDetached.pipe(Effect.onError(() => restoreForRetry.pipe(Effect.ignore))),
      ),
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.void,
      ),
      Effect.uninterruptible,
    );
  });

  const removeReleaseDirectory = Effect.fn("AntigravityInstallation.removeReleaseDirectory")(
    function* (directory: string, ensureLockHeld: LockGuard) {
      yield* unlockDirectoryTree(directory, ensureLockHeld);
      yield* removeManagedTree(directory, ensureLockHeld);
    },
  );

  // Serialize resolve, publish, activation, pruning, and removal across server instances sharing managedDirectory.
  // Locking managedDirectory places the lock directory beside it so remove() can delete managedDirectory safely.
  const withManagedLock = <A, E, R>(
    operation: "activate" | "remove" | "resolve",
    effect: (ensureLockHeld: LockGuard) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | AntigravityInstallationError, R> =>
    Effect.scoped(
      Effect.gen(function* () {
        const lostError = (cause?: unknown) =>
          installationError(
            operation,
            "Lost the lock on the managed Antigravity directory. Try again.",
            cause,
          );
        const lost = yield* Deferred.make<never, AntigravityInstallationError>();
        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              lock(managedDirectory, {
                realpath: false,
                stale: 30_000,
                update: 10_000,
                retries: { retries: 60, minTimeout: 25, maxTimeout: 150 },
                onCompromised: (cause) => {
                  Deferred.doneUnsafe(lost, Effect.fail(lostError(cause)));
                },
              }),
            catch: (cause) =>
              installationError(
                operation,
                Predicate.isObject(cause) &&
                  Predicate.hasProperty(cause, "code") &&
                  cause.code === "ELOCKED"
                  ? "Another Antigravity installation is already in progress. Try again."
                  : "Could not lock the managed Antigravity directory. Try again.",
                cause,
              ),
          }),
          (release) =>
            Deferred.isDoneUnsafe(lost)
              ? Effect.void
              : Effect.promise(() => release().catch(() => undefined)),
        );
        const ensureLockHeld = Effect.suspend(() =>
          Deferred.isDoneUnsafe(lost) ? Deferred.await(lost) : Effect.void,
        );
        return yield* Effect.raceFirst(effect(ensureLockHeld), Deferred.await(lost));
      }),
    );

  const inspectManagedFile = Effect.fn("AntigravityInstallation.inspectManagedFile")(function* (
    filePath: string,
    expectedBytes: number,
  ) {
    if (yield* isSymlink(filePath)) return "incomplete" as const;
    const info = yield* fs.stat(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (
      info === null ||
      info.type !== "File" ||
      (platform !== "win32" && (info.mode & 0o111) === 0)
    ) {
      return "incomplete" as const;
    }
    return Number(info.size) === expectedBytes ? ("ok" as const) : ("changed" as const);
  });

  const inspectRelease = Effect.fn("AntigravityInstallation.inspectRelease")(function* (
    releaseId: string,
  ) {
    const incomplete = () =>
      ({
        _tag: "repairable",
        error: installationError(
          "resolve",
          "The managed Antigravity runtime is incomplete. Reinstall it.",
        ),
      }) as const;
    const invalidRecord = (cause?: unknown) =>
      ({
        _tag: "repairable",
        error: installationError(
          "resolve",
          "The managed runtime record is invalid. Reinstall Antigravity.",
          cause,
        ),
      }) as const;
    if (yield* hasSymlinkedManagedRoot) return incomplete();
    const directory = path.join(versionsDirectory, releaseId);
    if (yield* isSymlink(directory)) return incomplete();
    const directoryInfo = yield* fs.stat(directory).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (directoryInfo === null || directoryInfo.type !== "Directory") return incomplete();
    const recordPath = path.join(directory, RELEASE_RECORD);
    if (yield* isSymlink(recordPath)) return incomplete();
    const recordInfo = yield* fs.stat(recordPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (recordInfo === null) return incomplete();
    if (recordInfo.type !== "File" || Number(recordInfo.size) > RECORD_MAX_BYTES) {
      return invalidRecord();
    }
    const readResult = yield* fs.readFileString(recordPath).pipe(
      Effect.map((contents) => ({ _tag: "ok" as const, contents })),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed({ _tag: "missing" as const }),
      ),
      Effect.catchIf(
        (error) => error.reason._tag === "PermissionDenied",
        (error) => Effect.succeed({ _tag: "unreadable" as const, error }),
      ),
    );
    if (readResult._tag === "missing") return incomplete();
    if (readResult._tag === "unreadable") return invalidRecord(readResult.error);
    const decoded = yield* decodeInstalledRelease(readResult.contents).pipe(Effect.option);
    if (Option.isNone(decoded)) return invalidRecord();
    const record = decoded.value;
    if (record.releaseId === releaseId && record.executable.name !== cliExecutableName) {
      return {
        _tag: "repairable" as const,
        legacyVersion: Option.getOrUndefined(decodeInstallVersion(record.version)),
        error: installationError(
          "resolve",
          `Antigravity ${record.version} predates the Antigravity CLI and no longer works with this T3 Code release. Update it in Antigravity setup.`,
        ),
      };
    }
    if (
      record.releaseId !== releaseId ||
      !Number.isSafeInteger(record.executable.bytes) ||
      record.executable.bytes <= 0 ||
      !record.version.trim()
    ) {
      return incomplete();
    }
    const executablePath = path.join(directory, record.executable.name);
    const executableStatus = yield* inspectManagedFile(executablePath, record.executable.bytes);
    if (executableStatus === "incomplete") return incomplete();
    if (executableStatus === "changed") {
      return {
        _tag: "repairable" as const,
        error: installationError(
          "resolve",
          "The managed Antigravity runtime changed on disk. Reinstall it in Antigravity setup.",
        ),
      };
    }
    return {
      _tag: "valid" as const,
      executable: {
        executablePath,
        source: "managed" as const,
        version: record.version,
        managedVersionDirectory: directory,
      } satisfies AntigravityExecutable,
    };
  });

  const completedRelease = Effect.fn("AntigravityInstallation.completedRelease")(function* (
    releaseId: string,
  ) {
    const inspected = yield* inspectRelease(releaseId);
    if (inspected._tag === "repairable") return yield* inspected.error;
    return inspected.executable;
  });

  const isManagedVersionCandidate = Effect.fn("AntigravityInstallation.isManagedVersionCandidate")(
    function* (executablePath: string) {
      const realVersions = yield* fs.realPath(versionsDirectory).pipe(Effect.option);
      const directory = path.dirname(executablePath);
      return (
        Option.isSome(realVersions) &&
        path.dirname(directory) === realVersions.value &&
        /^[a-f0-9]{64}$/u.test(path.basename(directory))
      );
    },
  );

  const runExternalProbeCommand = Effect.fn("AntigravityInstallation.runExternalProbeCommand")(
    function* (
      executablePath: string,
      args: ReadonlyArray<string>,
      processEnvironment: NodeJS.ProcessEnv,
      collectStdout: boolean,
    ) {
      const spawnEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(processEnvironment)) {
        if (value !== undefined) spawnEnv[key] = value;
      }
      spawnEnv.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
      const resolved = yield* resolveSpawnCommand(executablePath, args, { env: spawnEnv }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          env: spawnEnv,
          extendEnv: false,
          shell: resolved.shell,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          // Escalate past SIGTERM so a hung PATH binary cannot stall scoped cleanup or hold `gate`.
          forceKillAfter: "1 second",
        }),
      );
      return yield* Effect.all(
        [
          collectStdout
            ? collectUint8StreamText({
                stream: child.stdout,
                maxBytes: PROBE_MAX_OUTPUT_BYTES,
              }).pipe(Effect.map((result) => (result.truncated ? null : result.text)))
            : Stream.runDrain(child.stdout).pipe(Effect.as("")),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
    },
    Effect.scoped,
    Effect.timeoutOption("5 seconds"),
    // Timeouts and nonzero exits can be transient (cold start, antivirus), so retry after the cooldown.
    Effect.map((result) =>
      Option.isSome(result) && result.value[1] === 0
        ? { output: result.value[0], retryable: false }
        : { output: null, retryable: true },
    ),
    // Node throws ENOEXEC synchronously for non-executable-format files, which Effect surfaces as a defect.
    Effect.catchDefect(() => Effect.succeed({ output: null, retryable: false })),
    // Transient spawn/stream errors retry after the cooldown instead of poisoning the cache.
    Effect.orElseSucceed(() => ({ output: null, retryable: true })),
  );

  // Hashing reads every process.env value, each a scan of the environment. Launcher results
  // expire after their TTL and rerun with the live env, so an env object's hash can be reused.
  const launcherEnvironmentHashes = new WeakMap<NodeJS.ProcessEnv, string | null>();
  const launcherEnvironmentHash = (processEnvironment: NodeJS.ProcessEnv) => {
    const cached = launcherEnvironmentHashes.get(processEnvironment);
    if (cached !== undefined) return cached;
    const hash = hashProbeEnvironment(processEnvironment);
    launcherEnvironmentHashes.set(processEnvironment, hash);
    return hash;
  };

  const probeExternalVersion = Effect.fn("AntigravityInstallation.probeExternalVersion")(
    function* (
      executablePath: string,
      realExecutablePath: string,
      processEnvironment: NodeJS.ProcessEnv,
    ) {
      const info = yield* fs.stat(executablePath);
      const launcher = yield* isLauncherExecutable({ realExecutablePath, platform, fs, path });
      // Instances share this cache, so scope results to what can change them: the whole env for
      // launchers, and an instance's env overrides (such as LD_LIBRARY_PATH) for native binaries.
      const envHash = launcher
        ? launcherEnvironmentHash(processEnvironment)
        : hashProbeEnvironment(processEnvironment, environment);
      const fingerprint = localBinaryFingerprint({ realExecutablePath, info, extra: envHash });
      const probed = yield* localProbeCache.probe({
        executablePath,
        ...(envHash === null ? {} : { cacheKey: `${executablePath}\0${envHash}` }),
        fingerprint,
        persists: !launcher,
        run: Effect.gen(function* () {
          const versionResult = yield* runExternalProbeCommand(
            executablePath,
            ["--version"],
            processEnvironment,
            true,
          );
          if (versionResult.retryable) {
            return {
              version: null,
              supportsAcp: false,
              retryable: true,
            } satisfies ProbedExternalAntigravity;
          }
          const version =
            versionResult.output === null ? null : parseAntigravityCliVersion(versionResult.output);
          if (version === null) return null;
          const acpResult = yield* runExternalProbeCommand(
            executablePath,
            ["acp", "--help"],
            processEnvironment,
            false,
          );
          return {
            version,
            supportsAcp: acpResult.output !== null,
            ...(acpResult.retryable ? { retryable: true } : {}),
          } satisfies ProbedExternalAntigravity;
        }),
      });
      return probed === null || probed.version === null
        ? null
        : { version: probed.version, supportsAcp: probed.supportsAcp };
    },
    Effect.orElseSucceed(() => null),
  );

  const isCompatiblePathVersion = Effect.fn("AntigravityInstallation.isCompatiblePathVersion")(
    function* (version: string) {
      return !(yield* isWithdrawn(version)) && antigravityServesT3Code(version);
    },
  );

  const isInsideManagedDirectory = Effect.fn("AntigravityInstallation.isInsideManagedDirectory")(
    function* (realExecutablePath: string) {
      const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
      const root = Option.getOrElse(realManaged, () => managedDirectory);
      return realExecutablePath.startsWith(`${root}${path.sep}`);
    },
  );

  // Every PATH match, so a candidate that is not the CLI falls through to later entries.
  const cliCandidates = (command: string, processEnvironment = environment) =>
    commandCandidates(
      command,
      withoutEmptyPathEntries(processEnvironment, platform),
      () => false,
    ).pipe(
      Effect.map((candidates) => candidates.map((candidate) => path.resolve(candidate))),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const resolveManagedUnlocked = Effect.fn("AntigravityInstallation.resolveManagedUnlocked")(
    function* () {
      if (!(yield* fs.exists(activePath))) {
        yield* syncManagedState(null);
        return null;
      }
      yield* ensureRealManagedRoot("resolve");
      const active = yield* readRecord(activePath, ActiveRelease);
      const installed = yield* completedRelease(active.releaseId);
      yield* syncManagedState(installed);
      if (yield* isWithdrawn(installed.version))
        return yield* installationError(
          "resolve",
          `Antigravity ${installed.version} no longer works with this T3 Code release. Update it in Antigravity setup.`,
        );
      return installed;
    },
  );

  const resolveManaged = Effect.fn("AntigravityInstallation.resolveManaged")(function* () {
    if (!(yield* fs.exists(managedDirectory)) || !(yield* fs.exists(activePath))) {
      yield* syncManagedState(null);
      return null;
    }
    return yield* withManagedLock("resolve", () => resolveManagedUnlocked());
  });

  const resolveOverrideUnlocked = Effect.fn("AntigravityInstallation.resolveOverrideUnlocked")(
    function* (override: string, processEnvironment: NodeJS.ProcessEnv) {
      for (const candidate of yield* cliCandidates(override, processEnvironment)) {
        if (!(yield* executableFile(candidate))) continue;
        const realExecutablePath = yield* fs.realPath(candidate);
        if (yield* isManagedVersionCandidate(realExecutablePath)) {
          const releaseId = path.basename(path.dirname(realExecutablePath));
          const installed = yield* completedRelease(releaseId);
          return { ...installed, source: "override" as const } satisfies AntigravityExecutable;
        }
        // Keep launcher symlinks intact: version-manager shims dispatch by their invoked name.
        if (!isAntigravityCli(candidate, realExecutablePath)) continue;
        return {
          executablePath: candidate,
          source: "override" as const,
          version: null,
          managedVersionDirectory: null,
        } satisfies AntigravityExecutable;
      }
      return yield* installationError(
        "resolve",
        "The custom Antigravity executable is missing or not executable, or it is not the agy CLI.",
      );
    },
  );

  const resolveOverride = Effect.fn("AntigravityInstallation.resolveOverride")(function* (
    override: string,
    processEnvironment: NodeJS.ProcessEnv,
  ) {
    // Resolve an external CLI outside versions/ without taking the managed lock so a read-only
    // managed parent never blocks unrelated overrides.
    for (const candidate of yield* cliCandidates(override, processEnvironment)) {
      if (!(yield* executableFile(candidate))) continue;
      const realExecutablePath = yield* fs.realPath(candidate).pipe(Effect.option);
      if (Option.isNone(realExecutablePath)) continue;
      if (yield* isManagedVersionCandidate(realExecutablePath.value)) break;
      if (!isAntigravityCli(candidate, realExecutablePath.value)) continue;
      return {
        executablePath: candidate,
        source: "override" as const,
        version: null,
        managedVersionDirectory: null,
      } satisfies AntigravityExecutable;
    }
    // Wait on the managed lock before concluding an override into versions/ is missing,
    // because a concurrent repair temporarily displaces the release directory.
    if (yield* fs.exists(managedDirectory)) {
      return yield* withManagedLock("resolve", () =>
        resolveOverrideUnlocked(override, processEnvironment),
      );
    }
    return yield* resolveOverrideUnlocked(override, processEnvironment);
  });

  const resolvePath = Effect.fn("AntigravityInstallation.resolvePath")(function* (
    processEnvironment: NodeJS.ProcessEnv,
  ) {
    let incompatible: AntigravityExecutable | null = null;
    let unversioned: AntigravityExecutable | null = null;
    for (const candidate of yield* cliCandidates("agy", processEnvironment)) {
      if (!(yield* executableFile(candidate))) continue;
      const resolved = yield* fs.realPath(candidate).pipe(Effect.option);
      if (Option.isNone(resolved)) continue;
      const realExecutablePath = resolved.value;
      if (yield* isInsideManagedDirectory(realExecutablePath)) continue;
      if (!isAntigravityCli(candidate, realExecutablePath)) continue;
      const probed = yield* probeExternalVersion(candidate, realExecutablePath, processEnvironment);
      if (probed === null) {
        // A failed or slow probe must not hide a PATH CLI; the ACP handshake still checks its version.
        unversioned ??= {
          executablePath: candidate,
          source: "path",
          version: null,
          managedVersionDirectory: null,
        };
        continue;
      }
      const executable = {
        executablePath: candidate,
        source: "path" as const,
        version: probed.version,
        managedVersionDirectory: null,
      } satisfies AntigravityExecutable;
      const compatible = yield* isCompatiblePathVersion(probed.version);
      if (probed.supportsAcp && compatible) {
        return { _tag: "compatible" as const, executable };
      }
      // Keep older CLIs that predate `acp --help` as incompatible candidates so setup can offer `agy update`.
      if (probed.supportsAcp || !compatible) {
        incompatible ??= executable;
      } else {
        // `acp --help` failed or timed out on a supported version: keep it usable but unverified.
        unversioned ??= { ...executable, version: null };
      }
    }
    const fallback = incompatible ?? unversioned;
    return fallback === null ? null : { _tag: "incompatible" as const, executable: fallback };
  });

  const resolve: AntigravityInstallationService["resolve"] = Effect.fn(
    "AntigravityInstallation.resolve",
  )(
    function* (binaryPath?: string, processEnvironment = environment) {
      const override = expandHomePath(binaryPath?.trim() ?? "", yield* HostProcess.HomeDirectory);
      if (override) {
        return yield* resolveOverride(override, processEnvironment);
      }
      const fromPath = yield* resolvePath(processEnvironment);
      if (fromPath?._tag === "compatible") return fromPath.executable;
      const managed = yield* resolveManaged();
      if (managed !== null) return managed;
      if (fromPath !== null) return fromPath.executable;
      return yield* installationError(
        "resolve",
        supported
          ? "Antigravity ACP runtime is not installed. Install it in this environment's provider settings or set a custom ACP executable path. The Antigravity app, IDE, and CLI are separate installations."
          : `Google does not publish an Antigravity runtime for ${platform}-${arch}. Use a supported environment or a custom executable.`,
      );
    },
    Effect.mapError(
      wrapFailure(
        "resolve",
        "Could not read the Antigravity installation. Reinstall it or set a custom executable path.",
      ),
    ),
  );

  const resolveCompatiblePath: AntigravityInstallationService["resolveCompatiblePath"] = Effect.fn(
    "AntigravityInstallation.resolveCompatiblePath",
  )(
    function* (processEnvironment = environment) {
      const fromPath = yield* resolvePath(processEnvironment);
      return fromPath?._tag === "compatible" ? fromPath.executable : null;
    },
    Effect.mapError(wrapFailure("resolve", "Could not check the Antigravity CLI on PATH.")),
  );

  const acquire = (binaryPath?: string, processEnvironment?: NodeJS.ProcessEnv) =>
    Effect.acquireRelease(
      gate.withPermit(
        Effect.gen(function* () {
          const executable = yield* resolve(binaryPath, processEnvironment);
          const directory = executable.managedVersionDirectory;
          if (directory) leases.set(directory, (leases.get(directory) ?? 0) + 1);
          return executable;
        }),
      ),
      (executable) =>
        gate.withPermit(
          Effect.sync(() => {
            const directory = executable.managedVersionDirectory;
            if (!directory) return;
            const remaining = (leases.get(directory) ?? 1) - 1;
            if (remaining > 0) leases.set(directory, remaining);
            else leases.delete(directory);
          }),
        ),
    );

  const withValidationTimeout = Effect.timeoutOrElse({
    duration: VALIDATION_TIMEOUT,
    orElse: () =>
      Effect.fail(
        installationError(
          "verify",
          "Antigravity runtime verification timed out after 90 seconds. Check this environment's server logs for startup errors, then retry installation.",
        ),
      ),
  });
  const validate =
    options.validate ??
    Effect.fn("AntigravityInstallation.validate")(
      function* (executable: AntigravityExecutable, expectedVersion: string) {
        const validationScope = yield* Effect.scope;
        const profileDirectory = yield* Effect.acquireRelease(
          fs.makeTempDirectory({ prefix: "t3-antigravity-validate-" }),
          (directory) =>
            fs
              .remove(directory, { recursive: true, force: true })
              .pipe(retryWhileWindowsHoldsHandles, Effect.orDie),
        );
        const profile = yield* prepareAntigravityProfile({
          profileDirectory,
          platform,
          baseEnv: environment,
        });
        const { makeAntigravityAcpRuntime } = yield* Effect.tryPromise({
          try: () => import("./acp/AntigravityAcpSupport.ts"),
          catch: (cause) =>
            new AntigravityInstallationError({
              operation: "verify",
              detail: "Failed to load the Antigravity ACP runtime.",
              cause,
            }),
        });
        const runtime = yield* makeAntigravityAcpRuntime({
          spawn: buildAntigravityAcpSpawnInput({
            installation: executable,
            profile,
            cwd: profileDirectory,
            baseEnv: environment,
          }),
          cwd: profileDirectory,
          childProcessSpawner:
            platform === "win32"
              ? ChildProcessSpawner.make(
                  Effect.fnUntraced(function* (command) {
                    const child = yield* spawner.spawn(command);
                    // Stop PyInstaller's tree before ACP closes pipes; after launcher exit, taskkill cannot reach children holding DLLs open.
                    yield* Scope.addFinalizer(
                      validationScope,
                      child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore),
                    );
                    return child;
                  }),
                )
              : spawner,
        });
        const initialized = yield* runtime.initialize();
        if (
          initialized.agentInfo?.name !== "Antigravity ACP Server" ||
          initialized.agentInfo?.version !== expectedVersion ||
          (initialized.protocolVersion !== 1 && initialized.protocolVersion !== 2) ||
          initialized.agentCapabilities?.loadSession !== true ||
          !initialized.agentCapabilities.sessionCapabilities?.resume ||
          !initialized.agentCapabilities.auth?.logout ||
          !initialized.authMethods?.some((method) => method.id === "oauth-personal")
        ) {
          return yield* installationError(
            "verify",
            "The downloaded runtime did not identify as the expected Google Antigravity release.",
          );
        }
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError((cause) => {
        if (isInstallationError(cause)) return cause;
        const stderr = isAcpProcessExitedError(cause) ? (cause.stderr ?? "") : "";
        const detail = /\b(?:AF_INET6|enforce_kernel_ipv6_support)\b/.test(stderr)
          ? "Antigravity requires IPv6 socket support. Enable IPv6 in this environment. On WSL, remove ipv6.disable=1 from .wslconfig and run wsl --shutdown."
          : /page-size\.cc|Compile-time page size does not match/.test(stderr)
            ? LARGE_PAGE_KERNEL_MESSAGE
            : "The downloaded Antigravity runtime could not start in this environment.";
        return installationError("verify", detail, cause);
      }),
    );

  const supersededReleases = Effect.gen(function* () {
    const active = yield* readRecord(activePath, ActiveRelease);
    return (yield* fs.readDirectory(versionsDirectory))
      .filter((entry) => entry !== active.releaseId && /^[a-f0-9]{64}$/u.test(entry))
      .map((entry) => path.join(versionsDirectory, entry));
  });
  const removeSuperseded = (ensureLockHeld: LockGuard) =>
    Effect.fnUntraced(
      function* (directory: string) {
        if ((yield* hasSymlinkedManagedRoot) || leases.has(directory)) return;
        // Another server may have activated it since it was listed.
        const active = yield* readRecord(activePath, ActiveRelease);
        if (active.releaseId !== path.basename(directory))
          yield* removeReleaseDirectory(directory, ensureLockHeld);
      },
      (removal) => Effect.ignore(removal),
    );

  // Each update lands in its own directory. Best effort: what stays is checked again on the next
  // start or update.
  const pruneNow = Effect.gen(function* () {
    if (!(yield* fs.exists(activePath))) return;
    const superseded = yield* supersededReleases;
    const withInstallLock = (
      use: (remove: ReturnType<typeof removeSuperseded>) => Effect.Effect<void>,
    ) =>
      withManagedLock("activate", (ensureLockHeld) => use(removeSuperseded(ensureLockHeld))).pipe(
        // An install may be verifying a release that is already on disk.
        Effect.when(SubscriptionRef.get(state).pipe(Effect.map((current) => !isRunning(current)))),
        gate.withPermit,
        Effect.ignore,
      );
    yield* options.deleteUnusedReleases
      ? options.deleteUnusedReleases(superseded, withInstallLock)
      : withInstallLock((remove) => Effect.forEach(superseded, remove, { discard: true }));
  }).pipe(Effect.ignore, Effect.withSpan("AntigravityInstallation.pruneInactiveReleases"));
  // Reading the process list is slow, so startup and activation do not wait for it.
  const pruneInactiveReleases = options.deleteUnusedReleases
    ? pruneNow.pipe(Effect.interruptible, Effect.forkIn(serviceScope), Effect.asVoid)
    : pruneNow;

  const downloadVerified = Effect.fn("AntigravityInstallation.downloadVerified")(function* (
    asset: AntigravityCliReleaseAsset,
    archivePath: string,
    onStandaloneProgress?: (message: string) => Effect.Effect<void>,
  ) {
    let downloadedBytes = 0;
    let lastProgressAt = yield* Clock.currentTimeMillis;
    const get = (range?: string) => {
      const request = HttpClientRequest.get(asset.url);
      return http
        .execute(range ? HttpClientRequest.setHeader(request, "range", range) : request)
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.timeout(DOWNLOAD_IDLE_TIMEOUT),
        );
    };
    const body = (response: HttpClientResponse.HttpClientResponse) =>
      response.stream.pipe(
        Stream.timeoutOrElse({
          duration: DOWNLOAD_IDLE_TIMEOUT,
          orElse: () => Stream.fail(new Cause.TimeoutError()),
        }),
      );
    // Keep at most four ranges in flight. Ordered emission lets the same sink write the
    // file sequentially even when later requests complete first.
    const rangedBody = (first: HttpClientResponse.HttpClientResponse, total: number) =>
      Stream.range(0, Math.ceil(total / RANGE_BYTES) - 1, 1).pipe(
        Stream.mapEffect(
          (index) => {
            const start = index * RANGE_BYTES;
            const end = Math.min(start + RANGE_BYTES, total) - 1;
            const bytes = new Uint8Array(end - start + 1);
            let offset = start;
            let initial = index === 0 ? first : undefined;
            return Effect.gen(function* () {
              if (offset > end) return bytes;
              const response = initial ?? (yield* get(`bytes=${offset}-${end}`));
              initial = undefined;
              if (
                response.status !== 206 ||
                response.headers["content-range"] !== `bytes ${offset}-${end}/${total}`
              ) {
                return yield* installationError(
                  "download",
                  "Google returned a mismatched Antigravity download range.",
                );
              }
              yield* body(response).pipe(
                Stream.runForEach((chunk) => {
                  if (offset + chunk.byteLength > end + 1) {
                    return Effect.fail(
                      installationError(
                        "download",
                        "The Antigravity range exceeded its requested size.",
                      ),
                    );
                  }
                  bytes.set(chunk, offset - start);
                  offset += chunk.byteLength;
                  return Effect.void;
                }),
              );
              if (offset <= end)
                return yield* new HttpClientError.HttpClientError({
                  reason: new HttpClientError.DecodeError({
                    request: response.request,
                    response,
                    description: "Incomplete Antigravity range",
                  }),
                });
              return bytes;
            }).pipe(
              Effect.retry({
                times: DOWNLOAD_STALLED_RETRIES,
                schedule: Schedule.exponential("1 second"),
                while: isInterruptedTransfer,
              }),
              Effect.mapError(
                wrapFailure("download", "Could not complete the Antigravity download range."),
              ),
            );
          },
          { concurrency: 4 },
        ),
      );
    const downloadAttempt = Effect.gen(function* () {
      const resumeFrom = (yield* fs.exists(archivePath))
        ? Number((yield* fs.stat(archivePath)).size)
        : 0;
      const split = onStandaloneProgress !== undefined && resumeFrom === 0;
      const response = yield* get(
        split ? `bytes=0-${RANGE_BYTES - 1}` : resumeFrom > 0 ? `bytes=${resumeFrom}-` : undefined,
      );
      const range =
        response.status === 206
          ? /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers["content-range"] ?? "")
          : null;
      const total = Number(range?.[3]);
      if (
        response.status === 206 &&
        (!range ||
          Number(range[1]) !== resumeFrom ||
          total <= resumeFrom ||
          total > MAX_DOWNLOAD_BYTES ||
          Number(range[2]) !== (split ? Math.min(RANGE_BYTES, total) - 1 : total - 1))
      ) {
        return yield* installationError(
          "download",
          "Google returned a mismatched Antigravity download range.",
        );
      }
      // A server that ignores Range answers 200 with the whole file, so start over.
      const resumed = resumeFrom > 0 && range !== null;
      downloadedBytes = resumed ? resumeFrom : 0;
      const contentLengthHeader = response.headers["content-length"];
      const parsedTotalBytes =
        contentLengthHeader !== undefined && /^\d+$/u.test(contentLengthHeader.trim())
          ? downloadedBytes + Number.parseInt(contentLengthHeader.trim(), 10)
          : null;
      const totalBytes = range
        ? total
        : parsedTotalBytes !== null &&
            parsedTotalBytes > 0 &&
            parsedTotalBytes <= MAX_DOWNLOAD_BYTES
          ? parsedTotalBytes
          : null;
      if (!onStandaloneProgress && totalBytes !== null) {
        yield* SubscriptionRef.update(state, (current) => ({ ...current, totalBytes }));
      }
      const stream: Stream.Stream<
        Uint8Array,
        HttpClientError.HttpClientError | Cause.TimeoutError | AntigravityInstallationError
      > = split && range ? rangedBody(response, total) : body(response);
      yield* stream.pipe(
        Stream.tap((chunk) =>
          Effect.gen(function* () {
            downloadedBytes += chunk.byteLength;
            if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
              return yield* installationError(
                "download",
                "The Antigravity download exceeded its allowed size.",
              );
            }
            const now = yield* Clock.currentTimeMillis;
            if (onStandaloneProgress) {
              if (now - lastProgressAt >= 5000) {
                lastProgressAt = now;
                yield* onStandaloneProgress(
                  `Downloaded ${Math.floor(downloadedBytes / 1048576)} MiB of Antigravity`,
                );
              }
            } else if (now - lastProgressAt >= 250) {
              lastProgressAt = now;
              yield* SubscriptionRef.update(state, (current) => ({
                ...current,
                downloadedBytes,
              }));
            }
          }),
        ),
        Stream.run(fs.sink(archivePath, { flag: resumed ? "a" : "w", mode: 0o600 })),
      );
      if (!onStandaloneProgress) {
        yield* SubscriptionRef.update(state, (current) => ({
          ...current,
          downloadedBytes,
          totalBytes: totalBytes ?? downloadedBytes,
        }));
      } else if (totalBytes !== null && downloadedBytes < totalBytes) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.DecodeError({
            request: response.request,
            response,
            description: "Incomplete Antigravity download",
          }),
        });
      }
    });
    // A dropped connection resumes right away while bytes keep arriving; attempts
    // that make no progress back off and give up after DOWNLOAD_STALLED_RETRIES.
    const downloadWithRetry = (stalledAttempts: number): typeof downloadAttempt =>
      Effect.suspend(() => {
        const before = downloadedBytes;
        return downloadAttempt.pipe(
          Effect.catchIf(isInterruptedTransfer, (error) => {
            const stalled = downloadedBytes > before ? 0 : stalledAttempts + 1;
            return stalled > DOWNLOAD_STALLED_RETRIES
              ? Effect.fail(error)
              : Effect.sleep(Duration.seconds(2 ** stalled - 1)).pipe(
                  Effect.andThen(downloadWithRetry(stalled)),
                );
          }),
        );
      });
    yield* downloadWithRetry(0).pipe(
      Effect.timeout(DOWNLOAD_TIMEOUT),
      Effect.mapError((cause) =>
        HttpClientError.isHttpClientError(cause) || Cause.isTimeoutError(cause)
          ? installationError(
              "download",
              "Could not download Antigravity from Google. Check the network connection and any proxy settings, then try again.",
              cause,
            )
          : cause,
      ),
    );
    const hash = NodeCrypto.createHash("sha512");
    yield* fs
      .stream(archivePath)
      .pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))));
    if (hash.digest("hex") !== asset.sha512) {
      return yield* installationError(
        "download",
        "The Antigravity download failed its size or checksum check. Nothing was installed.",
      );
    }
  });

  const install = Effect.fn("AntigravityInstallation.install")(
    function* (asset: AntigravityCliReleaseAsset) {
      yield* ensureEligible(asset.version);
      // Release IDs are 64 hex characters, so a release is named by its SHA-512's prefix.
      const releaseId = asset.sha512.slice(0, 64);
      yield* resolveNodeExecutable("Antigravity", environment).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.mapError((cause) =>
          installationError("verify", nodeRuntimeUnavailableMessage("Antigravity"), cause),
        ),
      );
      const report = (phase: ProviderInstallState["phase"], message: string | null) =>
        SubscriptionRef.update(state, (current) => ({ ...current, phase, message }));
      yield* ensureRealManagedRoot("install");
      yield* fs.makeDirectory(versionsDirectory, { recursive: true });
      yield* ensureRealManagedRoot("install");
      yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));
      const destination = path.join(versionsDirectory, releaseId);
      const writeAndActivate = Effect.fn("AntigravityInstallation.writeAndActivate")(function* (
        pointerDirectory: string,
        ensureLockHeld: LockGuard,
      ) {
        yield* ensureRealManagedRoot("activate");
        yield* ensureEligible(asset.version);
        const inspected = yield* inspectRelease(releaseId);
        if (inspected._tag !== "valid" || inspected.executable.version !== asset.version) {
          return yield* installationError(
            "activate",
            "Could not activate Antigravity. The previous runtime is unchanged. Check for locked files and try again.",
          );
        }
        yield* lockReleaseDirectory(
          destination,
          inspected.executable.executablePath,
          ensureLockHeld,
          true,
        );
        const pointerPath = path.join(pointerDirectory, "contents.tmp");
        yield* ensureLockHeld;
        yield* fs.writeFileString(pointerPath, yield* encodeActiveRelease({ releaseId }), {
          flag: "wx",
          mode: 0o600,
        });
        yield* ensureLockHeld;
        yield* fs.rename(pointerPath, activePath);
        yield* options.deleteUnusedReleases
          ? pruneInactiveReleases
          : supersededReleases.pipe(
              Effect.flatMap(Effect.forEach(removeSuperseded(ensureLockHeld), { discard: true })),
              Effect.ignore,
            );
        yield* SubscriptionRef.update(
          state,
          (current) =>
            ({
              ...current,
              phase: "succeeded",
              source: "managed",
              installedVersion: asset.version,
              executablePath: path.join(destination, asset.executable.name),
              message: null,
            }) satisfies ProviderInstallState,
        );
      });
      const activate = Effect.fn("AntigravityInstallation.activate")(
        function* () {
          const pointerDirectory = yield* fs.makeTempDirectoryScoped({
            directory: managedDirectory,
            prefix: "active.json.",
          });
          yield* gate.withPermit(
            withManagedLock("activate", (ensureLockHeld) =>
              writeAndActivate(pointerDirectory, ensureLockHeld).pipe(Effect.uninterruptible),
            ),
          );
        },
        Effect.scoped,
        Effect.mapError(
          wrapFailure(
            "activate",
            "Could not activate Antigravity. The previous runtime is unchanged. Check for locked files and try again.",
          ),
        ),
      );

      if ((yield* fs.exists(destination)) || (yield* isSymlink(destination))) {
        const existing = yield* inspectRelease(releaseId);
        if (existing._tag === "valid") {
          if (existing.executable.version !== asset.version) {
            return yield* installationError(
              "verify",
              "The existing managed release has the wrong version. Remove it before reinstalling.",
            );
          }
          yield* report("verifying", "Checking the installed runtime.");
          yield* validate(existing.executable, asset.version).pipe(
            Effect.scoped,
            withValidationTimeout,
          );
          yield* activate();
          return;
        }
      }

      const available = yield* Effect.tryPromise({
        try: () => NodeFSP.statfs(versionsDirectory, { bigint: true }),
        catch: (cause) => installationError("download", "Could not check free disk space.", cause),
      }).pipe(Effect.option);
      const required = MAX_DOWNLOAD_BYTES + MAX_EXECUTABLE_BYTES + FREE_SPACE_MARGIN;
      if (
        Option.isSome(available) &&
        available.value.bavail * fileSystemBlockSize(available.value) < BigInt(required)
      ) {
        return yield* installationError(
          "download",
          `Antigravity needs at least ${Math.ceil(required / 1024 / 1024)} MiB of free space to install.`,
        );
      }
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: versionsDirectory,
        prefix: ".install-",
      });
      yield* Effect.addFinalizer(() =>
        unlockDirectoryTree(staging, Effect.void).pipe(Effect.ignore),
      );
      const archivePath = path.join(staging, "download");
      const pairDirectory = path.join(staging, "runtime");
      yield* fs.makeDirectory(pairDirectory);
      yield* downloadVerified(asset, archivePath);

      yield* report("extracting", "Extracting the verified runtime.");
      const executablePath = path.join(pairDirectory, asset.executable.name);
      if (asset.format === "executable") {
        yield* fs.copyFile(archivePath, executablePath);
      } else {
        const tar = cliArchiveTarCommand(platform, environment);
        const list = yield* spawner.string(ChildProcess.make(tar, ["-tzf", archivePath]));
        const types = yield* spawner.string(ChildProcess.make(tar, ["-tvzf", archivePath]));
        if (
          list.trim() !== asset.executable.name ||
          types.trim().split(/\r?\n/u).length !== 1 ||
          !types.startsWith("-")
        ) {
          return yield* installationError(
            "extract",
            "The Antigravity archive must contain one regular executable.",
          );
        }
        yield* Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(tar, ["-xOzf", archivePath, asset.executable.name], {
              stdout: "pipe",
              stderr: "pipe",
            }),
          );
          let extractedBytes = 0;
          yield* child.stdout.pipe(
            Stream.tap((chunk) =>
              Effect.gen(function* () {
                extractedBytes += chunk.byteLength;
                if (extractedBytes > MAX_EXECUTABLE_BYTES)
                  return yield* installationError(
                    "extract",
                    "The Antigravity executable exceeded its size limit.",
                  );
              }),
            ),
            Stream.run(fs.sink(executablePath, { flag: "wx", mode: 0o700 })),
          );
          if ((yield* child.exitCode) !== 0 || extractedBytes === 0)
            return yield* installationError(
              "extract",
              "Could not extract the Antigravity executable.",
            );
        }).pipe(Effect.scoped);
      }
      yield* fs.remove(archivePath);
      if (platform !== "win32") yield* fs.chmod(executablePath, 0o755);
      yield* report("verifying", "Checking the downloaded runtime.");
      yield* validate(
        {
          executablePath,
          source: "managed",
          version: asset.version,
          managedVersionDirectory: pairDirectory,
        },
        asset.version,
      ).pipe(Effect.scoped, withValidationTimeout);
      const record: InstalledRelease = {
        releaseId,
        version: asset.version,
        executable: {
          name: asset.executable.name,
          bytes: Number((yield* fs.stat(executablePath)).size),
        },
      };
      yield* fs.writeFileString(
        path.join(pairDirectory, RELEASE_RECORD),
        yield* encodeInstalledRelease(record),
        { flag: "wx", mode: 0o600 },
      );
      // Lock files read-only before publishing; the directory itself is locked after cross-parent rename
      // because macOS requires write permission on a moved directory to update its `..` entry.
      if (platform !== "win32") {
        yield* fs.chmod(executablePath, 0o555);
        yield* fs.chmod(path.join(pairDirectory, RELEASE_RECORD), 0o400);
      }
      const published = yield* Effect.scoped(
        Effect.gen(function* () {
          const pointerDirectory = yield* fs.makeTempDirectoryScoped({
            directory: managedDirectory,
            prefix: "active.json.",
          });
          return yield* gate.withPermit(
            withManagedLock("activate", (ensureLockHeld) =>
              Effect.gen(function* () {
                yield* ensureRealManagedRoot("activate");
                const rename = (from: string, to: string) =>
                  ensureLockHeld.pipe(
                    Effect.andThen(fs.rename(from, to)),
                    retryWhileWindowsHoldsHandles,
                  );
                const destinationExisted =
                  (yield* fs.exists(destination)) || (yield* isSymlink(destination));
                if (!destinationExisted) {
                  const renameError = yield* rename(pairDirectory, destination).pipe(
                    Effect.as(null),
                    Effect.catch((cause) => Effect.succeed(cause)),
                  );
                  if (renameError === null) {
                    const activateError = yield* writeAndActivate(
                      pointerDirectory,
                      ensureLockHeld,
                    ).pipe(
                      Effect.as(null),
                      Effect.catch((cause) => Effect.succeed(cause)),
                    );
                    if (activateError !== null) {
                      yield* removeReleaseDirectory(destination, ensureLockHeld).pipe(
                        Effect.ignore,
                      );
                      return yield* activateError;
                    }
                    return { _tag: "published" as const };
                  }
                  if (isInstallationError(renameError)) return yield* renameError;
                  if (!(yield* fs.exists(destination)) && !(yield* isSymlink(destination))) {
                    return yield* installationError(
                      "activate",
                      "Could not publish the Antigravity runtime. The previous release is unchanged. Try again.",
                      renameError,
                    );
                  }
                }
                const inspected = yield* inspectRelease(releaseId);
                if (inspected._tag === "valid") {
                  if (inspected.executable.version !== asset.version) {
                    return yield* installationError(
                      "activate",
                      "Another installation published a different Antigravity release.",
                    );
                  }
                  return { _tag: "existing" as const, executable: inspected.executable };
                }
                // acquire() cannot lease a broken release, but an already-running session may hold one.
                if (leases.has(destination)) {
                  return yield* installationError(
                    "activate",
                    "Stop Antigravity sessions and sign-in flows before reinstalling its managed runtime.",
                  );
                }
                // Move the damaged release aside into staging so failure can restore it.
                const displaced = path.join(staging, "displaced");
                yield* unlockDirectoryTree(destination, ensureLockHeld);
                yield* rename(destination, displaced).pipe(
                  Effect.mapError(
                    wrapFailure(
                      "activate",
                      "Could not replace the damaged Antigravity runtime. Check for open processes and try again.",
                    ),
                  ),
                );
                const publishError = yield* rename(pairDirectory, destination).pipe(
                  Effect.as(null),
                  Effect.catch((cause) => Effect.succeed(cause)),
                );
                if (publishError !== null) {
                  if (isInstallationError(publishError)) return yield* publishError;
                  const restored = yield* rename(displaced, destination).pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  );
                  return yield* installationError(
                    "activate",
                    restored
                      ? "Could not replace the damaged Antigravity runtime. The previous files were restored. Try again."
                      : "Could not replace the damaged Antigravity runtime, and the damaged files could not be restored. Reinstall Antigravity.",
                    publishError,
                  );
                }
                const activateError = yield* writeAndActivate(
                  pointerDirectory,
                  ensureLockHeld,
                ).pipe(
                  Effect.as(null),
                  Effect.catch((cause) => Effect.succeed(cause)),
                );
                if (activateError !== null) {
                  yield* ensureLockHeld;
                  const rolledBack = yield* Effect.gen(function* () {
                    yield* removeReleaseDirectory(destination, ensureLockHeld);
                    yield* rename(displaced, destination);
                  }).pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  );
                  return yield* installationError(
                    "activate",
                    rolledBack
                      ? "Could not activate the repaired Antigravity runtime. The previous files were restored. Try again."
                      : "Could not activate the repaired Antigravity runtime, and the damaged files could not be restored. Reinstall Antigravity.",
                    activateError,
                  );
                }
                return { _tag: "published" as const };
              }).pipe(
                Effect.mapError((error) =>
                  isInstallationError(error)
                    ? error
                    : installationError(
                        "activate",
                        "Could not publish the Antigravity runtime. The previous release is unchanged. Try again.",
                        error,
                      ),
                ),
                Effect.uninterruptible,
              ),
            ),
          );
        }),
      );
      if (published._tag === "existing") {
        yield* validate(published.executable, asset.version).pipe(
          Effect.scoped,
          withValidationTimeout,
        );
        yield* activate();
      }
    },
    Effect.scoped,
    Effect.mapError(
      wrapFailure(
        "install",
        "Could not install Antigravity. Check free disk space and directory access, then try again.",
      ),
    ),
  );

  let lastUpdateCheck: number | undefined;
  const currentEligibleReleaseVersion = Effect.gen(function* () {
    const asset = releaseAsset;
    return asset !== null && !(yield* isWithdrawn(asset.version)) ? asset.version : null;
  });

  const refreshRelease = Effect.fn("AntigravityInstallation.refreshRelease")(function* (
    explicit = false,
  ) {
    return yield* refreshLock.withPermit(
      Effect.gen(function* () {
        // Align managed state before deriving the offered version from installedVersion.
        yield* resolveManaged().pipe(Effect.option);
        if (!supported) {
          yield* SubscriptionRef.set(manifestVersion, null);
          return { eligibleVersion: null, channelVersion: null };
        }
        if (options.releaseAsset !== undefined) {
          const eligibleVersion = yield* currentEligibleReleaseVersion;
          yield* SubscriptionRef.set(manifestVersion, eligibleVersion);
          return { eligibleVersion, channelVersion: releaseAsset?.version ?? null };
        }
        if (!explicit && !(yield* options.updateChecksEnabled ?? Effect.succeed(true))) {
          const current = yield* SubscriptionRef.get(manifestVersion);
          return { eligibleVersion: current, channelVersion: current };
        }
        const now = yield* Clock.currentTimeMillis;
        if (
          !explicit &&
          lastUpdateCheck !== undefined &&
          now - lastUpdateCheck < UPDATE_CHECK_INTERVAL
        ) {
          const current = yield* SubscriptionRef.get(manifestVersion);
          return { eligibleVersion: current, channelVersion: current };
        }
        lastUpdateCheck = now;
        const musl =
          platform === "linux" &&
          (yield* fs.exists(
            arch === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1",
          ));
        const target = antigravityCliTarget(platform, arch, musl);
        const latest = yield* http.get(`${ANTIGRAVITY_CLI_MANIFEST_BASE}/${target}.json`).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.json),
          Effect.map((json) => parseAntigravityCliRelease(json, platform, arch, musl)),
          Effect.timeout("10 seconds"),
          Effect.orElseSucceed(() => null),
        );
        if (latest === null) {
          const eligibleVersion = yield* currentEligibleReleaseVersion;
          yield* SubscriptionRef.set(manifestVersion, eligibleVersion);
          return { eligibleVersion, channelVersion: null };
        }
        if (yield* isWithdrawn(latest.version)) {
          releaseAsset = null;
          yield* SubscriptionRef.set(manifestVersion, null);
          yield* SubscriptionRef.updateEffect(state, (value) =>
            isRunning(value)
              ? Effect.succeed(value)
              : Effect.gen(function* () {
                  const keepInstalled =
                    value.installedVersion !== null &&
                    !(yield* isWithdrawn(value.installedVersion));
                  return {
                    ...value,
                    version: keepInstalled ? value.installedVersion : null,
                  };
                }),
          );
          return { eligibleVersion: null, channelVersion: latest.version };
        }
        releaseAsset = latest;
        yield* SubscriptionRef.set(manifestVersion, latest.version);
        yield* SubscriptionRef.updateEffect(state, (value) =>
          isRunning(value)
            ? Effect.succeed(value)
            : Effect.gen(function* () {
                const keepInstalled =
                  value.installedVersion !== null &&
                  compareSemverVersions(value.installedVersion, latest.version) > 0 &&
                  !(yield* isWithdrawn(value.installedVersion));
                return {
                  ...value,
                  version: keepInstalled ? value.installedVersion : latest.version,
                  totalBytes: null,
                };
              }),
        );
        return { eligibleVersion: latest.version, channelVersion: latest.version };
      }),
    );
  });

  const start = Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(state);
    if (isRunning(current)) return current;
    yield* refreshRelease(true);
    return yield* gate.withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (isRunning(current)) return current;
        if (!supported) {
          return yield* installationError(
            "start",
            `Google does not publish an Antigravity runtime for ${platform}-${arch}. Use a supported remote environment or a custom executable.`,
          );
        }
        const asset =
          releaseAsset !== null && !(yield* isWithdrawn(releaseAsset.version))
            ? releaseAsset
            : null;
        const installed = yield* resolveManaged().pipe(Effect.option);
        const latest = yield* SubscriptionRef.get(state);
        const reuse =
          Option.isSome(installed) &&
          installed.value !== null &&
          (asset === null || compareSemverVersions(installed.value.version!, asset.version) > 0)
            ? installed.value
            : undefined;
        if (asset === null && reuse === undefined)
          return yield* installationError(
            "start",
            "Could not find a native Antigravity CLI release. Check the network connection and try again.",
          );
        const operationId = yield* random.uuidV4();
        const next: ProviderInstallState = {
          driver: DRIVER,
          operationId,
          phase: reuse === undefined ? "downloading" : "verifying",
          downloadedBytes: 0,
          totalBytes: null,
          version: reuse?.version ?? asset?.version ?? null,
          source: latest.source ?? null,
          installedVersion: latest.installedVersion,
          executablePath: latest.executablePath ?? null,
          canRemove: latest.canRemove,
          message:
            reuse === undefined
              ? "Downloading Google's official Antigravity runtime."
              : "Checking the installed runtime.",
        };
        yield* SubscriptionRef.set(state, next);
        const work = (
          reuse === undefined
            ? install(asset!)
            : validate(reuse, reuse.version!).pipe(
                Effect.scoped,
                withValidationTimeout,
                Effect.andThen(ensureEligible(reuse.version!)),
                Effect.andThen(
                  SubscriptionRef.update(state, (value) => ({
                    ...value,
                    phase: "succeeded" as const,
                    source: "managed" as const,
                    installedVersion: reuse.version,
                    executablePath: reuse.executablePath,
                    message: null,
                  })),
                ),
              )
        ).pipe(
          Effect.mapError(
            wrapFailure("verify", "Could not verify the installed Antigravity runtime."),
          ),
          Effect.onError((cause) =>
            SubscriptionRef.updateEffect(state, (value) =>
              Effect.gen(function* () {
                if (value.operationId !== operationId || value.phase === "succeeded") return value;
                const error = Cause.findErrorOption(cause);
                const cancelled = Cause.hasInterruptsOnly(cause);
                // A release withdrawn mid-install cannot be retried; offer what is still eligible.
                const offerWithdrawn =
                  value.version !== null && (yield* isWithdrawn(value.version));
                const keepInstalled =
                  value.installedVersion !== null && !(yield* isWithdrawn(value.installedVersion));
                return {
                  ...value,
                  ...(offerWithdrawn
                    ? {
                        version:
                          (yield* currentEligibleReleaseVersion) ??
                          (keepInstalled ? value.installedVersion : null),
                      }
                    : {}),
                  phase: cancelled ? "cancelled" : "failed",
                  canRemove: yield* holdsManagedRuntime.pipe(
                    Effect.orElseSucceed(() => value.canRemove),
                  ),
                  message: cancelled
                    ? "Installation cancelled. The previous runtime is unchanged."
                    : Option.isSome(error)
                      ? error.value.detail
                      : "Could not finish the Antigravity installation. Check disk space and directory access.",
                } satisfies ProviderInstallState;
              }),
            ),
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
    );
  }).pipe(Effect.mapError(wrapFailure("start", "Could not start the Antigravity installation.")));

  const cancel = Effect.fn("AntigravityInstallation.cancel")(function* (operationId: string) {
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

  const remove = Effect.fn("AntigravityInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        Effect.gen(function* () {
          if (isRunning(yield* SubscriptionRef.get(state)) || leases.size > 0) {
            return yield* installationError(
              "remove",
              "Stop Antigravity sessions and sign-in flows before removing its managed runtime.",
            );
          }
          if (pendingRootRemoval) {
            yield* pendingRootRemoval;
            pendingRootRemoval = undefined;
          }
          if ((yield* fs.exists(managedDirectory)) || (yield* isSymlink(managedDirectory))) {
            const homeDirectory = yield* HostProcess.HomeDirectory;
            yield* withManagedLock("remove", (ensureLockHeld) =>
              Effect.gen(function* () {
                const managedIsSymlink = yield* isSymlink(managedDirectory);
                if (!managedIsSymlink) {
                  const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
                  if (Option.isSome(realManaged)) {
                    for (const binaryPath of protectedBinaryPaths) {
                      const trimmed = binaryPath.trim();
                      if (!trimmed) continue;
                      const expanded = expandHomePath(trimmed, homeDirectory);
                      // Check protected managed paths without spawning external CLIs under the lock.
                      const selected = yield* resolveOverrideUnlocked(expanded, environment).pipe(
                        Effect.option,
                      );
                      if (Option.isSome(selected) && selected.value.managedVersionDirectory) {
                        return yield* installationError(
                          "remove",
                          "A provider instance has a custom path inside this managed runtime. Clear that path before removing it.",
                        );
                      }
                      const resolved = yield* fs.realPath(expanded).pipe(Effect.option);
                      const candidate = Option.getOrElse(resolved, () => path.resolve(expanded));
                      if (candidate.startsWith(`${realManaged.value}${path.sep}`)) {
                        return yield* installationError(
                          "remove",
                          "A provider instance has a custom path inside this managed runtime. Clear that path before removing it.",
                        );
                      }
                    }
                  }
                  if (!(yield* isSymlink(versionsDirectory))) {
                    yield* unlockDirectoryTree(versionsDirectory, ensureLockHeld);
                  }
                }
                yield* removeManagedTree(managedDirectory, ensureLockHeld);
              }),
            );
          }
          yield* SubscriptionRef.update(
            state,
            (current) =>
              ({
                ...current,
                operationId: null,
                phase: "idle",
                downloadedBytes: 0,
                totalBytes: null,
                source: null,
                installedVersion: null,
                executablePath: null,
                canRemove: false,
                message: null,
              }) satisfies ProviderInstallState,
          );
        }).pipe(Effect.uninterruptible),
      );
    },
    Effect.mapError(
      wrapFailure(
        "remove",
        "Could not remove the managed Antigravity runtime. Check for open processes and try again.",
      ),
    ),
  );

  yield* Effect.gen(function* () {
    const canRemove = yield* holdsManagedRuntime;
    yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
    if (!(yield* fs.exists(activePath))) return;
    yield* gate.withPermit(
      withManagedLock("activate", (ensureLockHeld) =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(activePath))) {
            const canRemove = yield* holdsManagedRuntime;
            yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
            return;
          }
          yield* ensureRealManagedRoot("activate");
          const active = yield* readRecord(activePath, ActiveRelease);
          const inspected = yield* inspectRelease(active.releaseId);
          if (inspected._tag === "repairable") {
            // A pre-CLI runtime cannot start, but its version lets the update flow offer a replacement.
            if ("legacyVersion" in inspected && inspected.legacyVersion !== undefined) {
              const installedVersion = inspected.legacyVersion;
              yield* SubscriptionRef.update(state, (current) => ({ ...current, installedVersion }));
            }
            return yield* inspected.error;
          }
          const installed = inspected.executable;
          if (installed.managedVersionDirectory !== null) {
            yield* lockReleaseDirectory(
              installed.managedVersionDirectory,
              installed.executablePath,
              ensureLockHeld,
              false,
            );
          }
          yield* SubscriptionRef.update(
            state,
            (current) =>
              ({
                ...current,
                source: "managed",
                installedVersion: installed.version,
                executablePath: installed.executablePath,
              }) satisfies ProviderInstallState,
          );
        }),
      ),
    );
  }).pipe(
    Effect.catch((cause) =>
      isLockContentionError(cause)
        ? Effect.void
        : SubscriptionRef.update(
            state,
            (current) =>
              ({
                ...current,
                phase: "failed",
                message: isInstallationError(cause)
                  ? cause.detail
                  : "The managed Antigravity runtime is incomplete. Remove it and reinstall.",
              }) satisfies ProviderInstallState,
          ),
    ),
  );

  // A startup install prunes when it activates; pruning now could delete the release it is verifying.
  if (!isRunning(yield* SubscriptionRef.get(state))) yield* pruneInactiveReleases;

  const fetchChannelVersion = refreshRelease(true).pipe(
    Effect.map((result) => result.channelVersion),
    Effect.orElseSucceed(() => null),
  );

  const recoverDownload: AntigravityInstallationService["recoverDownload"] = Effect.fn(
    "AntigravityInstallation.recoverDownload",
  )(
    function* ({ executablePath, version, fingerprint, onProgress, canInstall }) {
      if (platform !== "win32") return false;
      const latest = yield* fetchChannelVersion;
      const asset = releaseAsset;
      if (
        !asset ||
        asset.format !== "executable" ||
        latest !== asset.version ||
        compareSemverVersions(asset.version, version) <= 0 ||
        !(yield* isCompatiblePathVersion(asset.version))
      ) {
        return false;
      }
      const unchanged = Effect.gen(function* () {
        const realExecutablePath = yield* fs.realPath(executablePath);
        const info = yield* fs.stat(realExecutablePath);
        return localBinaryFingerprint({ realExecutablePath, info }) === fingerprint;
      });
      if (!(yield* unchanged) || !(yield* canInstall(asset.version))) return false;
      yield* onProgress("Retrying the interrupted Antigravity download");
      // Keep staging on the same volume as the standalone CLI. Google owns .new.
      const directory = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ directory: path.dirname(executablePath), prefix: ".t3-agy-" }),
        (staging) =>
          fs
            .remove(staging, { recursive: true, force: true })
            .pipe(retryWhileWindowsHoldsHandles, Effect.ignore),
      );
      const staged = path.join(directory, asset.executable.name);
      yield* downloadVerified(asset, staged, onProgress);
      yield* onProgress("Checking the downloaded Antigravity runtime");
      yield* validate(
        {
          executablePath: staged,
          source: "path",
          version: asset.version,
          managedVersionDirectory: null,
        },
        asset.version,
      ).pipe(Effect.scoped, withValidationTimeout);
      yield* ensureEligible(asset.version);
      if (!(yield* canInstall(asset.version)) || !(yield* unchanged)) return false;
      // An external updater does not share our lock. Inspect the file we actually moved,
      // then publish with a hard link that cannot overwrite a concurrent installation.
      return yield* Effect.gen(function* () {
        const backup = `${executablePath}.${yield* random.uuidV4()}.rollback`;
        // Reserve the backup name and check hard-link support before moving the CLI.
        yield* fs.link(staged, backup);
        const cleanup = fs.remove(backup).pipe(retryWhileWindowsHoldsHandles, Effect.ignore);
        yield* fs.rename(executablePath, backup).pipe(
          retryWhileWindowsHoldsHandles,
          Effect.onError(() => cleanup),
        );
        localProbeCache.clear();
        const publish = Effect.gen(function* () {
          const info = yield* fs.lstat(backup);
          const matches =
            info.type === "File" &&
            localBinaryFingerprint({ realExecutablePath: executablePath, info }) === fingerprint;
          yield* fs.link(matches ? staged : backup, executablePath);
          return matches;
        });
        const result = yield* publish.pipe(
          Effect.tapError(() =>
            fs.link(backup, executablePath).pipe(
              retryWhileWindowsHoldsHandles,
              Effect.mapError((cause) =>
                installationError(
                  "update",
                  `Could not restore agy.exe. The previous executable is saved at ${backup}.`,
                  cause,
                ),
              ),
              Effect.andThen(cleanup),
            ),
          ),
        );
        yield* cleanup;
        return result;
      }).pipe(Effect.uninterruptible);
    },
    Effect.scoped,
    Effect.mapError(wrapFailure("update", "Could not replace the standalone Antigravity CLI.")),
  );

  return AntigravityInstallation.of({
    managedDirectory,
    supported,
    resolve,
    acquire,
    compatibility,
    resolveCompatiblePath,
    start,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    latestVersion: SubscriptionRef.get(manifestVersion),
    latestVersionChanges: SubscriptionRef.changes(manifestVersion),
    checkForUpdate: refreshRelease().pipe(Effect.asVoid, Effect.ignore),
    fetchChannelVersion,
    recoverDownload,
    invalidateUpdateCheck: Effect.sync(() => {
      lastUpdateCheck = undefined;
      localProbeCache.clear();
    }),
    remove,
  });
});
