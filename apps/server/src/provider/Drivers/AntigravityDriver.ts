import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  AntigravitySettings,
  ProviderDriverKind,
  type ProviderInstallState,
  ProviderSetupError,
  RuntimeMode,
  type ServerProvider,
  settingsSecretLiteral,
} from "@t3tools/contracts";
import {
  createProviderVersionAdvisory,
  homebrewOwnershipFromCommandPath,
  isNixStoreCommandPath,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderMaintenanceManagedAction } from "@t3tools/provider-core/server/maintenance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  NodeRuntimeUnavailableError,
  nodeRuntimeUnavailableMessage,
  resolveNodeExecutable,
  resolveSelfInvocation,
} from "@t3tools/shared/nodeRuntime";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "../../textGeneration/AntigravityTextGeneration.ts";
import { makeAntigravityAuth, type AntigravityAuth } from "../AntigravityAuth.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import { isLauncherExecutable } from "../localBinaryProbe.ts";
import { brokenRuntimeError } from "../providerCompatibility.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";
import {
  antigravityAuthConfigIssue,
  antigravityAuthLabel,
  antigravityAuthUsesBrowser,
  antigravityOAuthTokenPath,
  buildAntigravityAcpSpawnInput,
  isAntigravitySignInRequiredError,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
  type AntigravityAuthConfig,
} from "../antigravityAuthSupport.ts";
import {
  importAntigravityCliTokenIfEligible,
  isAntigravityCliImportEligible,
  readAntigravityProfileAuthState,
  readAntigravityTokenFingerprint,
  removeAntigravityOAuthToken,
  setAntigravityCliImportSuppressed,
  setAntigravitySignedOutCredential,
  writeAntigravityTokenFile,
  writeBackRefreshedAntigravityToken,
  type AntigravityTokenFingerprint,
} from "../antigravityProfileCredentials.ts";
import {
  antigravityModelOptions,
  antigravityServesT3Code,
  antigravitySessionMode,
  legacyAntigravityFamily,
  makeAntigravityAcpRuntime,
  OPEN_MODEL_ACCESS_RELEASE,
  readAntigravityProfileMcpNames,
  type AntigravityAcpRuntimeInput,
} from "../acp/AntigravityAcpSupport.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "../acp/AntigravitySessionFiles.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeAntigravityAdapterV2,
  type AntigravityAdapterV2RuntimeInput,
} from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { ProviderDriverError } from "../Errors.ts";
import {
  AntigravityProbeIncompatibility,
  makeAntigravityProvider,
  type AntigravityProbeResult,
} from "../AntigravityProvider.ts";
import { makeAntigravityUsageProbe } from "../antigravityUsageLimits.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { DeferringFailedCheck } from "@t3tools/provider-core/server/managedProvider";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { readProviderStatusCache, resolveProviderStatusCachePath } from "../providerStatusCache.ts";
import { discoverAntigravitySkills, resolveAntigravityUserHome } from "./AntigravitySkills.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isNodeRuntimeUnavailableError = Schema.is(NodeRuntimeUnavailableError);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isAcpErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const RememberedRuntimeModes = Schema.fromJsonString(
  Schema.Struct({ authMethod: Schema.String, modes: Schema.Array(RuntimeMode) }),
);
const decodeRememberedRuntimeModes = Schema.decodeUnknownOption(RememberedRuntimeModes);
const encodeRememberedRuntimeModes = Schema.encodeSync(RememberedRuntimeModes);
const REFRESH_FAILED =
  "Could not refresh Antigravity models. The previous model list is unchanged.";
const PYTHON_SOCKS_REQUIRED = "python-socks is required to use a SOCKS proxy";
const STARTUP_PROBE_MAX_TRANSIENT_ATTEMPTS = 3;
const STARTUP_PROBE_INITIAL_BACKOFF_MS = 30_000;
const STARTUP_PROBE_MAX_BACKOFF_MS = 120_000;

const INSTALLING_PHASES: ReadonlySet<ProviderInstallState["phase"]> = new Set([
  "downloading",
  "extracting",
  "verifying",
]);

const manualAntigravityMaintenance = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER,
  packageName: null,
});

// The runner extends the host env, so the key must be present as undefined to be removed.
function antigravityPathUpdateEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: undefined };
  for (const key of [...Object.keys(env), ...Object.keys(process.env)]) {
    if (key.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE") next[key] = undefined;
  }
  return next;
}

function antigravityPathMaintenanceCapabilities(input: {
  readonly executablePath: string;
  readonly latestVersion: string | null;
  readonly lookupLatestVersion: Effect.Effect<string | null>;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): ProviderMaintenanceCapabilities {
  return {
    ...makeProviderMaintenanceCapabilities({
      provider: DRIVER,
      packageName: null,
      updateExecutable: input.executablePath,
      updateArgs: ["update"],
      updateLockKey: `${DRIVER}-path:${normalizeCommandPath(input.executablePath)}`,
      updateCommand: "agy update",
      platform: input.platform,
      env: antigravityPathUpdateEnv(input.env),
      latestVersion: input.latestVersion,
      lookupLatestVersion: input.lookupLatestVersion,
    }),
    latestVersionCacheKey: `${DRIVER}-cli-manifest`,
    requireVerifiedLatestVersion: true,
  };
}

function isAntigravityOfficialStandalonePath(input: {
  readonly realCommandPath: string;
  readonly platform: NodeJS.Platform;
  readonly userHome: string;
  readonly realUserHome: string;
  readonly localAppData: string | null;
  readonly realLocalAppData: string | null;
  readonly path: Pick<Path.Path, "join">;
}): boolean {
  if (input.platform === "win32") {
    const normalizedReal = normalizeCommandPath(input.realCommandPath);
    const roots = [
      input.localAppData,
      input.realLocalAppData,
      ...(input.localAppData === null
        ? [
            input.path.join(input.userHome, "AppData", "Local"),
            input.path.join(input.realUserHome, "AppData", "Local"),
          ]
        : []),
    ].filter((root): root is string => root !== null);
    return roots.some(
      (root) =>
        normalizedReal === normalizeCommandPath(input.path.join(root, "agy", "bin", "agy.exe")),
    );
  }
  return [
    input.path.join(input.userHome, ".local", "bin", "agy"),
    input.path.join(input.realUserHome, ".local", "bin", "agy"),
  ].some((candidate) => input.realCommandPath === candidate);
}

// Prove standalone ownership before offering `agy update`; leave package-managed, wrapped,
// read-only, or non-standard PATH installs manual-only.
const resolveAntigravityPathMaintenance = Effect.fn(
  "AntigravityDriver.resolveAntigravityPathMaintenance",
)(function* (input: {
  readonly executablePath: string;
  readonly latestVersion: string | null;
  readonly lookupLatestVersion: Effect.Effect<string | null>;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly userHome: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}): Effect.fn.Return<ProviderMaintenanceCapabilities> {
  const manual = (installPath?: string) =>
    makeManualOnlyProviderMaintenanceCapabilities({
      provider: DRIVER,
      packageName: null,
      ...(installPath ? { installPath } : {}),
    });
  const realCommandPath = yield* input.fileSystem
    .realPath(input.executablePath)
    .pipe(Effect.orElseSucceed(() => null));
  if (realCommandPath === null) {
    return manual(input.executablePath);
  }
  const commandPaths = [input.executablePath, realCommandPath];
  if (
    commandPaths.some(isNixStoreCommandPath) ||
    homebrewOwnershipFromCommandPath(realCommandPath) !== null
  ) {
    return manual(realCommandPath);
  }
  const launcher = yield* isLauncherExecutable({
    realExecutablePath: realCommandPath,
    platform: input.platform,
    fs: input.fileSystem,
    path: input.path,
  });
  if (launcher) {
    return manual(realCommandPath);
  }
  const realUserHome = yield* input.fileSystem
    .realPath(input.userHome)
    .pipe(Effect.orElseSucceed(() => input.userHome));
  const localAppData =
    input.platform === "win32"
      ? Object.entries(input.env)
          .findLast(([key]) => key.toUpperCase() === "LOCALAPPDATA")?.[1]
          ?.trim() || null
      : null;
  const realLocalAppData =
    localAppData === null
      ? null
      : yield* input.fileSystem
          .realPath(localAppData)
          .pipe(Effect.orElseSucceed(() => localAppData));
  if (
    !isAntigravityOfficialStandalonePath({
      realCommandPath,
      platform: input.platform,
      userHome: input.userHome,
      realUserHome,
      localAppData,
      realLocalAppData,
      path: input.path,
    })
  ) {
    return manual(realCommandPath);
  }
  const writable = yield* input.fileSystem.access(realCommandPath, { writable: true }).pipe(
    Effect.andThen(
      input.fileSystem.access(input.path.dirname(realCommandPath), { writable: true }),
    ),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!writable) {
    return manual(realCommandPath);
  }
  return antigravityPathMaintenanceCapabilities({
    executablePath: realCommandPath,
    latestVersion: input.latestVersion,
    lookupLatestVersion: input.lookupLatestVersion,
    env: input.env,
    platform: input.platform,
  });
});

interface AntigravityActiveObservation {
  readonly executable: AntigravityInstallation.AntigravityExecutable;
  readonly pathCompatible: boolean;
  readonly pathMaintenance: ProviderMaintenanceCapabilities | undefined;
}

/**
 * The managed runtime can only move to the release the installation offers, so any other
 * version is behind it, the same rule as the setup section's update button.
 */
function antigravityManagedMaintenanceCapabilities(
  state: ProviderInstallState | undefined,
  run: ProviderMaintenanceManagedAction["run"],
): ProviderMaintenanceCapabilities {
  if (state?.installedVersion == null) return manualAntigravityMaintenance;
  return {
    ...manualAntigravityMaintenance,
    latestVersion: state.version,
    compareVersions: (current, latest) => (current === latest ? 0 : -1),
    managedUpdate: { lockKey: `${DRIVER}-managed`, run },
  };
}

// Route advisories by whichever runtime T3 resolves: standalone PATH `agy` updates via
// `agy update`, other PATH installs stay manual-only, and managed installs use the installer.
function withVersionAdvisory(input: {
  readonly snapshot: ServerProvider;
  readonly state: ProviderInstallState | undefined;
  readonly manifestLatestVersion: string | null;
  readonly activeObservation: AntigravityActiveObservation | undefined;
  readonly runManagedUpdate: ProviderMaintenanceManagedAction["run"];
}): ServerProvider {
  const { snapshot, state, manifestLatestVersion, activeObservation } = input;
  if (state === undefined) return snapshot;
  if (activeObservation?.executable.source === "path") {
    const currentVersion = activeObservation.executable.version ?? snapshot.version;
    if (!currentVersion || manifestLatestVersion === null) return snapshot;
    return {
      ...snapshot,
      versionAdvisory: createProviderVersionAdvisory({
        driver: DRIVER,
        currentVersion,
        latestVersion: manifestLatestVersion,
        checkedAt: snapshot.checkedAt,
        maintenanceCapabilities: activeObservation.pathMaintenance ?? manualAntigravityMaintenance,
      }),
    };
  }
  if (state.installedVersion == null || state.version === null) return snapshot;
  return {
    ...snapshot,
    versionAdvisory: createProviderVersionAdvisory({
      driver: DRIVER,
      currentVersion: state.installedVersion,
      latestVersion: state.version,
      checkedAt: snapshot.checkedAt,
      maintenanceCapabilities: antigravityManagedMaintenanceCapabilities(
        state,
        input.runManagedUpdate,
      ),
    }),
  };
}

// Keep upstream diagnostics in cause; only recognized, fixed text reaches clients.
function refreshFailureDetail(cause: unknown) {
  return isAcpRequestError(cause) &&
    cause.operation === "receive-response" &&
    isAcpErrorDetails(cause.data) &&
    cause.data.details.includes(PYTHON_SOCKS_REQUIRED)
    ? `${REFRESH_FAILED} Antigravity reported: ${PYTHON_SOCKS_REQUIRED}`
    : REFRESH_FAILED;
}

export type AntigravityDriverEnv =
  | AntigravityInstallation.AntigravityInstallation
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const AntigravityDriver: ProviderDriver<
  AntigravitySettings,
  AntigravityDriverEnv,
  AntigravityUsage.AntigravityUsage
> = {
  driverKind: DRIVER,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  usage: AntigravityUsage.antigravityUsageReader,
  create: Effect.fn("AntigravityDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* ProviderHost.ProviderHost;
    const selfInvocation = yield* resolveSelfInvocation();
    const driverScope = yield* Effect.scope;
    const installation = yield* AntigravityInstallation.AntigravityInstallation;
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER);
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    const settings = { ...config, enabled } satisfies AntigravitySettings;
    const auth: AntigravityAuthConfig = {
      authMethod: settings.authMethod,
      // The instance registry has already read a referenced key from its secret provider.
      apiKey: settingsSecretLiteral(settings.apiKey),
      gcpProject: settings.gcpProject,
      gcpLocation: settings.gcpLocation,
    };
    const authConfigIssue = antigravityAuthConfigIssue(auth);
    const processEnvironment = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(environment),
    );
    const hostPlatform = yield* HostProcess.Platform;
    const userHome = resolveAntigravityUserHome(
      hostPlatform,
      processEnvironment,
      yield* HostProcess.HomeDirectory,
    );
    const directories = yield* resolveAntigravityInstanceDirectories(
      host.paths.stateDir,
      instanceId,
    ).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not resolve the Antigravity profile directory.",
            cause,
          }),
      ),
    );
    const profileDirectory = directories.profile;
    // Only a session reports whether agy offers Auto, so keep the last answer across restarts.
    const runtimeModesPath = path.join(profileDirectory, "t3-runtime-modes.json");
    const rememberedRuntimeModes = yield* fileSystem.readFileString(runtimeModesPath).pipe(
      Effect.map((contents) =>
        decodeRememberedRuntimeModes(contents).pipe(
          Option.filter((saved) => saved.authMethod === auth.authMethod),
          Option.map((saved) => saved.modes),
          Option.getOrUndefined,
        ),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    // The health check does not run a PATH agy, so start from the version and commands last saved.
    const cachedStatus = yield* resolveProviderStatusCachePath({
      cacheDir: host.paths.providerStatusCacheDir,
      instanceId,
    }).pipe(
      Effect.flatMap(readProviderStatusCache),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const rememberedMetadata =
      cachedStatus?.instanceId === instanceId &&
      cachedStatus.driver === DRIVER &&
      cachedStatus.auth.type === auth.authMethod
        ? { version: cachedStatus.version, slashCommands: cachedStatus.slashCommands }
        : undefined;
    const hasWarmCachedCatalog =
      cachedStatus?.instanceId === instanceId &&
      cachedStatus.driver === DRIVER &&
      cachedStatus.auth.type === auth.authMethod &&
      cachedStatus.auth.status === "authenticated" &&
      cachedStatus.models.length > 0;
    const isPersonalCliImportEligible = isAntigravityCliImportEligible({
      instanceId,
      authMethod: auth.authMethod,
    });
    const configuredCredentialFingerprint =
      authConfigIssue !== null
        ? undefined
        : auth.authMethod === "gemini-api-key"
          ? `gemini-api-key:${Hex.encode(
              yield* digest.digest(Digest.sha256, new TextEncoder().encode(auth.apiKey)),
            )}`
          : auth.authMethod === "agent-platform"
            ? `agent-platform:${Hex.encode(
                yield* digest.digest(
                  Digest.sha256,
                  new TextEncoder().encode(
                    `${auth.apiKey}\0${auth.gcpProject}\0${auth.gcpLocation}`,
                  ),
                ),
              )}`
            : undefined;
    const initialAuthState = yield* readAntigravityProfileAuthState(profileDirectory).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const startupCatalogProbe = yield* FiberHandle.make();
    let activeStartupProbeRunId = 0;
    let inFlightProbeFingerprint: string | undefined;
    let probedCredentialFingerprint: string | undefined;
    let transientProbeFailure:
      | {
          readonly fingerprint: string;
          readonly attempts: number;
          readonly nextRetryAtMillis: number;
        }
      | undefined;
    let signedOutCredentialFingerprint: string | undefined =
      configuredCredentialFingerprint !== undefined || auth.authMethod === "oauth-personal"
        ? initialAuthState.signedOutCredentialsByMethod?.[auth.authMethod]
        : undefined;
    let hasPersistedSignedOutCredential = signedOutCredentialFingerprint !== undefined;
    let pendingSignedOutPersonalFingerprint: string | undefined;
    let pendingImportedTokenHash: string | undefined;
    const clearStartupCatalogProbe = Effect.sync(() => {
      activeStartupProbeRunId += 1;
      inFlightProbeFingerprint = undefined;
    }).pipe(Effect.andThen(FiberHandle.clear(startupCatalogProbe)));
    const recordTransientProbeFailure = Effect.fn("AntigravityDriver.recordTransientProbeFailure")(
      function* (fingerprint: string, probeRunId: number) {
        if (probeRunId !== activeStartupProbeRunId) return;
        const attempts =
          transientProbeFailure?.fingerprint === fingerprint
            ? transientProbeFailure.attempts + 1
            : 1;
        if (attempts >= STARTUP_PROBE_MAX_TRANSIENT_ATTEMPTS) {
          probedCredentialFingerprint = fingerprint;
          transientProbeFailure = undefined;
          pendingImportedTokenHash = undefined;
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        const delayMs = Math.min(
          STARTUP_PROBE_INITIAL_BACKOFF_MS * 2 ** (attempts - 1),
          STARTUP_PROBE_MAX_BACKOFF_MS,
        );
        transientProbeFailure = {
          fingerprint,
          attempts,
          nextRetryAtMillis: now + delayMs,
        };
      },
    );
    const clearSignedOutCredential = Effect.gen(function* () {
      const hadInMemory = signedOutCredentialFingerprint !== undefined;
      signedOutCredentialFingerprint = undefined;
      pendingSignedOutPersonalFingerprint = undefined;
      if (!hadInMemory && !hasPersistedSignedOutCredential) return;
      if (configuredCredentialFingerprint === undefined && auth.authMethod !== "oauth-personal") {
        return;
      }
      yield* setAntigravitySignedOutCredential({
        profileDirectory,
        authMethod: auth.authMethod,
        fingerprint: undefined,
        platform: hostPlatform,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.tap(() =>
          Effect.sync(() => {
            hasPersistedSignedOutCredential = false;
          }),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Could not clear Antigravity sign-out state.", {
            instanceId,
            error,
          }),
        ),
      );
    });
    for (const directory of [
      directories.runtimeTemp,
      path.join(profileDirectory, "antigravity-acp", "tmp"),
    ]) {
      const removeRetired = yield* retireAntigravityRuntimeTempDirs(directory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      yield* Effect.forkScoped(removeRetired);
    }
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    // A custom executable path takes precedence over the managed runtime.
    const managedRuntimeState = installation.state.pipe(
      Effect.map((state) => (settings.binaryPath.trim() === "" ? state : undefined)),
    );
    const updateChecksEnabled = host.settings.get.pipe(
      Effect.map((current) => current.enableProviderUpdateChecks),
      Effect.orElseSucceed(() => true),
    );
    const updateManagedRuntime: ProviderMaintenanceManagedAction["run"] = Effect.fn(
      "AntigravityDriver.updateManagedRuntime",
    )(function* (onProgress) {
      const started = yield* installation.start;
      // Download progress repeats one state many times, so each phase reports once.
      const finished = yield* installation.changes.pipe(
        Stream.takeUntil(
          (state) =>
            state.operationId !== started.operationId || !INSTALLING_PHASES.has(state.phase),
        ),
        Stream.changesWith(
          (previous, next) => previous.phase === next.phase && previous.message === next.message,
        ),
        Stream.tap((state) =>
          state.message !== null && INSTALLING_PHASES.has(state.phase)
            ? onProgress(state.message)
            : Effect.void,
        ),
        Stream.runLast,
        Effect.map(Option.getOrElse(() => started)),
      );
      if (finished.phase !== "succeeded") {
        return yield* new AntigravityInstallation.AntigravityInstallationError({
          operation: "update",
          detail: finished.message ?? "Could not update the Antigravity runtime.",
        });
      }
    });
    let activeObservation: AntigravityActiveObservation | undefined;
    const resolveMaintenance = Effect.gen(function* () {
      const state = yield* managedRuntimeState;
      if (state === undefined) return manualAntigravityMaintenance;
      // Resolving can spawn PATH probes; a disabled instance must not launch `agy`.
      if (!settings.enabled) {
        return antigravityManagedMaintenanceCapabilities(state, updateManagedRuntime);
      }
      const resolved = yield* installation
        .resolve(settings.binaryPath, processEnvironment)
        .pipe(Effect.option);
      if (Option.isSome(resolved)) {
        if (resolved.value.source === "path") {
          return yield* resolveAntigravityPathMaintenance({
            executablePath: resolved.value.executablePath,
            // Defer to the live channel lookup so a withdrawn or unreachable manifest cannot
            // fall back to a stale cached version during one-click `agy update`.
            latestVersion: null,
            lookupLatestVersion: installation.fetchChannelVersion,
            env: processEnvironment,
            platform: hostPlatform,
            userHome,
            fileSystem,
            path,
          });
        }
        if (resolved.value.source === "managed") {
          return antigravityManagedMaintenanceCapabilities(state, updateManagedRuntime);
        }
        return manualAntigravityMaintenance;
      }
      return antigravityManagedMaintenanceCapabilities(state, updateManagedRuntime);
    });
    const classifyModels = (draft: ServerProviderDraft) =>
      Effect.all([
        currentCatalog,
        managedRuntimeState,
        installation.latestVersion,
        updateChecksEnabled,
      ]).pipe(
        Effect.map(([catalog, state, manifestLatestVersion, checksEnabled]) => {
          const listed = draft.models.map((model) => model.slug);
          const snapshot = stampIdentity(
            // The manifest default can be a runtime 1.3 ID; it marks the listed model it belongs to.
            ModelCatalog.applyModelCatalog(draft, catalog, {
              family: (slug) =>
                listed.includes(slug) ? slug : (legacyAntigravityFamily(listed, slug) ?? slug),
            }),
          );
          // A discarded failed check keeps the ready draft, so keep the observation that produced
          // it; an accepted missing-runtime result marks the draft not installed.
          const observation = draft.installed ? activeObservation : undefined;
          const canInstall =
            installation.supported &&
            settings.binaryPath.trim() === "" &&
            !(observation?.pathCompatible ?? false);
          return withVersionAdvisory({
            snapshot: {
              ...snapshot,
              setup: {
                ...snapshot.setup,
                canAuthenticate: snapshot.setup?.canAuthenticate ?? true,
                canInstall,
              },
            },
            state: checksEnabled ? state : undefined,
            manifestLatestVersion: checksEnabled ? manifestLatestVersion : null,
            activeObservation: observation,
            runManagedUpdate: updateManagedRuntime,
          });
        }),
      );

    const prepareSpawn = Effect.fn("AntigravityDriver.prepareSpawn")(function* (
      cwd: string,
      baseEnv: NodeJS.ProcessEnv,
      profileMcpLogFile?: string,
    ): Effect.fn.Return<
      {
        readonly executable: AntigravityInstallation.AntigravityExecutable;
        readonly spawn: AcpSessionRuntime.AcpSpawnInput;
        readonly profileMcpNames: ReadonlyArray<string>;
      },
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      // Thread variables affect the child environment, while health and startup select the same provider executable.
      const executable = yield* installation.acquire(settings.binaryPath, processEnvironment).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      const profile = yield* prepareAntigravityProfile({
        profileDirectory,
        baseEnv: processEnvironment,
        auth,
        userHome,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          isNodeRuntimeUnavailableError(cause.cause)
            ? new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
                cause,
              })
            : cause,
        ),
      );
      // Read after the profile is prepared: on Windows that copies the user's current mcp_config.json.
      const profileMcpNames = yield* readAntigravityProfileMcpNames(profileDirectory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      const logFile =
        profileMcpLogFile === undefined || profileMcpNames.length === 0
          ? undefined
          : yield* fileSystem
              .makeDirectory(path.dirname(profileMcpLogFile), { recursive: true })
              .pipe(
                Effect.as(profileMcpLogFile),
                Effect.orElseSucceed(() => undefined),
              );
      return {
        executable,
        profileMcpNames,
        spawn: buildAntigravityAcpSpawnInput({
          installation: executable,
          profile,
          cwd,
          baseEnv,
          auth,
          logFile,
        }),
      };
    });

    const runtimeIncompatibility = Effect.fn("AntigravityDriver.runtimeIncompatibility")(function* (
      executable: AntigravityInstallation.AntigravityExecutable,
      version: string | null | undefined,
    ) {
      if (!version) return;
      const advisory = yield* installation.compatibility(version);
      const action =
        executable.source === "managed"
          ? "Update it in Antigravity setup"
          : `Update the Antigravity executable at ${executable.executablePath}`;
      const refused = brokenRuntimeError({
        instanceId,
        name: "Antigravity",
        version,
        advisory,
        action,
      });
      if (refused) return refused;
      if (!antigravityServesT3Code(version)) {
        return new ProviderSetupError({
          instanceId,
          operation: "runtime",
          detail: `Antigravity ${version} only serves allowlisted editors, not T3 Code. ${action} to ${OPEN_MODEL_ACCESS_RELEASE.join(".")} or newer, then retry.`,
        });
      }
    });

    const externalExecutableIdentity = Effect.fn("AntigravityDriver.externalExecutableIdentity")(
      function* (executablePath: string) {
        const target = yield* fileSystem.realPath(executablePath);
        const info = yield* fileSystem.stat(target);
        return {
          executablePath,
          target,
          device: info.dev,
          inode: info.ino.valueOrUndefined,
          size: info.size,
          modifiedAt: info.mtime.valueOrUndefined?.getTime(),
        };
      },
      Effect.orElseSucceed(() => undefined),
    );
    let nextExternalAttempt = 0;
    let completedExternalAttempt = 0;
    type ExternalExecutableIdentity = NonNullable<
      Effect.Success<ReturnType<typeof externalExecutableIdentity>>
    >;
    let rejectedExternalRuntime:
      | { readonly identity: ExternalExecutableIdentity; readonly version: string }
      | undefined;

    const makeRuntime = Effect.fn("AntigravityDriver.makeRuntime")(function* (
      input: AntigravityAdapterV2RuntimeInput,
    ): Effect.fn.Return<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      // `buildAntigravityAcpSpawnInput` sets `extendEnv: false`, so thread variables only reach the
      // agent's shell through `baseEnv`.
      const { processEnvironment: threadEnvironment, profileMcpLogFile, ...runtimeInput } = input;
      const { executable, spawn, profileMcpNames } = yield* prepareSpawn(
        runtimeInput.cwd,
        threadEnvironment === undefined
          ? processEnvironment
          : { ...processEnvironment, ...threadEnvironment },
        profileMcpLogFile,
      );
      const runtime = yield* makeAntigravityAcpRuntime({
        ...runtimeInput,
        authMethod: auth.authMethod,
        childProcessSpawner: spawner,
        spawn,
        profileMcpNames,
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
      const startCompatible = Effect.fn("AntigravityDriver.startCompatible")(function* () {
        // A launcher can select a different runtime based on the thread's environment.
        const observeVersion = executable.version === null && threadEnvironment === undefined;
        const attempt = observeVersion ? ++nextExternalAttempt : 0;
        const identity = observeVersion
          ? yield* externalExecutableIdentity(executable.executablePath)
          : undefined;
        const version = (yield* runtime.initialize()).agentInfo?.version;
        const refused = yield* runtimeIncompatibility(executable, version);
        // An unversioned or late handshake cannot supersede a known version.
        if (version && identity && attempt > completedExternalAttempt) {
          completedExternalAttempt = attempt;
          rejectedExternalRuntime = refused ? { identity, version } : undefined;
        }
        if (refused) {
          return yield* new AcpErrors.AcpTransportError({ detail: refused.detail, cause: refused });
        }
        return yield* runtime.start();
      });
      return {
        ...runtime,
        setMode: (modeId: string) =>
          runtime.getModeState.pipe(
            Effect.flatMap((modeState) =>
              runtime.setMode(antigravitySessionMode(modeId, modeState)),
            ),
          ),
        start: () =>
          startCompatible().pipe(
            Effect.tapError((cause): Effect.Effect<void> =>
              runtimeInput.onAuthorizationUrl === undefined &&
              isAntigravitySignInRequiredError(cause)
                ? provider.onAuthRequired
                : Effect.void,
            ),
          ),
      };
    });

    const makeDisposableRuntime = Effect.fn("AntigravityDriver.makeDisposableRuntime")(function* (
      input: Pick<AntigravityAcpRuntimeInput, "onAuthorizationUrl">,
    ) {
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
                cause,
              }),
          ),
        );
      let sessionId: string | undefined;
      yield* Effect.addFinalizer(() =>
        removeAntigravitySessionFiles({
          profileDirectory,
          sessionId,
          cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      );
      const runtime = yield* makeRuntime({
        cwd,
        mcpServers: [],
        ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
      });
      return {
        ...runtime,
        start: () =>
          runtime.start().pipe(
            Effect.tap((started) =>
              Effect.sync(() => {
                sessionId = started.sessionId;
              }),
            ),
          ),
      };
    });

    // The agy CLI ignores T3's browser helper during ACP `authenticate`, so Google sign-in runs its
    // remote-friendly `--login`, which stores the sign-in where the ACP process reads it.
    const codeLogin = Effect.fn("AntigravityDriver.codeLogin")(function* (input: {
      readonly onAuthorizationUrl: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
    }) {
      if (auth.authMethod !== "oauth-personal") return undefined;
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-login-" })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
                cause,
              }),
          ),
        );
      const { spawn } = yield* prepareSpawn(cwd, processEnvironment);
      const failed = (detail: string, cause?: unknown) =>
        new ProviderSetupError({ instanceId, operation: "start", detail, cause });
      // Without a display it prints the link only, instead of opening a browser on this machine.
      const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...env } = spawn.env ?? {};
      const resolvedLogin = yield* resolveSpawnCommand(spawn.command, [...spawn.args, "--login"], {
        env,
      }).pipe(Effect.provideService(HostProcess.Platform, hostPlatform));
      const child = yield* spawner
        .spawn(
          ChildProcess.make(resolvedLogin.command, resolvedLogin.args, {
            cwd,
            env,
            extendEnv: false,
            shell: resolvedLogin.shell,
          }),
        )
        .pipe(Effect.mapError((cause) => failed("Could not start Antigravity sign-in.", cause)));
      const code = yield* Deferred.make<string>();
      yield* Stream.fromEffect(Deferred.await(code)).pipe(
        Stream.map((response) => `${response}\n`),
        Stream.encodeText,
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );
      const output = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => line.trim()),
        Stream.runForEach((line) =>
          line.startsWith("https://accounts.google.com/")
            ? input.onAuthorizationUrl(line)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
      return {
        submit: (response: string) => Deferred.succeed(code, response).pipe(Effect.asVoid),
        completed: Effect.gen(function* () {
          // Stdout closes when the process exits, or this fails first on an unusable link.
          yield* Fiber.join(output).pipe(
            Effect.mapError((cause) =>
              failed("Antigravity returned an invalid Google sign-in link.", cause),
            ),
          );
          const exitCode = yield* child.exitCode.pipe(
            Effect.mapError((cause) => failed("Antigravity sign-in stopped unexpectedly.", cause)),
          );
          if (Number(exitCode) !== 0) {
            return yield* failed(
              "Antigravity could not finish Google sign-in. Start sign-in again.",
            );
          }
        }),
      };
    });

    const publishCatalog = Effect.fn("AntigravityDriver.publishCatalog")(function* (
      started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
      runtime: Pick<
        AcpSessionRuntime.AcpSessionRuntime["Service"],
        "getEvents" | "drainEvents" | "setModel"
      >,
      options?: { readonly expectedAuthRevision?: number },
    ) {
      const catalogRevision = yield* provider.onSessionStarted(
        started,
        undefined,
        options?.expectedAuthRevision === undefined
          ? undefined
          : { expectedAuthRevision: options.expectedAuthRevision },
      );
      if (catalogRevision === undefined) return undefined;
      pendingImportedTokenHash = undefined;
      transientProbeFailure = undefined;
      yield* clearSignedOutCredential;
      yield* authFlow.onSignedInElsewhere;
      yield* Stream.runForEach(runtime.getEvents(), (event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        }
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions, {
            fromCatalogProbe: true,
            expectedAuthRevision: catalogRevision,
          });
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands, undefined, {
              expectedAuthRevision: catalogRevision,
            })
          : Effect.void;
      }).pipe(Effect.forkScoped);
      // Thinking levels differ per model and are reported only for the selected one.
      const configOptions = started.sessionSetupResult.configOptions ?? [];
      const current = configOptions.find((option) => option.id === "model")?.currentValue;
      const otherModels = antigravityModelOptions(configOptions).filter(
        (model) => model.value !== current,
      );
      if (typeof current === "string" && otherModels.length > 0) {
        for (const model of otherModels) {
          yield* runtime.setModel(model.value).pipe(Effect.ignore);
        }
        yield* runtime.setModel(current).pipe(Effect.ignore);
      }
      yield* runtime.drainEvents;
      return catalogRevision;
    }, Effect.scoped);

    const authFlow: AntigravityAuth = yield* makeAntigravityAuth({
      instanceId,
      makeRuntime: makeDisposableRuntime,
      // A new sign-in may be another account; drop any in-flight quota read first.
      onAuthenticated: (started, runtime) =>
        clearStartupCatalogProbe.pipe(
          Effect.andThen(
            Effect.sync(() => {
              probedCredentialFingerprint = undefined;
              transientProbeFailure = undefined;
              pendingImportedTokenHash = undefined;
            }),
          ),
          Effect.andThen(
            isPersonalCliImportEligible
              ? setAntigravityCliImportSuppressed({
                  profileDirectory,
                  suppressed: false,
                  platform: hostPlatform,
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.catch((error) =>
                    Effect.logWarning("Could not clear Antigravity CLI import suppression.", {
                      instanceId,
                      error,
                    }),
                  ),
                )
              : Effect.void,
          ),
          Effect.andThen(clearSignedOutCredential),
          Effect.andThen(Effect.suspend(() => provider.onSignedIn)),
          Effect.andThen(publishCatalog(started, runtime).pipe(Effect.asVoid)),
        ),
      beforeLogout: clearStartupCatalogProbe.pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const recordLogoutStateFailure = (cause: unknown) =>
              new ProviderSetupError({
                instanceId,
                operation: "logout",
                detail: "Could not record Antigravity sign-out state.",
                cause,
              });
            if (isPersonalCliImportEligible) {
              yield* setAntigravityCliImportSuppressed({
                profileDirectory,
                suppressed: true,
                platform: hostPlatform,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.mapError(recordLogoutStateFailure),
              );
            }
            if (auth.authMethod === "oauth-personal") {
              const currentToken = yield* readAntigravityTokenFingerprint(
                antigravityOAuthTokenPath(path, profileDirectory),
                hostPlatform,
              ).pipe(Effect.provideService(Digest.Digest, digest));
              if (currentToken !== undefined) {
                const fingerprint = `oauth-personal:${currentToken.hash}`;
                yield* setAntigravitySignedOutCredential({
                  profileDirectory,
                  authMethod: auth.authMethod,
                  fingerprint,
                  platform: hostPlatform,
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      hasPersistedSignedOutCredential = true;
                      pendingSignedOutPersonalFingerprint = fingerprint;
                    }),
                  ),
                  Effect.mapError(recordLogoutStateFailure),
                );
              }
            } else if (configuredCredentialFingerprint !== undefined) {
              yield* setAntigravitySignedOutCredential({
                profileDirectory,
                authMethod: auth.authMethod,
                fingerprint: configuredCredentialFingerprint,
                platform: hostPlatform,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.tap(() =>
                  Effect.sync(() => {
                    hasPersistedSignedOutCredential = true;
                  }),
                ),
                Effect.mapError(recordLogoutStateFailure),
              );
            }
            // Persisted sign-out state succeeded; mirror it in memory immediately so any
            // subsequent native logout failure cannot leave disk signed out and memory authenticated.
            probedCredentialFingerprint = undefined;
            transientProbeFailure = undefined;
            pendingImportedTokenHash = undefined;
            if (configuredCredentialFingerprint !== undefined) {
              signedOutCredentialFingerprint = configuredCredentialFingerprint;
            } else if (pendingSignedOutPersonalFingerprint !== undefined) {
              signedOutCredentialFingerprint = pendingSignedOutPersonalFingerprint;
            }
            yield* provider.onSignedOut;
          }),
        ),
      ),
      onSignedOut: clearStartupCatalogProbe.pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (auth.authMethod === "oauth-personal") {
              yield* removeAntigravityOAuthToken(profileDirectory).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.catch((cause) =>
                  Effect.gen(function* () {
                    probedCredentialFingerprint = undefined;
                    transientProbeFailure = undefined;
                    pendingImportedTokenHash = undefined;
                    const remaining = yield* readAntigravityTokenFingerprint(
                      antigravityOAuthTokenPath(path, profileDirectory),
                      hostPlatform,
                    ).pipe(Effect.provideService(Digest.Digest, digest));
                    if (remaining !== undefined) {
                      const remainingFingerprint = `oauth-personal:${remaining.hash}`;
                      signedOutCredentialFingerprint = remainingFingerprint;
                      yield* setAntigravitySignedOutCredential({
                        profileDirectory,
                        authMethod: auth.authMethod,
                        fingerprint: remainingFingerprint,
                        platform: hostPlatform,
                      }).pipe(
                        Effect.provideService(FileSystem.FileSystem, fileSystem),
                        Effect.provideService(Path.Path, path),
                        Effect.tap(() =>
                          Effect.sync(() => {
                            hasPersistedSignedOutCredential = true;
                          }),
                        ),
                        Effect.ignore,
                      );
                    }
                    pendingSignedOutPersonalFingerprint = undefined;
                    yield* provider.onSignedOut;
                    return yield* new ProviderSetupError({
                      instanceId,
                      operation: "logout",
                      detail: "Could not remove the Antigravity OAuth token.",
                      cause,
                    });
                  }),
                ),
              );
            }
            probedCredentialFingerprint = undefined;
            transientProbeFailure = undefined;
            pendingImportedTokenHash = undefined;
            if (configuredCredentialFingerprint !== undefined) {
              signedOutCredentialFingerprint = configuredCredentialFingerprint;
            } else if (auth.authMethod === "oauth-personal") {
              const remaining = yield* readAntigravityTokenFingerprint(
                antigravityOAuthTokenPath(path, profileDirectory),
                hostPlatform,
              ).pipe(Effect.provideService(Digest.Digest, digest));
              signedOutCredentialFingerprint =
                remaining === undefined
                  ? pendingSignedOutPersonalFingerprint
                  : `oauth-personal:${remaining.hash}`;
              pendingSignedOutPersonalFingerprint = undefined;
            }
            yield* provider.onSignedOut;
          }),
        ),
      ),
      usesBrowser: antigravityAuthUsesBrowser(auth.authMethod),
      codeLogin,
    });

    const runStartupCatalogProbe = Effect.fn("AntigravityDriver.runStartupCatalogProbe")(
      function* (input: {
        readonly expectedAuthRevision: number;
        readonly credentialFingerprint: string;
        readonly probeRunId: number;
        readonly originalToken: AntigravityTokenFingerprint | undefined;
      }) {
        const processScope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
        return yield* authFlow
          .withProcess(
            Scope.close(processScope, Exit.void),
            Effect.gen(function* () {
              const executable = yield* installation.acquire(
                settings.binaryPath,
                processEnvironment,
              );
              const cwd = yield* fileSystem.makeTempDirectoryScoped({
                prefix: "t3-antigravity-probe-cwd-",
              });
              const probeGeminiHome = yield* fileSystem.makeTempDirectoryScoped({
                prefix: "t3-antigravity-probe-home-",
              });
              const profile = yield* prepareAntigravityProfile({
                profileDirectory: probeGeminiHome,
                baseEnv: processEnvironment,
                auth,
                userHome,
                platform: hostPlatform,
                linkUserConfig: false,
                skipBrowserPreflight: true,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              );
              const probeTokenPath = antigravityOAuthTokenPath(path, probeGeminiHome);
              if (auth.authMethod === "oauth-personal" && input.originalToken !== undefined) {
                yield* writeAntigravityTokenFile({
                  filePath: probeTokenPath,
                  bytes: input.originalToken.bytes,
                  platform: hostPlatform,
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                );
              }
              const rawSpawn = buildAntigravityAcpSpawnInput({
                installation: executable,
                profile,
                cwd,
                baseEnv: processEnvironment,
                auth,
              });
              const {
                DISPLAY: _display,
                WAYLAND_DISPLAY: _wayland,
                ...probeEnv
              } = rawSpawn.env ?? {};
              const runtime = yield* makeAntigravityAcpRuntime({
                cwd,
                mcpServers: [],
                authMethod: auth.authMethod,
                childProcessSpawner: spawner,
                spawn: { ...rawSpawn, env: probeEnv },
                profileMcpNames: [],
              }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
              const initResult = yield* runtime.initialize();
              const refused = yield* runtimeIncompatibility(
                executable,
                initResult.agentInfo?.version,
              );
              if (refused) {
                return yield* new AcpErrors.AcpTransportError({
                  detail: refused.detail,
                  cause: refused,
                });
              }
              const started = yield* runtime.start();
              if ((yield* provider.getAuthRevision) !== input.expectedAuthRevision) {
                return undefined;
              }
              let finalFingerprint = input.credentialFingerprint;
              if (auth.authMethod === "oauth-personal" && input.originalToken !== undefined) {
                const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
                const wroteBack = yield* writeBackRefreshedAntigravityToken({
                  profileDirectory,
                  profileTokenPath,
                  probeTokenPath,
                  expectedOriginalHash: input.originalToken.hash,
                  platform: hostPlatform,
                  checkRevisionStillCurrent: provider.getAuthRevision.pipe(
                    Effect.map((revision) => revision === input.expectedAuthRevision),
                  ),
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.provideService(Digest.Digest, digest),
                  Effect.provideService(SecureRandom.SecureRandom, random),
                  Effect.catch((error) =>
                    Effect.logDebug("Could not persist refreshed Antigravity probe token.", {
                      instanceId,
                      error,
                    }).pipe(Effect.as(false)),
                  ),
                );
                if (wroteBack) {
                  const refreshed = yield* readAntigravityTokenFingerprint(
                    profileTokenPath,
                    hostPlatform,
                  ).pipe(Effect.provideService(Digest.Digest, digest));
                  if (refreshed !== undefined) {
                    finalFingerprint = `oauth-personal:${refreshed.hash}`;
                  }
                }
              }
              const publishedRevision = yield* publishCatalog(started, runtime, {
                expectedAuthRevision: input.expectedAuthRevision,
              });
              return publishedRevision !== undefined &&
                (yield* provider.getAuthRevision) === publishedRevision
                ? finalFingerprint
                : undefined;
            }),
          )
          .pipe(Effect.provideService(Scope.Scope, processScope));
      },
      (effect, input) =>
        effect.pipe(
          Effect.scoped,
          Effect.timeoutOption("60 seconds"),
          Effect.matchCauseEffect({
            onSuccess: (outcome) => {
              if (Option.isNone(outcome)) {
                return recordTransientProbeFailure(
                  input.credentialFingerprint,
                  input.probeRunId,
                ).pipe(
                  Effect.andThen(
                    Effect.logWarning("Antigravity startup catalog probe timed out.", {
                      instanceId,
                    }),
                  ),
                );
              }
              if (outcome.value !== undefined && input.probeRunId === activeStartupProbeRunId) {
                probedCredentialFingerprint = outcome.value;
                transientProbeFailure = undefined;
                pendingImportedTokenHash = undefined;
              }
              return Effect.void;
            },
            onFailure: (cause) => {
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.void;
              }
              const error = Cause.findErrorOption(cause);
              if (Option.isSome(error) && isAntigravitySignInRequiredError(error.value)) {
                return Effect.sync(() => {
                  if (input.probeRunId === activeStartupProbeRunId) {
                    probedCredentialFingerprint = input.credentialFingerprint;
                    transientProbeFailure = undefined;
                    pendingImportedTokenHash = undefined;
                  }
                }).pipe(
                  Effect.andThen(provider.onAuthRequiredForRevision(input.expectedAuthRevision)),
                );
              }
              return recordTransientProbeFailure(
                input.credentialFingerprint,
                input.probeRunId,
              ).pipe(
                Effect.andThen(
                  Effect.logDebug("Antigravity startup catalog probe did not complete.", {
                    instanceId,
                    errorTag:
                      Option.isSome(error) &&
                      typeof error.value === "object" &&
                      error.value !== null &&
                      "_tag" in error.value
                        ? String(error.value._tag)
                        : undefined,
                  }),
                ),
              );
            },
          }),
          Effect.ensuring(
            Effect.sync(() => {
              if (input.probeRunId === activeStartupProbeRunId) {
                inFlightProbeFingerprint = undefined;
              }
            }),
          ),
        ),
    );

    // Health checks must not open an ACP session; PATH agy only runs a cached --version / acp --help probe.
    const probe: Effect.Effect<
      AntigravityProbeResult,
      ProviderSetupError | AntigravityProbeIncompatibility
    > = Effect.gen(function* () {
      yield* modelCatalog.refreshInBackground;
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      // Rate-limited and gated on the update-checks setting inside the installation. Runs before
      // resolution, so a managed runtime this release refuses is still offered its update.
      const managedState = yield* managedRuntimeState;
      const checkedBeforeResolve = managedState?.installedVersion != null;
      if (checkedBeforeResolve) {
        yield* Effect.forkIn(installation.checkForUpdate, driverScope);
      }
      // A deferred periodic failure may be discarded with the ready draft kept, so it keeps the
      // observation that produced that draft. Accepted failures replace it.
      const deferringFailure = yield* DeferringFailedCheck;
      const executable = yield* installation.resolve(settings.binaryPath, processEnvironment).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (!deferringFailure) activeObservation = undefined;
          }),
        ),
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      const pathMaintenance =
        executable.source === "path"
          ? yield* resolveAntigravityPathMaintenance({
              executablePath: executable.executablePath,
              latestVersion: null,
              lookupLatestVersion: installation.fetchChannelVersion,
              env: processEnvironment,
              platform: hostPlatform,
              userHome,
              fileSystem,
              path,
            })
          : undefined;
      if (managedState !== undefined && executable.source === "path" && !checkedBeforeResolve) {
        yield* Effect.forkIn(installation.checkForUpdate, driverScope);
      }
      const previousRejection = rejectedExternalRuntime;
      const identity =
        executable.version === null && previousRejection
          ? yield* externalExecutableIdentity(executable.executablePath)
          : undefined;
      const rememberedVersion =
        rejectedExternalRuntime && Equal.equals(rejectedExternalRuntime.identity, identity)
          ? rejectedExternalRuntime.version
          : undefined;
      const invalidatedVersion =
        previousRejection &&
        previousRejection === rejectedExternalRuntime &&
        identity &&
        rememberedVersion === undefined
          ? previousRejection.version
          : undefined;
      if (invalidatedVersion !== undefined || executable.version !== null) {
        rejectedExternalRuntime = undefined;
      }
      const version = executable.version ?? rememberedVersion;
      if (version) {
        const refused = yield* runtimeIncompatibility(executable, version);
        if (refused) {
          if (!deferringFailure) {
            activeObservation = { executable, pathCompatible: false, pathMaintenance };
          }
          return yield* new AntigravityProbeIncompatibility({ version, detail: refused.detail });
        }
      }
      activeObservation = {
        executable,
        pathCompatible: executable.source === "path" && executable.version !== null,
        pathMaintenance,
      };
      // Every session's profile needs Node.js for its browser helper; see prepareAntigravityProfile.
      yield* resolveNodeExecutable("Antigravity sign-in", processEnvironment).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "start",
              detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
              cause,
            }),
        ),
      );
      let missingPersonalToken = false;
      let signedOut = false;
      if (settings.enabled) {
        const cliImport = yield* importAntigravityCliTokenIfEligible({
          instanceId,
          enabled: settings.enabled,
          authMethod: auth.authMethod,
          profileDirectory,
          userHome,
          platform: hostPlatform,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(SecureRandom.SecureRandom, random),
        );
        if (cliImport.status === "imported") {
          pendingImportedTokenHash = cliImport.tokenHash;
        }
        const profileToken =
          auth.authMethod === "oauth-personal"
            ? yield* readAntigravityTokenFingerprint(
                antigravityOAuthTokenPath(path, profileDirectory),
                hostPlatform,
              ).pipe(Effect.provideService(Digest.Digest, digest))
            : undefined;
        if (
          pendingImportedTokenHash !== undefined &&
          profileToken?.hash !== pendingImportedTokenHash
        ) {
          pendingImportedTokenHash = undefined;
        }
        missingPersonalToken =
          auth.authMethod === "oauth-personal" &&
          settings.binaryPath.trim() === "" &&
          profileToken === undefined;
        const credentialFingerprint =
          auth.authMethod === "oauth-personal"
            ? profileToken === undefined
              ? undefined
              : `oauth-personal:${profileToken.hash}`
            : configuredCredentialFingerprint;
        const isSignedOutCredential =
          credentialFingerprint !== undefined &&
          signedOutCredentialFingerprint === credentialFingerprint;
        signedOut = isSignedOutCredential;
        if (
          transientProbeFailure !== undefined &&
          transientProbeFailure.fingerprint !== credentialFingerprint
        ) {
          transientProbeFailure = undefined;
        }
        if (
          credentialFingerprint !== undefined &&
          !isSignedOutCredential &&
          probedCredentialFingerprint !== credentialFingerprint &&
          inFlightProbeFingerprint !== credentialFingerprint
        ) {
          const now = yield* Clock.currentTimeMillis;
          const waitingForRetryBackoff =
            transientProbeFailure !== undefined &&
            transientProbeFailure.fingerprint === credentialFingerprint &&
            now < transientProbeFailure.nextRetryAtMillis;
          if (!waitingForRetryBackoff) {
            const [genericDemand, instanceDemand] = yield* Effect.all([
              host.shouldRunBackgroundWork({ type: "provider-status" }),
              host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
            ]);
            if (genericDemand || instanceDemand) {
              const currentSnapshot = yield* provider.snapshot.getSnapshot;
              const alreadyHydrated =
                currentSnapshot.auth.status === "authenticated" &&
                currentSnapshot.models.length > 0;
              const skipForWarmCache =
                hasWarmCachedCatalog &&
                currentSnapshot.auth.status === "unknown" &&
                pendingImportedTokenHash === undefined;
              if (alreadyHydrated) {
                pendingImportedTokenHash = undefined;
                transientProbeFailure = undefined;
                probedCredentialFingerprint = credentialFingerprint;
              } else if (!skipForWarmCache) {
                const expectedAuthRevision = yield* provider.getAuthRevision;
                const probeRunId = ++activeStartupProbeRunId;
                inFlightProbeFingerprint = credentialFingerprint;
                yield* FiberHandle.run(
                  startupCatalogProbe,
                  runStartupCatalogProbe({
                    expectedAuthRevision,
                    credentialFingerprint,
                    probeRunId,
                    originalToken: profileToken,
                  }),
                  { startImmediately: false },
                );
              }
            }
          }
        }
      }
      return {
        protocolVersion: 1,
        ...(invalidatedVersion === undefined ? {} : { invalidatedVersion }),
        ...(missingPersonalToken ? { missingPersonalToken: true } : {}),
        ...(signedOut ? { signedOut: true } : {}),
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        agentInfo: {
          name: "antigravity-acp",
          title: "Google Antigravity",
          version: version ?? "unknown",
        },
      };
    });

    const usage = yield* makeAntigravityUsageProbe({
      profileDirectory,
      authMethod: auth.authMethod,
      environment: processEnvironment,
      executable: installation.acquire(settings.binaryPath, processEnvironment),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const provider = yield* makeAntigravityProvider(settings, {
      environment: processEnvironment,
      stampIdentity: classifyModels,
      resolveMaintenance,
      canInstall: installation.supported && settings.binaryPath.trim() === "",
      snapshotInputChanges: Stream.merge(
        Stream.merge(
          installation.changes.pipe(
            Stream.changesWith(
              (previous, next) =>
                previous.version === next.version &&
                previous.installedVersion === next.installedVersion,
            ),
          ),
          installation.latestVersionChanges.pipe(Stream.changes),
        ),
        host.settings.changes.pipe(
          Stream.map((current) => current.enableProviderUpdateChecks),
          Stream.changes,
          Stream.tap((checksEnabled) =>
            checksEnabled
              ? managedRuntimeState.pipe(
                  Effect.flatMap((state) =>
                    state !== undefined &&
                    (state.installedVersion != null ||
                      activeObservation?.executable.source === "path")
                      ? Effect.forkIn(installation.checkForUpdate, driverScope)
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
        ),
      ),
      probe,
      probeUsage: usage.probe,
      usageAccess,
      clearUsage: usage.clear,
      readAccountEmail: usage.accountEmail,
      auth: { type: auth.authMethod, label: antigravityAuthLabel(auth.authMethod) },
      ...(rememberedRuntimeModes ? { rememberedRuntimeModes } : {}),
      rememberRuntimeModes: (modes) =>
        writeFileStringAtomically({
          filePath: runtimeModesPath,
          contents: encodeRememberedRuntimeModes({ authMethod: auth.authMethod, modes }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.catch(() => Effect.logWarning("Could not save Antigravity permission modes.")),
        ),
      ...(rememberedMetadata ? { rememberedMetadata } : {}),
      supportsTextGeneration: isAntigravityTextGenerationAvailable(profileDirectory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => false),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not prepare the Antigravity provider status.",
            cause,
          }),
      ),
    );
    // The alias requests the model the picker shows as the default. The manifest default covers a
    // snapshot that has no default yet.
    const defaultModel = Effect.all([provider.snapshot.getSnapshot, currentCatalog]).pipe(
      Effect.map(
        ([snapshot, catalog]) =>
          snapshot.models.find((model) => model.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL))
            ?.slug ?? catalog?.defaultChatModel,
      ),
    );
    const orchestrationAdapter = yield* makeAntigravityAdapterV2({
      instanceId,
      selfInvocation,
      makeRuntime,
      withProcess: authFlow.withProcess,
      defaultModel,
      supportsNativeGoals: provider.snapshot.getSnapshot.pipe(
        Effect.map(
          (snapshot) => snapshot.slashCommands?.some((command) => command.name === "goal") === true,
        ),
      ),
      profileDirectory,
      onSessionStarted: (started, cwd, session) =>
        clearStartupCatalogProbe.pipe(
          Effect.andThen(provider.onSessionStarted(started, cwd, session)),
          Effect.flatMap((catalogRevision) =>
            catalogRevision === undefined
              ? Effect.void
              : Effect.sync(() => {
                  transientProbeFailure = undefined;
                  pendingImportedTokenHash = undefined;
                }).pipe(Effect.andThen(clearSignedOutCredential)),
          ),
          Effect.andThen(authFlow.onSignedInElsewhere),
        ),
      onSessionEvent: (event, cwd) => {
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions);
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands, cwd)
          : Effect.void;
      },
      continuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: loggers.native,
          provider: DRIVER,
          threadId,
        }),
    });
    const textGeneration = yield* makeAntigravityTextGeneration({
      profileDirectory,
      defaultModel,
      withProcess: authFlow.withProcess,
      makeRuntime: (cwd) =>
        makeRuntime({
          cwd,
          mcpServers: [],
        }),
    });

    const refreshModels = Effect.fn("AntigravityDriver.refreshModels")(
      function* () {
        yield* clearStartupCatalogProbe;
        const processScope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
        yield* authFlow
          .withProcess(
            Scope.close(processScope, Exit.void),
            Effect.gen(function* () {
              const runtime = yield* makeDisposableRuntime({});
              const started = yield* runtime.start();
              yield* publishCatalog(started, runtime);
            }),
          )
          .pipe(Effect.provideService(Scope.Scope, processScope));
      },
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "90 seconds",
        orElse: () =>
          Effect.fail(
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Antigravity model refresh timed out. Try again or check Google sign-in.",
            }),
          ),
      }),
      Effect.tapError((cause) =>
        isAntigravitySignInRequiredError(cause)
          ? provider.onAuthRequired
          : // The health check reports setup failures too, so re-run it to put this one on the card.
            cause._tag === "ProviderSetupError"
            ? provider.snapshot.refresh
            : Effect.void,
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderDriverError"
          ? cause
          : new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: isAntigravitySignInRequiredError(cause)
                ? "Sign in to Antigravity in provider settings before refreshing models."
                : cause._tag === "ProviderSetupError" &&
                    (cause.operation === "configure" ||
                      cause.operation === "resolve" ||
                      cause.operation === "start")
                  ? cause.detail
                  : cause._tag === "AcpTransportError" &&
                      isProviderSetupError(cause.cause) &&
                      cause.cause.operation === "runtime"
                    ? cause.cause.detail
                    : refreshFailureDetail(cause),
              cause,
            }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: provider.snapshot,
      snapshotForCwd: (cwd) =>
        !enabled
          ? provider.snapshot.getSnapshot
          : discoverAntigravitySkills({ cwd, userHome, profileDirectory }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.flatMap((skills) => provider.snapshotForCwd(cwd, skills)),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER,
                    instanceId,
                    detail: "Could not read Antigravity workspace skills.",
                    cause,
                  }),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
      auth: authFlow.controller,
      invalidateCaches: installation.invalidateUpdateCheck,
      refreshModels,
    } satisfies ProviderInstance;
  }),
};
