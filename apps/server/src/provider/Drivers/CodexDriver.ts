import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import { CodexSettings, ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Signature from "effect/crypto/Signature";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import type * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
  enabledSkillNames,
  type CodexAdapterDriverEnv,
} from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { ProviderDriverError } from "../Errors.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkCodexProviderStatus,
  makeCodexAppServerHelper,
  makePendingCodexProvider,
  makeCodexSkillsProbe,
  probeCodexUsageLimits,
  shouldRefreshCodexProviderOnInterval,
  withCodexAppServerClient,
} from "../CodexProvider.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import {
  watchDirectoryEntry,
  watchDirectoryReplacements,
} from "../../watchDirectoryReplacements.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { SessionReleaseTiming } from "@t3tools/provider-core/server/auth";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilitiesResolver,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  codexContinuationIdentity,
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "./CodexHomeLayout.ts";
import { makeManagedCodexProvider } from "./CodexManagedProvider.ts";
import { makeCodexCliAuth } from "../CodexCliAuth.ts";
import { codexUsageReader } from "./codexUsage.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const decodeAuthFileApiKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ OPENAI_API_KEY: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
);

const DRIVER_KIND = ProviderDriverKind.make("codex");

export interface CodexAccount {
  readonly key: string;
  /** Workspace id or API key digest. A failed probe leaves the last known value intact. */
  readonly identity: string | undefined;
}

export interface CodexAccountState {
  /** The account sessions last started under; a signed-out gap keeps it. */
  readonly sessionAccount: CodexAccount | undefined;
  readonly signedIn: boolean;
}

export const initialCodexAccountState: CodexAccountState = {
  sessionAccount: undefined,
  signedIn: false,
};

// `current` is null when signed out and undefined when the check failed, which changes nothing.
// Signing out or signing in to a different account releases sessions.
export function nextCodexAccountState(
  state: CodexAccountState,
  current: CodexAccount | null | undefined,
): { readonly state: CodexAccountState; readonly release?: SessionReleaseTiming } {
  if (current === undefined) return { state };
  if (current === null) {
    return state.signedIn ? { state: { ...state, signedIn: false }, release: "now" } : { state };
  }
  const previous = state.sessionAccount;
  const sameKey = previous?.key === current.key;
  const sessionAccount = sameKey && current.identity === undefined ? previous : current;
  const changed =
    previous !== undefined &&
    (!sameKey ||
      (previous.identity !== undefined && previous.identity !== sessionAccount.identity));
  const next = { sessionAccount, signedIn: true };
  return changed ? { state: next, release: "afterTurn" } : { state: next };
}

const CODEX_STANDALONE_HOME_PATTERN = /^(.*)\/packages\/standalone\//is;

function codexStandaloneHome(commandPath: string): string | null {
  // Slash replacement preserves indices; Unicode lowercasing can change the path length.
  const match = CODEX_STANDALONE_HOME_PATTERN.exec(commandPath.replaceAll("\\", "/"));
  if (!match) {
    return null;
  }
  const home = match[1]!;
  // Keep root separators: `C:` is drive-relative, and an empty home is not `/`.
  const isRoot = home === "" || /^[a-z]:$/i.test(home);
  return commandPath.slice(0, home.length + (isRoot ? 1 : 0));
}

// Standalone updates locate their install through CODEX_HOME. Account and auth-overlay
// homes can share an executable, so only the updater uses the executable's owning home.
function makeCodexMaintenanceResolver(
  sharedHomePath: string,
): ProviderMaintenanceCapabilitiesResolver {
  const resolver = makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: "@openai/codex",
    mise: { tool: "codex" },
    nativeUpdate: {
      args: ["update"],
      isCommandPath: (commandPath) => codexStandaloneHome(commandPath) !== null,
      requiresCommandPath: true,
      env: (context) => ({
        CODEX_HOME:
          codexStandaloneHome(context.realCommandPath) ??
          codexStandaloneHome(context.resolvedCommandPath) ??
          sharedHomePath,
      }),
    },
  });
  // A managed account can reuse this PATH launcher without offering an update command.
  return {
    resolve: (context) =>
      resolver
        .resolve(context)
        .pipe(
          Effect.map((capabilities) =>
            context && capabilities.update
              ? { ...capabilities, installPath: context.resolvedCommandPath }
              : capabilities,
          ),
        ),
  };
}

// `codex update` installs this channel's release, which can lag npm's latest tag.
const CODEX_NATIVE_CHANNEL = "https://releases.openai.com/codex/channels/latest";
const CodexNativeRelease = Schema.Struct({ tag_name: Schema.String });

function withCodexNativeLatestVersion(
  capabilities: ProviderMaintenanceCapabilities,
  http: HttpClient.HttpClient,
): ProviderMaintenanceCapabilities {
  if (capabilities.update?.lockKey !== `${DRIVER_KIND}-native`) return capabilities;
  return {
    ...capabilities,
    latestVersion: null,
    latestVersionCacheKey: CODEX_NATIVE_CHANNEL,
    lookupLatestVersion: http.get(CODEX_NATIVE_CHANNEL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(CodexNativeRelease)),
      Effect.map((release) => /^rust-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1] ?? null),
      Effect.timeoutOption("4 seconds"),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    ),
  };
}

export type CodexDriverEnv =
  | CodexAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | Digest.Digest
  | SecureRandom.SecureRandom
  | Signature.Signature
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig
  | ServerSecretStore.ServerSecretStore
  | ServerEnvironment.ServerEnvironmentIdentity
  | CodexInstallation.CodexInstallation
  | CodexManagedTokenBroker.CodexManagedTokenBroker;

export const CodexHomeParentWatcher = Context.Reference<
  (path: string, ready: Deferred.Deferred<void>) => Stream.Stream<unknown, unknown>
>("t3/provider/Drivers/CodexDriver/CodexHomeParentWatcher", {
  defaultValue: () => watchDirectoryEntry,
});

export const CodexDriver: ProviderDriver<
  CodexSettings,
  CodexDriverEnv,
  Path.Path | CodexUsageHistory.CodexUsageHistory | ServerConfig.ServerConfig
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  usage: codexUsageReader,
  create: Effect.fn("CodexDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    if (config.setupMode === "managed")
      return yield* makeManagedCodexProvider({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const providerScope = yield* Scope.Scope;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const installation = yield* CodexInstallation.CodexInstallation;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER_KIND);
    const instanceEnv = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(environment, yield* HostProcess.Environment),
    );
    const environmentHome = instanceEnv.CODEX_HOME;
    const homeConfig =
      !config.homePath.trim() && environmentHome?.trim()
        ? { ...config, homePath: environmentHome }
        : config;
    const homeLayout = yield* resolveCodexHomeLayout(homeConfig);
    const processEnv = withCodexSqliteHome(homeLayout, instanceEnv);
    let login = { changed: Deferred.makeUnsafe<void>(), account: "" };
    const continuationIdentity = codexContinuationIdentity(homeLayout);
    const stampInstance = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const stampIdentity: typeof stampInstance = (draft) => ({
      ...stampInstance(draft),
      // The vendor installer puts `codex` on PATH, so it cannot fill a custom binary path.
      setup: {
        canAuthenticate: true,
        canInstall: ["", "codex"].includes(config.binaryPath.trim()),
      },
    });
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: cause.message,
            cause,
          }),
      ),
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      homePath: homeLayout.effectiveHomePath ?? "",
      launchArgs: codexHomeLaunchArgs(pathService, homeLayout, config.launchArgs),
    } satisfies CodexSettings;
    const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(
        makeCodexMaintenanceResolver(homeLayout.sharedHomePath),
        {
          binaryPath: effectiveConfig.binaryPath,
          env: processEnv,
          npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
        },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );
    const resolveMaintenance: typeof resolveInstallation = (options) =>
      resolveInstallation(options).pipe(
        Effect.map((capabilities) => withCodexNativeLatestVersion(capabilities, httpClient)),
      );

    const skillNamesByCwd = new Map<string, ReadonlySet<string>>();
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      checksVersionAtHandshake: true,
      requiresInstallationWhileRunning: true,
      viewedIdlePolicy: () => codexViewedIdlePolicy(Deferred.await(login.changed)),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      hasNeedsOwnTurn: true,
      loadModule: () => import("../../orchestration-v2/Adapters/CodexAdapter.ts"),
      create: ({ createCodexAdapter }) =>
        createCodexAdapter(
          {
            instanceId,
            displayName,
            accentColor,
            environment,
            enabled,
            config: homeConfig,
          },
          {
            onUsageLimits: (update) => snapshot.applyUsageLimits(update),
            usageLogin: () => login,
            models: Effect.suspend(() => snapshot.getSnapshot).pipe(
              Effect.map((value) => value.models),
            ),
            compatibility: installation.compatibility,
            skillNamesByCwd,
          },
        ),
    });

    // Kick the TTL-gated manifest refresh in the background and classify with the in-memory
    // manifest, so a slow or hung fetch never delays the provider check.
    const checkProvider = modelCatalog.refreshInBackground.pipe(
      Effect.andThen(
        Effect.zipWith(
          checkCodexProviderStatus(effectiveConfig, undefined, processEnv).pipe(
            Effect.provideService(Scope.Scope, providerScope),
          ),
          currentCatalog,
          (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
          { concurrent: true },
        ),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const codexHelper = yield* makeCodexAppServerHelper().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const checkUsageLimits = probeCodexUsageLimits({
      helper: codexHelper,
      codexSettings: effectiveConfig,
      environment: processEnv,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodexSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      refreshOnInterval: shouldRefreshCodexProviderOnInterval,
      initialSnapshot: (settings) =>
        Effect.zipWith(
          makePendingCodexProvider(settings.provider),
          currentCatalog,
          (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
        ),
      checkProvider: Effect.gen(function* () {
        const checked = login;
        const provider = yield* checkProvider;
        const { email, workspaceId } = provider.auth;
        // An auth.json rewrite can renew the same login. Only trust a probe from this generation.
        if (checked === login && email && workspaceId) {
          login.account = `${email}\0${workspaceId}`;
        }
        return provider;
      }),
      checkUsageLimits,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Codex snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    // The auth.json directory. Auth overlays use effectiveHomePath; the continuation key would
    // conflate them with shared homes.
    const accountKey = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
    const auth = yield* makeCodexCliAuth({
      instanceId,
      credentialKey: `codex:${accountKey}`,
      launch: {
        binaryPath: effectiveConfig.binaryPath,
        homePath: effectiveConfig.homePath,
        launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
        environment: processEnv,
      },
      onChanged: codexHelper.invalidateAll.pipe(
        Effect.andThen(snapshot.refresh),
        Effect.ignoreCause({ log: true }),
      ),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const textGeneration = yield* makeCodexTextGeneration(
      effectiveConfig,
      processEnv,
      snapshot.getSnapshot,
    );
    const probeSkills = yield* makeCodexSkillsProbe(codexHelper).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const snapshotForCwd = (cwd: string) =>
      !effectiveConfig.enabled
        ? snapshot.getSnapshot
        : Effect.all([
            snapshot.getSnapshot,
            probeSkills({
              binaryPath: effectiveConfig.binaryPath,
              homePath: effectiveConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
              cwd,
              environment: processEnv,
            }).pipe(
              Effect.timeout(resolveProviderProbeTimeoutMs("codex", 20_000, processEnv)),
              Effect.tap((skills) =>
                Effect.sync(() => skillNamesByCwd.set(cwd, enabledSkillNames(skills))),
              ),
            ),
          ]).pipe(
            Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills })),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: `Failed to probe Codex skills for '${cwd}'`,
                  cause,
                }),
            ),
          );

    // Redemption spends account credit; serialize by the auth.json directory, keep one idempotency key
    // until the outcome, and bound the wait so a hung app-server cannot hold the account lock.
    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = () =>
      resetCreditCoordinator
        .redeem(accountKey, (idempotencyKey) =>
          Effect.gen(function* () {
            const { client } = yield* withCodexAppServerClient({
              binaryPath: effectiveConfig.binaryPath,
              homePath: effectiveConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
              cwd: process.cwd(),
              environment: processEnv,
            });
            const response = yield* client.request("account/rateLimitResetCredit/consume", {
              idempotencyKey,
            });
            return response.outcome;
          }).pipe(Effect.scoped, Effect.timeout("20 seconds")),
        )
        .pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail: "Codex could not redeem the reset credit.",
                cause,
              }),
          ),
          Effect.tap((outcome) =>
            ResetCreditCoordinator.refreshAfterRedemption({
              outcome,
              getSnapshot: snapshot.getSnapshot,
              refresh: snapshot.refresh,
            }).pipe(
              Effect.filterOrFail(
                (confirmed) => confirmed,
                () =>
                  new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail:
                      "The reset was applied, but Codex could not confirm the new limits. Refresh to check.",
                  }),
              ),
            ),
          ),
        );

    // `codex login` and `codex logout` rewrite auth.json outside T3.
    // A missing home cannot be watched, so wait for it, watch it, and recheck once that watch
    // is ready: a login written before then produces no event.
    const authChanges = (
      recheckWhenReady: boolean,
    ): Stream.Stream<unknown, PlatformError.PlatformError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const changes = fileSystem
            .watch(accountKey, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
            .pipe(Stream.filter((event) => pathService.basename(event.path) === "auth.json"));
          return recheckWhenReady
            ? Stream.merge(changes, Stream.fromEffect(Deferred.await(ready)))
            : changes;
        }),
      ).pipe(
        Stream.catchReason("PlatformError", "NotFound", () =>
          Stream.fromEffect(
            fileSystem
              .exists(accountKey)
              .pipe(Effect.repeat({ until: Boolean, schedule: Schedule.spaced("1 second") })),
          ).pipe(Stream.drain, Stream.concat(Stream.suspend(() => authChanges(true)))),
        ),
      );
    const watchHomeParent = yield* CodexHomeParentWatcher;
    // A watch follows the folder it opened, so when the home is replaced, watch the new one.
    let homeWatched = false;
    const homeChanges = watchDirectoryReplacements(
      (ready) => watchHomeParent(pathService.resolve(accountKey), ready),
      Stream.suspend(() => {
        const replaced = homeWatched;
        homeWatched = true;
        return authChanges(replaced).pipe(Stream.as(undefined), Stream.ignoreCause({ log: true }));
      }),
    );
    // An API key has no email, so its digest tells two keys apart without keeping the key.
    const digest = yield* Digest.Digest;
    const apiKeyDigest = fileSystem.readFileString(pathService.join(accountKey, "auth.json")).pipe(
      Effect.map(decodeAuthFileApiKey),
      Effect.flatMap((key) =>
        Option.isSome(key) && key.value.OPENAI_API_KEY
          ? digest.digestHex(Digest.sha256, new TextEncoder().encode(key.value.OPENAI_API_KEY))
          : Effect.undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
    // Null when signed out; undefined when the check failed, which confirms no change.
    const accountOf = Effect.fnUntraced(function* (provider: ServerProvider) {
      if (provider.auth.status === "unknown") return undefined;
      if (provider.auth.status !== "authenticated") return null;
      const { type, email, workspaceId } = provider.auth;
      const identity = type === "apiKey" ? yield* apiKeyDigest : workspaceId;
      return { key: [type, email].join("|"), identity };
    });
    if (effectiveConfig.enabled) {
      yield* homeChanges.pipe(
        // A running app-server can keep using the previous login after auth.json changes.
        Stream.tap(() =>
          Effect.sync(() => {
            const previous = login.changed;
            login = { changed: Deferred.makeUnsafe<void>(), account: "" };
            Deferred.doneUnsafe(previous, Exit.void);
          }),
        ),
        Stream.debounce(Duration.millis(250)),
        Stream.runForEach(() =>
          codexHelper.invalidateAll.pipe(
            Effect.andThen(snapshot.refresh),
            Effect.ignoreCause({ log: true }),
          ),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
      // Running sessions keep the account they started with, so a different account restarts
      // them. Every check counts, whichever refresh ran it.
      let accountState = initialCodexAccountState;
      yield* Stream.concat(Stream.fromEffect(snapshot.getSnapshot), snapshot.streamChanges).pipe(
        Stream.runForEach((provider) =>
          Effect.gen(function* () {
            const next = nextCodexAccountState(accountState, yield* accountOf(provider));
            accountState = next.state;
            if (next.release) yield* auth.reportExternalChange!(next.release);
          }),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
    }
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd,
      consumeResetCredit,
      auth,
      invalidateCaches: codexHelper.invalidateAll,
      // On Windows the idle helper locks the executable the updater must replace.
      beforeUpdate: codexHelper.invalidateAll,
      orchestrationAdapter,
      textGeneration,
      investigatesCheckout: true,
    } satisfies ProviderInstance;
  }),
};
