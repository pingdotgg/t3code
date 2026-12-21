import {
  codexCanInstall,
  codexConnectionMode,
  codexRuntimeSource,
  codexByokUrlError,
  codexByokLaunchArgs,
  readCodexByokProtocol,
} from "@t3tools/shared/codexByok";
import { ProviderSetupError, ServerSettingsError } from "@t3tools/contracts";
import { startCodexChatCompletionsProxy } from "../CodexChatCompletionsProxy.ts";
import { validateCodexEndpoint } from "../CodexEndpointValidation.ts";
import { CodexSettings, ProviderDriverKind, type ServerProviderModel } from "@t3tools/contracts";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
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
import * as Semaphore from "effect/Semaphore";
import * as Ref from "effect/Ref";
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
  type CodexAdapterDriverEnv,
} from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { ProviderDriverError } from "../Errors.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkCodexProviderStatus,
  makeCodexAppServerHelper,
  makePendingCodexProvider,
  makeCodexSkillsProbe,
  probeCodexSkillsForCwd,
  probeCodexUsageLimits,
  withCodexAppServerClient,
} from "../CodexProvider.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import { codexNativeLaunch } from "../nativeCliLaunch.ts";
import {
  watchDirectoryEntry,
  watchDirectoryReplacements,
} from "../../watchDirectoryReplacements.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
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
} from "./CodexHomeLayout.ts";
import { makeCodexByokCatalog } from "./CodexByokCatalog.ts";
import { makeManagedCodexProvider } from "./CodexManagedProvider.ts";
import { makeCodexCliAuth } from "../CodexCliAuth.ts";
import { codexUsageReader } from "./codexUsage.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const quoteConfig = Schema.encodeSync(Schema.fromJsonString(Schema.String));

const DRIVER_KIND = ProviderDriverKind.make("codex");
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
function makeCodexMaintenanceResolver(sharedHomePath: string) {
  return makePackageManagedProviderMaintenanceResolver({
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
    if (codexConnectionMode(config) === "chatgpt")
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
    const sourceEnvironment = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(environment, yield* HostProcess.Environment),
    );
    const byok = codexConnectionMode(config) === "byok";
    const byokProtocol = byok ? readCodexByokProtocol(environment) : "responses";
    const sourceByokBaseUrl = byok
      ? environment.find((entry) => entry.name === "T3_CODEX_BASE_URL")?.value
      : undefined;
    const sourceByokApiKey = byok
      ? environment.find((entry) => entry.name === "T3_CODEX_API_KEY")?.value
      : undefined;
    const processEnv = { ...sourceEnvironment };
    const stateDir = (yield* ServerConfig.ServerConfig).stateDir;
    const privateHome = pathService.join(stateDir, "providers", "codex", instanceId, "byok");
    if (byok) {
      delete processEnv.OPENAI_API_KEY;
      delete processEnv.OPENAI_BASE_URL;
      delete processEnv.ACCESS_TOKEN;
      delete processEnv.T3CODE_CODEX_LAUNCH_ARGS;
      processEnv.CODEX_HOME = privateHome;
      processEnv.T3_CODEX_BASE_URL = sourceByokBaseUrl;
      processEnv.T3_CODEX_API_KEY = sourceByokApiKey;
      processEnv.T3_CODEX_API_FORMAT = byokProtocol;
    }
    if (!byok) {
      delete processEnv.T3_CODEX_BASE_URL;
      delete processEnv.T3_CODEX_API_KEY;
      delete processEnv.T3_CODEX_API_FORMAT;
    }
    const environmentHome = processEnv.CODEX_HOME;
    const homeConfig = byok
      ? { ...config, homePath: privateHome, shadowHomePath: "" }
      : !config.homePath.trim() && environmentHome?.trim()
        ? { ...config, homePath: environmentHome }
        : config;
    const homeLayout = yield* resolveCodexHomeLayout(homeConfig);
    let login = { changed: Deferred.makeUnsafe<void>(), account: "" };
    const userHome = processEnv.HOME || (yield* HostProcess.HomeDirectory);
    const effectiveHome = byok
      ? privateHome
      : homeLayout.effectiveHomePath ||
        processEnv.CODEX_HOME ||
        pathService.join(userHome, ".codex");
    const continuationIdentity = {
      ...codexContinuationIdentity(homeLayout),
      continuationKey: byok
        ? `${homeLayout.continuationKey}:endpoint:${sourceByokBaseUrl?.trim().replace(/\/+$/, "")}${byokProtocol === "chatCompletions" ? ":chatCompletions" : ""}`
        : homeLayout.continuationKey,
    };
    const stampInstance = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const proxySourceEndpoint =
      byok && byokProtocol === "chatCompletions"
        ? URL.parse(sourceByokBaseUrl ?? "")?.origin
        : undefined;
    const canInstall = codexCanInstall(config);
    const stampIdentity: typeof stampInstance = (draft) => {
      const stamped = stampInstance(draft);
      return {
        ...stamped,
        ...(proxySourceEndpoint && stamped.auth.endpoint !== undefined
          ? { auth: { ...stamped.auth, endpoint: proxySourceEndpoint } }
          : {}),
        // Match providerInstallation.ts: local runtimeSource rejects managed installs, while BYOK
        // uses API credentials instead of CLI account sign-in.
        setup: {
          canAuthenticate: !byok,
          canInstall,
        },
      };
    };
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
      launchArgs: [
        codexHomeLaunchArgs(pathService, homeLayout, config.launchArgs),
        ...(byok ? [codexByokLaunchArgs(processEnv.T3_CODEX_BASE_URL ?? "")] : []),
      ]
        .filter((value) => value.length > 0)
        .join(" "),
    } satisfies CodexSettings;
    const syncByokCatalog = byok
      ? yield* makeCodexByokCatalog(privateHome, config.customModels, processEnv)
      : undefined;
    const resolveExecutable =
      codexRuntimeSource(config) === "local"
        ? Effect.succeed(effectiveConfig.binaryPath)
        : installation
            .acquire(codexRuntimeSource(config), effectiveConfig.binaryPath, processEnv)
            .pipe(
              Effect.map((runtime) => runtime.executablePath),
              Effect.mapError(
                (error) =>
                  new ProviderSetupError({
                    instanceId,
                    operation: "runtime",
                    detail: error.detail,
                  }),
              ),
            );
    const validateByokCredentials = Effect.fn("CodexDriver.validateByokCredentials")(function* (
      operation: string,
    ) {
      const baseUrl = sourceByokBaseUrl ?? "";
      const error = codexByokUrlError(baseUrl);
      if (error || !sourceByokApiKey?.trim())
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail: error ?? "Enter an API key.",
        });
      return { baseUrl, apiKey: sourceByokApiKey };
    });
    const acquireByokTransport = Effect.fn("CodexDriver.acquireByokTransport")(function* (
      operation: string,
    ) {
      const { baseUrl, apiKey } = yield* validateByokCredentials(operation);
      if (byokProtocol !== "chatCompletions") {
        return { baseUrl, environment: processEnv };
      }
      const proxy = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            startCodexChatCompletionsProxy({
              baseUrl,
              apiKey,
              ...(operation === "validate-endpoint" ? { rateLimitRetry: { maxRetries: 0 } } : {}),
            }),
          catch: (cause) =>
            new ProviderSetupError({
              instanceId,
              operation,
              detail: "Could not start the local Chat Completions proxy.",
              cause,
            }),
        }),
        (running) => Effect.promise(() => running.close()),
      );
      return {
        baseUrl: proxy.baseUrl,
        environment: {
          ...processEnv,
          T3_CODEX_BASE_URL: proxy.baseUrl,
          T3_CODEX_API_KEY: proxy.token,
        },
      };
    });
    const sharedByokTransportMutex = yield* Semaphore.make(1);
    let sharedByokTransport: { baseUrl: string; environment: NodeJS.ProcessEnv } | undefined;
    const resolveSharedByokTransport = (operation: string) =>
      sharedByokTransportMutex.withPermits(1)(
        Effect.gen(function* () {
          if (sharedByokTransport !== undefined) return sharedByokTransport;
          const transport = yield* acquireByokTransport(operation).pipe(
            Effect.provideService(Scope.Scope, providerScope),
          );
          sharedByokTransport = transport;
          return transport;
        }),
      );
    const makeResolveRuntime = Effect.fn("CodexDriver.resolveRuntime")(function* (
      resolveTransport: (
        operation: string,
      ) => Effect.Effect<
        { readonly baseUrl: string; readonly environment: NodeJS.ProcessEnv },
        ProviderSetupError,
        Scope.Scope
      >,
    ) {
      if (byok) {
        yield* validateByokCredentials("runtime");
        yield* fileSystem.makeDirectory(privateHome, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "runtime",
                detail: "Could not create the private Codex home.",
                cause,
              }),
          ),
        );
      }
      const executable = yield* resolveExecutable;
      const catalogPath =
        syncByokCatalog === undefined
          ? undefined
          : yield* syncByokCatalog(executable).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSetupError({
                    instanceId,
                    operation: "runtime",
                    detail: "Could not synchronize the private Codex model catalog.",
                    cause,
                  }),
              ),
            );
      const transport = byok ? yield* resolveTransport("runtime") : undefined;
      const launchArgs =
        transport === undefined
          ? effectiveConfig.launchArgs
          : [
              codexHomeLaunchArgs(pathService, homeLayout, config.launchArgs),
              codexByokLaunchArgs(transport.baseUrl),
            ]
              .filter((value) => value.length > 0)
              .join(" ");
      return {
        config: {
          ...effectiveConfig,
          binaryPath: executable,
          launchArgs:
            catalogPath === undefined
              ? launchArgs
              : `-c ${quoteConfig(`model_catalog_json=${quoteConfig(catalogPath)}`)} ${launchArgs}`,
        },
        environment: transport?.environment ?? processEnv,
        revision: `${instanceId}:${homeLayout.effectiveHomePath}:${byok ? `${sourceByokBaseUrl ?? ""}:${byokProtocol}` : ""}`,
      };
    });
    const resolveRuntime = makeResolveRuntime(resolveSharedByokTransport);
    const resolveScopedRuntime = makeResolveRuntime(acquireByokTransport);
    if (
      syncByokCatalog !== undefined &&
      (config.customModels.length > 0 ||
        (yield* fileSystem
          .exists(pathService.join(privateHome, "context-models.json"))
          .pipe(Effect.orElseSucceed(() => false))))
    ) {
      yield* resolveExecutable.pipe(Effect.flatMap(syncByokCatalog), Effect.scoped, Effect.ignore);
    }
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
      codexRuntimeSource(config) !== "local"
        ? Effect.succeed({ provider: DRIVER_KIND, packageName: null, update: null })
        : resolveInstallation(options).pipe(
            Effect.map((capabilities) => withCodexNativeLatestVersion(capabilities, httpClient)),
          );

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      checksVersionAtHandshake: true,
      requiresInstallationWhileRunning: true,
      viewedIdlePolicy: () => codexViewedIdlePolicy(Deferred.await(login.changed)),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("../../orchestration-v2/Adapters/CodexAdapter.ts"),
      create: ({ createCodexAdapter }) =>
        createCodexAdapter(
          {
            instanceId,
            displayName,
            accentColor,
            environment,
            enabled,
            config: { ...homeConfig, launchArgs: effectiveConfig.launchArgs },
          },
          {
            resolveRuntime: resolveScopedRuntime,
            connectionKey: continuationIdentity.continuationKey,
            onUsageLimits: (update) => snapshot.applyUsageLimits(update),
            usageLogin: () => login,
            models: Effect.suspend(() => snapshot.getSnapshot).pipe(
              Effect.map((value) => value.models),
            ),
            compatibility: installation.compatibility,
          },
        ),
    });

    const previousModels = yield* Ref.make<ReadonlyArray<ServerProviderModel>>([]);
    // Kick the TTL-gated manifest refresh in the background and classify with the in-memory
    // manifest, so a slow or hung fetch never delays the provider check.
    const checkProvider = modelCatalog.refreshInBackground.pipe(
      Effect.andThen(
        Effect.zipWith(
          Ref.get(previousModels).pipe(
            Effect.flatMap((models) =>
              resolveRuntime.pipe(
                Effect.flatMap((runtime) =>
                  checkCodexProviderStatus(
                    runtime.config,
                    undefined,
                    runtime.environment,
                    undefined,
                    models,
                  ).pipe(Effect.provideService(Scope.Scope, providerScope)),
                ),
                Effect.scoped,
                Effect.catchTags({
                  ProviderSetupError: (error) =>
                    makePendingCodexProvider(effectiveConfig).pipe(
                      Effect.map((draft) => ({ ...draft, message: error.detail })),
                    ),
                }),
                Effect.mapError(
                  (cause) =>
                    new ServerSettingsError({
                      operation: "read-file",
                      settingsPath: stateDir,
                      cause,
                    }),
                ),
              ),
            ),
            Effect.tap((draft) => Ref.set(previousModels, draft.models)),
          ),
          currentCatalog,
          (draft, catalog) =>
            stampIdentity(
              byok ? { ...draft, customModelsOnly: true } : applyCodexModelCatalog(draft, catalog),
            ),
          { concurrent: true },
        ),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const codexHelper = yield* makeCodexAppServerHelper().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const checkUsageLimits = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return undefined;
      const runtime = yield* resolveRuntime;
      // Keep warm probes for local binaries only; managed binaries require a live install lease.
      const helper =
        codexRuntimeSource(config) === "local" ? codexHelper : yield* makeCodexAppServerHelper();
      return yield* probeCodexUsageLimits({
        helper,
        codexSettings: runtime.config,
        environment: runtime.environment,
      });
    }).pipe(
      Effect.scoped,
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.orElseSucceed(() => undefined),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodexSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        Effect.zipWith(
          makePendingCodexProvider(settings.provider),
          currentCatalog,
          (draft, catalog) =>
            stampIdentity(
              byok ? { ...draft, customModelsOnly: true } : applyCodexModelCatalog(draft, catalog),
            ),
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
    if (codexRuntimeSource(config) !== "local") {
      yield* installation.changes.pipe(
        Stream.filter((state) => state.phase === "succeeded"),
        Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
        Effect.forkScoped,
      );
    }
    const textGeneration = yield* makeCodexTextGeneration(
      effectiveConfig,
      processEnv,
      snapshot.getSnapshot,
      resolveRuntime,
    );
    // Managed helpers must exit before the runtime lease allows their installation to be removed.
    const probeSkills =
      codexRuntimeSource(config) === "local"
        ? yield* makeCodexSkillsProbe(codexHelper)
        : probeCodexSkillsForCwd;
    const snapshotForCwd = (cwd: string) =>
      !effectiveConfig.enabled
        ? snapshot.getSnapshot
        : Effect.all([
            snapshot.getSnapshot,
            resolveRuntime.pipe(
              Effect.flatMap((runtime) =>
                probeSkills({
                  binaryPath: runtime.config.binaryPath,
                  homePath: runtime.config.homePath,
                  launchArgs: resolveCodexLaunchArgs(
                    runtime.config.launchArgs,
                    runtime.environment,
                  ),
                  cwd,
                  environment: runtime.environment,
                }),
              ),
              Effect.scoped,
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.timeout(resolveProviderProbeTimeoutMs("codex", 20_000, processEnv)),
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

    // The auth.json directory. Auth overlays use effectiveHomePath; the continuation key would
    // conflate them with shared homes.
    const accountKey = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
    const auth = byok
      ? undefined
      : yield* makeCodexCliAuth({
          instanceId,
          credentialKey: `codex:${accountKey}`,
          launch: {
            binaryPath: effectiveConfig.binaryPath,
            homePath: effectiveConfig.homePath,
            launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
            environment: processEnv,
          },
          resolveLaunch: resolveRuntime.pipe(
            Effect.map((runtime) => ({
              binaryPath: runtime.config.binaryPath,
              homePath: runtime.config.homePath,
              launchArgs: resolveCodexLaunchArgs(runtime.config.launchArgs, runtime.environment),
              environment: runtime.environment,
            })),
          ),
          onChanged: codexHelper.invalidateAll.pipe(
            Effect.andThen(snapshot.refresh),
            Effect.ignoreCause({ log: true }),
          ),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    // Redemption spends account credit; serialize by the auth.json directory, keep one idempotency key
    // until the outcome, and bound the wait so a hung app-server cannot hold the account lock.
    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = () =>
      resetCreditCoordinator
        .redeem(accountKey, (idempotencyKey) =>
          Effect.gen(function* () {
            const runtime = yield* resolveRuntime;
            const { client } = yield* withCodexAppServerClient({
              binaryPath: runtime.config.binaryPath,
              homePath: effectiveConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(runtime.config.launchArgs, processEnv),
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
    }
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      skillTarget: {
        directory: pathService.resolve(effectiveHome, "skills"),
        readsSharedDirectory: false,
      },
      snapshot,
      snapshotForCwd,
      ...(byok ? {} : { consumeResetCredit }),
      ...(auth ? { auth } : {}),
      orchestrationAdapter,
      textGeneration,
      resolveNativeCli: resolveScopedRuntime.pipe(
        Effect.map((runtime) => ({
          ...codexNativeLaunch(runtime),
          environmentKeys: environment.map((variable) => variable.name),
        })),
      ),
      investigatesCheckout: true,
      ...(byok
        ? {
            validateEndpoint: Effect.fn("CodexDriver.validateEndpoint")(
              function* (input: import("@t3tools/contracts").ProviderEndpointValidateInput) {
                const provider = yield* snapshot.getSnapshot;
                const transport = yield* acquireByokTransport("validate-endpoint");
                return yield* validateCodexEndpoint(
                  input,
                  config,
                  transport.environment,
                  provider.models.map((model) => model.slug),
                );
              },
              Effect.scoped,
              Effect.provideService(HttpClient.HttpClient, httpClient),
            ),
          }
        : {}),
    } satisfies ProviderInstance;
  }),
};
