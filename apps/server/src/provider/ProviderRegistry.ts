import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import {
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  type ProviderRuntimeModeLimit,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@t3tools/contracts/server";
import type { ProviderDriverError } from "./Errors.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { usageProbeTime } from "@t3tools/provider-core/server/usageLimits";
import * as ModelManifest from "./ModelManifest.ts";
import { applyProviderCompatibility } from "./providerCompatibility.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { refreshPathFromLoginShell, refreshWindowsPath } from "../os-jank.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  orderProviderSnapshots,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import type {
  ProviderInstance,
  ProviderWorkspaceSnapshot,
} from "@t3tools/provider-core/server/driver";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
  latestProviderVersionCacheKeys,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderSnapshotSource } from "./builtInProviderCatalog.ts";
import { runUnlessUpdating } from "./providerMaintenanceCommandCoordinator.ts";

export type ProviderMaintenanceActionKind = "update";

export class ProviderRegistry extends Context.Service<
  ProviderRegistry,
  {
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly preloadAdapter: (instanceId: ProviderInstanceId) => Effect.Effect<void>;

    readonly refresh: (
      provider?: ProviderDriverKind,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Unknown instance ids return the cached list without error. */
    readonly refreshInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Re-reads secret-backed environments first, so a fixed secret applies without a restart. */
    readonly reloadSecretsAndRefresh: (
      instanceId?: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /**
     * Rebuilds and re-checks enabled instances not yet found installed after the host environment
     * changed. Drivers copy the environment when built, so only a rebuild sees a later PATH.
     */
    readonly rebuildMissingAndRefresh: Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Rebuilds and refreshes only the instances that read a secret, with the value the caller just read. */
    readonly applySecretAndRefresh: (
      reference: SecretReference,
      value: string,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Runs each instance's `beforeUpdate` so nothing T3 keeps idle holds the binary being replaced. */
    readonly prepareUpdate: (instanceIds: ReadonlyArray<ProviderInstanceId>) => Effect.Effect<void>;

    /** Only refreshed instances can verify an update; the published list still includes every row. */
    readonly refreshAfterUpdate: (
      provider: ProviderDriverKind,
      selectedInstanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly refreshWorkspaceSnapshot: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      /** Directory the driver scans; the snapshot stays keyed by `cwd`. Defaults to `cwd`. */
      readonly scanCwd?: string;
      readonly fresh?: boolean;
      /** Skip providers whose scan finds only skills and commands. */
      readonly modelsOnly?: boolean;
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /**
     * Queues a rescan of `cwd` for every instance that already scanned it, for when T3 itself
     * changed its skills (a worktree setup script). Clients refetch when the result differs.
     */
    readonly rescanWorkspace: (cwd: string) => Effect.Effect<void>;

    /**
     * Modes the instance offers that cannot run in `scanCwd`. Empty for an unknown instance and
     * for a provider that reports none.
     */
    readonly runtimeModeLimits: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly scanCwd: string;
    }) => Effect.Effect<ReadonlyArray<ProviderRuntimeModeLimit>>;

    /**
     * Drop T3-owned model caches before an explicit model refresh. Pass the
     * target of the refresh that follows. Background and ordinary refreshes
     * keep their cache timers and must not call this.
     */
    readonly invalidateModelCaches: (input: {
      readonly instanceId?: ProviderInstanceId | undefined;
      readonly cwd?: string | undefined;
      readonly fresh?: boolean | undefined;
    }) => Effect.Effect<void>;

    /**
     * For an opened model picker: refetch a model manifest older than a few
     * minutes. When it changed, recheck latest CLI versions and probe providers.
     */
    readonly refreshModelCatalog: Effect.Effect<void>;

    /**
     * Refresh usage limits without login-shell PATH, maintenance, or full health probes.
     * `fresh` marks a user's refresh; see `ManagedServerProvider.refreshUsage`.
     */
    readonly refreshUsageLimits: (
      instanceId?: ProviderInstanceId,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<void>;

    readonly getProviderMaintenanceCapabilitiesForInstance: (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ProviderMaintenanceCapabilities>;

    readonly setProviderMaintenanceActionState: (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly action: ProviderMaintenanceActionKind;
      readonly state: ServerProviderUpdateState | null;
      readonly targetVersion?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;
  }
>()("t3/provider/ProviderRegistry") {}

const loadProviders = (
  providerSources: ReadonlyArray<ProviderSnapshotSource>,
): Effect.Effect<ReadonlyArray<ServerProvider>> =>
  Effect.forEach(
    providerSources,
    (providerSource) =>
      providerSource.getSnapshot.pipe(
        Effect.flatMap((snapshot) => correlateSnapshotWithSource(providerSource, snapshot)),
      ),
    {
      concurrency: "unbounded",
    },
  );

const makeManualProviderMaintenanceCapabilities = (provider: ProviderDriverKind) =>
  makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });

const hasModelCapabilities = (model: ServerProvider["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

/** A select that arrives without a default keeps the cached one while it is still offered. */
const retainSelectDefaults = (
  capabilities: ServerProvider["models"][number]["capabilities"],
  previous: ServerProvider["models"][number]["capabilities"],
): ServerProvider["models"][number]["capabilities"] => {
  if (!capabilities?.optionDescriptors || !previous?.optionDescriptors) return capabilities;
  let changed = false;
  const optionDescriptors = capabilities.optionDescriptors.map((descriptor) => {
    if (descriptor.type !== "select" || descriptor.currentValue !== undefined) return descriptor;
    const cached = previous.optionDescriptors?.find(
      (candidate) => candidate.id === descriptor.id && candidate.type === "select",
    );
    const currentValue = cached?.type === "select" ? cached.currentValue : undefined;
    if (
      currentValue === undefined ||
      !descriptor.options.some((option) => option.id === currentValue)
    ) {
      return descriptor;
    }
    changed = true;
    return { ...descriptor, currentValue };
  });
  return changed ? { ...capabilities, optionDescriptors } : capabilities;
};

const MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER = 16;

function dropProviderWorkspaceSnapshot(provider: ServerProvider, cwd: string): ServerProvider {
  return provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)
    ? {
        ...provider,
        workspaceSnapshots: provider.workspaceSnapshots.filter((snapshot) => snapshot.cwd !== cwd),
      }
    : provider;
}

export function upsertProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string,
  scopedSnapshot: ProviderWorkspaceSnapshot,
  fallbackCwd?: string,
): ServerProvider {
  // A scan of another directory has nothing a pending scan of this one may keep.
  const previousSnapshot = provider.workspaceSnapshots?.find(
    (snapshot) => snapshot.cwd === cwd && snapshot.fallbackCwd === fallbackCwd,
  );
  const optionDescriptors = scopedSnapshot.optionDescriptors ?? previousSnapshot?.optionDescriptors;
  const models = scopedSnapshot.workspaceModelsPending
    ? previousSnapshot?.models
    : scopedSnapshot.workspaceModels;
  const workspaceSnapshot = {
    cwd,
    ...(fallbackCwd === undefined ? {} : { fallbackCwd }),
    checkedAt: scopedSnapshot.checkedAt,
    slashCommands: scopedSnapshot.slashCommandsPending
      ? (previousSnapshot?.slashCommands ?? scopedSnapshot.slashCommands)
      : scopedSnapshot.slashCommands,
    ...(scopedSnapshot.slashCommandsPending ? { slashCommandsPending: true } : {}),
    skills: scopedSnapshot.skills,
    ...(optionDescriptors === undefined ? {} : { optionDescriptors }),
    ...(models === undefined ? {} : { models }),
    ...(scopedSnapshot.workspaceModelsPending ? { modelsPending: true } : {}),
  } satisfies NonNullable<ServerProvider["workspaceSnapshots"]>[number];
  return {
    ...provider,
    workspaceSnapshots: [
      ...(provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd !== cwd),
      workspaceSnapshot,
    ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER),
  };
}

const shouldRetainMissingProviderModels = (provider: ServerProvider): boolean => {
  if (provider.driver === ProviderDriverKind.make("pi")) {
    // Pi auth becomes known only after inventory discovery: empty means unauthenticated; failed/interactive discovery preserves unknown auth and cached models.
    return !(
      provider.installed &&
      (provider.status === "ready" || provider.status === "warning") &&
      provider.auth.status !== "unknown"
    );
  }

  if (provider.driver === ProviderDriverKind.make("acpRegistry")) {
    // Only completed ACP discovery provides nativeSessions and inventory; placeholder probes cannot establish auth for agents without sign-in.
    return !(
      provider.installed &&
      provider.status === "ready" &&
      provider.nativeSessions !== undefined
    );
  }

  if (provider.driver === ProviderDriverKind.make("kiro")) {
    // Kiro is ready once `whoami` confirms the account, even when `--list-models` failed and
    // the snapshot fell back to the built-in list.
    return true;
  }

  if (provider.driver === ProviderDriverKind.make("claudeAgent")) {
    // Claude Code keeps one gateway model cache per Claude home, for one base URL at a time, so a
    // ready probe can omit this instance's gateway models after another instance or a terminal
    // `claude` on a different gateway rewrote that cache.
    return provider.status !== "ready" || provider.modelsIncomplete === true;
  }

  const isAntigravity = provider.driver === ProviderDriverKind.make("antigravity");
  const isCodex = provider.driver === ProviderDriverKind.make("codex");
  const isOpenCode = provider.driver === ProviderDriverKind.make("opencode");
  if (!isAntigravity && !isCodex && !isOpenCode) {
    // Any other driver must report ready only after a completed model listing, or opt out above:
    // a ready list is authoritative, and warning/error probes keep the old models.
    return !(provider.installed && provider.status === "ready");
  }

  if (
    (isAntigravity || isCodex) &&
    (!provider.enabled || provider.auth.status === "unauthenticated")
  ) {
    return false;
  }

  // Antigravity's local health check does not authenticate or discover models.
  const isPendingAntigravityAuthentication =
    isAntigravity && provider.status === "warning" && provider.auth.status === "unknown";
  const isPendingInitialProbe =
    provider.enabled && !provider.installed && provider.status === "warning";
  // A cold OpenCode server can finish its probe as a warning before it lists any models.
  const isIncompleteInstalledProbe =
    provider.installed &&
    (provider.status === "error" || ((isCodex || isOpenCode) && provider.status === "warning"));
  return isPendingAntigravityAuthentication || isPendingInitialProbe || isIncompleteInstalledProbe;
};

const shouldRetainMissingOpenCodeMetadata = (provider: ServerProvider): boolean =>
  provider.driver === ProviderDriverKind.make("opencode") &&
  shouldRetainMissingProviderModels(provider);

const mergeProviderModels = (
  provider: ServerProvider,
  previousModels: ReadonlyArray<ServerProvider["models"][number]>,
  nextModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const shouldRetainMissingModels = shouldRetainMissingProviderModels(provider);
  const updateRequiredSlugs = new Set(provider.updateRequiredModels?.map((model) => model.slug));
  const unavailableSubProviders = new Set(
    provider.subProviders?.flatMap((subProvider) =>
      subProvider.unavailableReason === undefined ? [] : [subProvider.name],
    ),
  );
  const retainablePreviousModels = previousModels.filter(
    (model) =>
      !model.isCustom &&
      !updateRequiredSlugs.has(model.slug) &&
      !unavailableSubProviders.has(model.subProvider ?? ""),
  );

  if (shouldRetainMissingModels && nextModels.length === 0 && retainablePreviousModels.length > 0) {
    return retainablePreviousModels;
  }

  const previousBySlug = new Map(previousModels.map((model) => [model.slug, model] as const));
  // Copilot loads models and their options together, so a ready model without options has none.
  const optionsAreComplete =
    provider.driver === ProviderDriverKind.make("githubCopilot") && provider.status === "ready";
  const preserveDefault =
    nextModels.length > 0 && !nextModels.some((model) => model.isDefault === true);
  const mergedModels = nextModels.map((model) => {
    const previousModel = previousBySlug.get(model.slug);
    if (!previousModel) {
      return model;
    }
    const capabilities =
      !optionsAreComplete && !hasModelCapabilities(model) && hasModelCapabilities(previousModel)
        ? previousModel.capabilities
        : retainSelectDefaults(model.capabilities, previousModel.capabilities);
    const retainDefault = preserveDefault && previousModel.isDefault === true;
    if (capabilities === model.capabilities && !retainDefault) {
      return model;
    }
    const aliases = retainDefault
      ? [...new Set([...(model.aliases ?? []), ...(previousModel.aliases ?? [])])]
      : undefined;
    return {
      ...model,
      ...(capabilities === model.capabilities ? {} : { capabilities }),
      ...(retainDefault
        ? {
            isDefault: true,
            ...(aliases && aliases.length > 0 ? { aliases } : {}),
          }
        : {}),
    };
  });
  const nextSlugs = new Set(nextModels.map((model) => model.slug));
  return shouldRetainMissingModels
    ? [...mergedModels, ...retainablePreviousModels.filter((model) => !nextSlugs.has(model.slug))]
    : mergedModels;
};

/** Antigravity health checks only initialize; preserve previously verified Google auth across restarts. */
const carrySavedAntigravityAccount = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): Pick<ServerProvider, "auth" | "status"> | undefined => {
  const antigravity = ProviderDriverKind.make("antigravity");
  if (
    nextProvider.driver !== antigravity ||
    previousProvider.driver !== antigravity ||
    !nextProvider.enabled ||
    nextProvider.auth.status !== "unknown" ||
    previousProvider.auth.status !== "authenticated" ||
    (nextProvider.auth.type !== undefined &&
      nextProvider.auth.type !== previousProvider.auth.type) ||
    (!nextProvider.installed && nextProvider.status !== "warning")
  ) {
    return undefined;
  }
  const status =
    nextProvider.installed && nextProvider.status === "warning" ? "ready" : nextProvider.status;
  const auth = nextProvider.usageLimits
    ? { ...previousProvider.auth, email: nextProvider.auth.email }
    : previousProvider.auth;
  return { auth, status };
};

/** One failed check after a ready one is often transient, so its retained catalog stays offered. */
const retainsReadyCatalog = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
  status: ServerProvider["status"],
  models: ServerProvider["models"],
): boolean =>
  nextProvider.enabled &&
  nextProvider.installed &&
  (status === "error" || status === "warning") &&
  nextProvider.auth.status !== "unauthenticated" &&
  models.length > 0 &&
  (previousProvider.status === "ready" ||
    // Usage and metadata updates republish the same check.
    (previousProvider.modelsRetained === true &&
      previousProvider.checkedAt === nextProvider.checkedAt));

export const mergeProviderSnapshot = (
  previousProvider: ServerProvider | undefined,
  nextProvider: ServerProvider,
): ServerProvider => {
  if (
    !previousProvider ||
    previousProvider.availability === "unavailable" ||
    previousProvider.auth.subscriptionSharing !== nextProvider.auth.subscriptionSharing
  ) {
    return nextProvider;
  }
  const savedAccount = carrySavedAntigravityAccount(previousProvider, nextProvider);
  const { message: _uncheckedMessage, ...nextWithoutMessage } = nextProvider;
  const models = mergeProviderModels(nextProvider, previousProvider.models, nextProvider.models);
  // Folder catalogs were compared with the old machine catalog, so every folder rescans.
  const previousWorkspaceSnapshots = Equal.equals(models, previousProvider.models)
    ? previousProvider.workspaceSnapshots
    : previousProvider.workspaceSnapshots?.map((snapshot) => ({
        ...snapshot,
        modelsPending: true,
      }));
  const nextWorkspaceSnapshots = nextProvider.workspaceSnapshots;
  // A provider reports only folders its own sessions saw, so registry scans of other folders stay.
  const workspaceSnapshots =
    nextWorkspaceSnapshots === undefined ||
    !nextProvider.enabled ||
    nextProvider.auth.status === "unauthenticated" ||
    (!nextProvider.installed && nextProvider.status === "error")
      ? (nextWorkspaceSnapshots ?? previousWorkspaceSnapshots)
      : [
          ...(previousWorkspaceSnapshots ?? []).filter(
            ({ cwd }) => !nextWorkspaceSnapshots.some((snapshot) => snapshot.cwd === cwd),
          ),
          ...nextWorkspaceSnapshots,
        ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER);
  return {
    ...(savedAccount?.status === "ready" ? nextWithoutMessage : nextProvider),
    ...savedAccount,
    models,
    ...(retainsReadyCatalog(
      previousProvider,
      nextProvider,
      savedAccount?.status ?? nextProvider.status,
      models,
    )
      ? { modelsRetained: true }
      : {}),
    ...(workspaceSnapshots === undefined ? {} : { workspaceSnapshots }),
    ...(nextProvider.workspaceRescannedAt === undefined &&
    previousProvider.workspaceRescannedAt !== undefined
      ? { workspaceRescannedAt: previousProvider.workspaceRescannedAt }
      : {}),
    ...(shouldRetainMissingOpenCodeMetadata(nextProvider)
      ? {
          slashCommands:
            nextProvider.slashCommands.length === 0
              ? previousProvider.slashCommands
              : nextProvider.slashCommands,
          skills: nextProvider.skills.length === 0 ? previousProvider.skills : nextProvider.skills,
        }
      : {}),
  };
};

const haveProvidersChanged = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): boolean =>
  !Equal.equals(previousProviders, nextProviders) ||
  nextProviders.some(
    (provider, index) => usageProbeTime(provider) !== usageProbeTime(previousProviders[index]!),
  );

const correlateSnapshotWithSource = (
  source: ProviderSnapshotSource,
  snapshot: ServerProvider,
): Effect.Effect<ServerProvider> => {
  if (snapshot.instanceId !== source.instanceId) {
    return Effect.die(
      new Error(
        `Provider snapshot instance mismatch: source '${source.instanceId}' emitted '${snapshot.instanceId}'.`,
      ),
    );
  }
  if (snapshot.driver !== source.driverKind) {
    return Effect.die(
      new Error(
        `Provider snapshot driver mismatch for instance '${source.instanceId}': source '${source.driverKind}' emitted '${snapshot.driver}'.`,
      ),
    );
  }
  return Effect.succeed(snapshot);
};

const snapshotInstanceKey = (provider: ServerProvider): ProviderInstanceId => {
  return provider.instanceId;
};

// Rebuilt instances have new PubSubs; capture their fresh closures instead of a closed source.
const buildSnapshotSource = (instance: ProviderInstance): ProviderSnapshotSource => ({
  instanceId: instance.instanceId,
  driverKind: instance.driverKind,
  getSnapshot: instance.snapshot.getSnapshot,
  refresh: instance.snapshot.refresh,
  streamChanges: instance.snapshot.streamChanges,
});

export const layer = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // The gate sits below the instance registry, so the registry tells it which installation an
    // instance runs; only command installs replace files in place.
    const installationGate = yield* Effect.serviceOption(
      ProviderInstallationGate.ProviderInstallationGate,
    );
    if (Option.isSome(installationGate)) {
      yield* installationGate.value.setInstallationResolver((instanceId) =>
        instanceRegistry
          .getInstance(instanceId)
          .pipe(
            Effect.flatMap((instance) =>
              instance
                ? instance.snapshot
                    .resolveMaintenance()
                    .pipe(Effect.map(ProviderInstallationGate.launchedInstallation))
                : Effect.succeed(null),
            ),
          ),
      );
    }
    const instanceRegistryMutator =
      yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
    const manifestService = yield* ModelManifest.ModelManifest;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const updateChecksEnabled = (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
      Effect.map((settings) => settings.enableProviderUpdateChecks),
      Effect.orElseSucceed(() => false),
    );
    const serviceScope = yield* Effect.scope;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerProvider>>(),
      PubSub.shutdown,
    );

    const readHydratedCacheForInstance = Effect.fn("ProviderRegistry.readHydratedCacheForInstance")(
      function* (input: {
        readonly source: ProviderSnapshotSource;
        readonly fallbackProvider: ServerProvider;
        readonly awaitingFirstCheck: boolean;
      }): Effect.fn.Return<ServerProvider | undefined> {
        const filePath = yield* resolveProviderStatusCachePath({
          cacheDir: config.providerStatusCacheDir,
          instanceId: input.source.instanceId,
        }).pipe(Effect.provideService(Path.Path, path));
        // A completed check is seeded by the upsert that follows, which persists it.
        const placeholder = input.awaitingFirstCheck ? input.fallbackProvider : undefined;
        return yield* readProviderStatusCache(filePath).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.flatMap((cachedProvider) => {
            if (cachedProvider === undefined) {
              return Effect.succeed(placeholder);
            }
            const correlation = {
              cachedProvider,
              fallbackProvider: input.fallbackProvider,
            } as const;
            if (!isCachedProviderCorrelated(correlation)) {
              return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                path: filePath,
                instanceId: input.source.instanceId,
                cachedInstanceId: cachedProvider.instanceId ?? null,
                driver: input.source.driverKind,
                cachedDriver: cachedProvider.driver ?? null,
              }).pipe(Effect.as(placeholder));
            }
            return Effect.succeed(hydrateCachedProvider(correlation));
          }),
        );
      },
    );

    const bootInstances = yield* instanceRegistry.listInstances;
    const bootSources = bootInstances.map(buildSnapshotSource);
    const fallbackProviders = yield* loadProviders(bootSources);
    const fallbackByInstance = new Map<ProviderInstanceId, ServerProvider>();
    for (let index = 0; index < fallbackProviders.length; index++) {
      const provider = fallbackProviders[index];
      const source = bootSources[index];
      if (provider === undefined || source === undefined) {
        continue;
      }
      fallbackByInstance.set(source.instanceId, provider);
    }
    const hydratedInstances = new WeakSet<ProviderInstance>(bootInstances);
    // Read after the snapshots: a snapshot read as awaiting is the pre-check placeholder.
    const awaitingInitialCheckInstances = new WeakSet<ProviderInstance>();
    // Tracks rows still holding an unconfirmed hydrated seed so a mid-sync replacement keeps first-check protection.
    const hydratedSeedInstanceIds = new Set<ProviderInstanceId>();
    for (const instance of bootInstances) {
      if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) {
        awaitingInitialCheckInstances.add(instance);
        hydratedSeedInstanceIds.add(instance.instanceId);
      }
    }

    const bootProviders = yield* Effect.forEach(
      bootSources,
      (source, index) => {
        const fallbackProvider = fallbackByInstance.get(source.instanceId);
        if (fallbackProvider === undefined) {
          return Effect.undefined;
        }
        return readHydratedCacheForInstance({
          source,
          fallbackProvider,
          awaitingFirstCheck: awaitingInitialCheckInstances.has(bootInstances[index]!),
        });
      },
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((providers) =>
        orderProviderSnapshots(
          providers.filter((provider): provider is ServerProvider => provider !== undefined),
        ),
      ),
    );
    const initialManifest = yield* manifestService.current;
    const classifyCompatibility = (
      provider: ServerProvider,
      manifest: ModelManifest.ModelManifestData,
    ) =>
      applyProviderCompatibility(
        provider,
        manifest.compatibility,
        ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
      );
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      bootProviders.map((provider) => classifyCompatibility(provider, initialManifest)),
    );
    const workspaceRefreshesRef = yield* Ref.make<
      ReadonlyMap<ProviderInstance, ReadonlyMap<string, Deferred.Deferred<void>>>
    >(new Map());
    const workspaceRescans = yield* Queue.unbounded<{
      readonly instance: ProviderInstance;
      readonly cwd: string;
    }>();
    // Mutable so a provider commit can read and clear it in the same synchronous step.
    const maintenanceActionStatesRef = MutableRef.make<
      ReadonlyMap<
        ProviderInstanceId,
        { readonly update?: ServerProviderUpdateState; readonly targetVersion?: string | undefined }
      >
    >(new Map());

    const liveSubsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderInstance>>(
      new Map(),
    );
    const syncSemaphore = yield* Semaphore.make(1);

    // The row each instance's cache file should end up with, set in commit order.
    const latestToPersist = new Map<ProviderInstanceId, ServerProvider>();
    const persistProvider = Effect.fn("ProviderRegistry.persistProvider")(function* (
      provider: ServerProvider,
    ): Effect.fn.Return<void> {
      const key = snapshotInstanceKey(provider);
      const filePath = yield* resolveProviderStatusCachePath({
        cacheDir: config.providerStatusCacheDir,
        instanceId: key,
      }).pipe(Effect.provideService(Path.Path, path));
      const {
        workspaceSnapshots: _workspaceSnapshots,
        workspaceRescannedAt: _workspaceRescannedAt,
        ...machineProvider
      } = provider;
      yield* writeProviderStatusCache({ filePath, provider: machineProvider }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.tapError(Effect.logError),
        Effect.ignore,
      );
      // Writes can overlap, so this older one may have just replaced a newer commit's file.
      const latest = latestToPersist.get(key);
      if (latest !== undefined && latest !== provider) yield* persistProvider(latest);
    });

    const applyProviderUpdateState = (provider: ServerProvider): ServerProvider => {
      const updateState = MutableRef.get(maintenanceActionStatesRef).get(
        provider.instanceId,
      )?.update;
      if (!updateState) {
        const { updateState: _updateState, ...providerWithoutUpdateState } = provider;
        return providerWithoutUpdateState;
      }
      return {
        ...provider,
        updateState,
      };
    };

    // Latest-version status cannot resolve a failed recommended-version install.
    const clearResolvedUpdateState = (provider: ServerProvider) => {
      if (provider.versionAdvisory?.status !== "current") return;
      const previous = MutableRef.get(maintenanceActionStatesRef);
      const action = previous.get(provider.instanceId);
      if (
        action?.targetVersion !== undefined ||
        (action?.update?.status !== "unchanged" && action?.update?.status !== "failed")
      ) {
        return;
      }
      const next = new Map(previous);
      next.delete(provider.instanceId);
      MutableRef.set(maintenanceActionStatesRef, next);
    };

    // Orders an instance's snapshots by arrival; `checkedAt` cannot, because the clock can move back.
    type SnapshotSource = { readonly instance: ProviderInstance; readonly seq: number };
    let lastSnapshotSeq = 0;
    const committedSnapshotSeqs = new WeakMap<ProviderInstance, number>();
    const nextSnapshotSource = (instance: ProviderInstance): SnapshotSource => ({
      instance,
      seq: ++lastSnapshotSeq,
    });
    // Stamped before the read, so a snapshot streamed in meanwhile counts as newer.
    const readInstanceSnapshot = (instance: ProviderInstance) =>
      Effect.suspend(() => {
        const source = nextSnapshotSource(instance);
        return instance.snapshot.getSnapshot.pipe(Effect.map((provider) => ({ provider, source })));
      });

    const upsertProviders = Effect.fn("upsertProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
        readonly hydratedSeed?: boolean;
        readonly source?: SnapshotSource;
      },
    ) {
      const manifest = yield* manifestService.current;
      const { changed, providers, providersToPersist } = yield* Ref.modify(
        providersRef,
        (previousProviders) => {
          const source = options?.source;
          if (source !== undefined) {
            if (source.seq < (committedSnapshotSeqs.get(source.instance) ?? 0)) {
              const providersToPersist: Array<ServerProvider> = [];
              return [
                { changed: false, providers: previousProviders, providersToPersist },
                previousProviders,
              ];
            }
            committedSnapshotSeqs.set(source.instance, source.seq);
            nextProviders.forEach(clearResolvedUpdateState);
          }
          const mergedProviders = new Map(
            previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
          );
          const updatedKeys = new Set<ProviderInstanceId>();

          for (const rawProvider of nextProviders) {
            const provider = applyProviderUpdateState(rawProvider);
            const key = snapshotInstanceKey(provider);
            updatedKeys.add(key);
            if (options?.hydratedSeed === true) {
              hydratedSeedInstanceIds.add(key);
            } else {
              hydratedSeedInstanceIds.delete(key);
            }
            mergedProviders.set(
              key,
              options?.replace === true
                ? provider
                : mergeProviderSnapshot(mergedProviders.get(key), provider),
            );
          }

          const providers = orderProviderSnapshots(
            [...mergedProviders.values()].map((provider) =>
              classifyCompatibility(provider, manifest),
            ),
          );
          const changed = haveProvidersChanged(previousProviders, providers);
          const providersToPersist =
            changed && options?.persist !== false
              ? providers.filter((provider) => updatedKeys.has(snapshotInstanceKey(provider)))
              : [];
          for (const provider of providersToPersist) {
            latestToPersist.set(snapshotInstanceKey(provider), provider);
          }
          return [{ changed, providers, providersToPersist }, providers];
        },
      );

      if (changed) {
        yield* Effect.forEach(providersToPersist, persistProvider, {
          concurrency: "unbounded",
          discard: true,
        });
        if (options?.publish !== false) {
          // A newer upsert may have committed and published during the cache write; never republish an older array.
          yield* PubSub.publish(changesPubSub, yield* Ref.get(providersRef));
        }
      }

      return providers;
    });

    const compatibilityRefreshRunning = yield* Ref.make(false);
    // Reclassify the current model after fetch; republishing the old probe could overwrite newer health results.
    const refreshCompatibility = Effect.gen(function* () {
      if (!(yield* Ref.getAndSet(compatibilityRefreshRunning, true))) {
        yield* manifestService.refresh.pipe(
          Effect.andThen(upsertProviders([], { persist: false })),
          Effect.ensuring(Ref.set(compatibilityRefreshRunning, false)),
          Effect.forkIn(serviceScope),
        );
      }
    });
    const syncProvider = Effect.fn("syncProvider")(function* (
      provider: ServerProvider,
      source: SnapshotSource,
    ) {
      const providers = yield* upsertProviders([provider], { source });
      yield* refreshCompatibility;
      return providers;
    });

    const setProviderMaintenanceActionState = Effect.fn("setProviderMaintenanceActionState")(
      function* (input: {
        readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
        readonly action: "update";
        readonly state: ServerProviderUpdateState | null;
        readonly targetVersion?: string | undefined;
      }) {
        const targetIds = new Set(input.instanceIds);
        if (targetIds.size === 0) {
          return yield* Ref.get(providersRef);
        }
        MutableRef.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of targetIds) {
            if (input.state === null || input.state.status === "idle") {
              next.delete(instanceId);
            } else {
              next.set(instanceId, { update: input.state, targetVersion: input.targetVersion });
            }
          }
          return next;
        });

        const [previousProviders, providers] = yield* Ref.modify(providersRef, (prev) => {
          const next = prev.map((candidate) =>
            targetIds.has(candidate.instanceId) ? applyProviderUpdateState(candidate) : candidate,
          );
          return [[prev, next] as const, next];
        });
        if (haveProvidersChanged(previousProviders, providers)) {
          yield* PubSub.publish(changesPubSub, yield* Ref.get(providersRef));
        }
        return providers;
      },
    );

    const isCurrentInstance = (instance: ProviderInstance) =>
      instanceRegistry
        .getInstance(instance.instanceId)
        .pipe(Effect.map((current) => current === instance));

    const refreshOneSource = Effect.fn("refreshOneSource")(function* (instance: ProviderInstance) {
      const providerSource = buildSnapshotSource(instance);
      // Enrichment can publish a newer snapshot before refresh returns its pre-enrichment probe.
      const probe = yield* providerSource.refresh.pipe(
        Effect.andThen(readInstanceSnapshot(instance)),
        Effect.exit,
      );
      // Settings can replace or remove the instance mid-probe; its late result or failure is stale.
      if (!(yield* isCurrentInstance(instance))) {
        return yield* Ref.get(providersRef);
      }
      const { provider, source } = yield* probe;
      return yield* correlateSnapshotWithSource(providerSource, provider).pipe(
        Effect.flatMap((next) => syncProvider(next, source)),
      );
    });

    type RefreshAllCompletion = Deferred.Deferred<ReadonlyArray<ServerProvider>>;
    // A refresh is how a user asks T3 to see a CLI installed since launch; a burst shares one probe.
    // Drivers copy the environment when built, so instances still missing their CLI are rebuilt
    // on the new PATH. They cannot have live sessions, and installed ones keep theirs.
    // Compared with the last PATH seen here, since other features re-read the login shell too.
    const hostEnvironment = yield* HostProcess.Environment;
    const readHostPath = () => hostEnvironment.PATH ?? hostEnvironment.Path ?? hostEnvironment.path;
    const lastHostPathRef = yield* Ref.make(readHostPath());
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const refreshHostPath = yield* refreshWindowsPath().pipe(
      Effect.andThen(refreshPathFromLoginShell()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.andThen(
        Effect.suspend(() => {
          const path = readHostPath();
          return Ref.getAndSet(lastHostPathRef, path).pipe(Effect.map((last) => last !== path));
        }),
      ),
      Effect.flatMap((changed) =>
        changed
          ? Ref.get(providersRef).pipe(
              Effect.flatMap((providers) =>
                instanceRegistryMutator.rebuild(
                  providers
                    .filter((provider) => provider.enabled && !provider.installed)
                    .map((provider) => provider.instanceId),
                ),
              ),
            )
          : Effect.void,
      ),
      Effect.cachedWithTTL(Duration.seconds(10)),
    );
    const cacheGenerationRef = yield* Ref.make(0);
    const refreshAllInFlightRef = yield* Ref.make<
      Option.Option<{ readonly completion: RefreshAllCompletion; readonly generation: number }>
    >(Option.none());

    // What the last full pass could see; a later manifest fetch does not reach providers by itself.
    const probedManifestUpdatedAt = yield* Ref.make(initialManifest.updatedAt);

    const refreshAll = Effect.fn("refreshAll")(function* () {
      yield* refreshHostPath;
      const targetGeneration = yield* Ref.get(cacheGenerationRef);
      while (true) {
        const currentGeneration = yield* Ref.get(cacheGenerationRef);
        const claimed = yield* Ref.modify(
          refreshAllInFlightRef,
          (
            inFlight,
          ): readonly [
            {
              readonly kind: "owner" | "join" | "wait-stale";
              readonly completion: RefreshAllCompletion;
            },
            Option.Option<{
              readonly completion: RefreshAllCompletion;
              readonly generation: number;
            }>,
          ] => {
            if (Option.isSome(inFlight)) {
              return [
                {
                  kind: inFlight.value.generation >= targetGeneration ? "join" : "wait-stale",
                  completion: inFlight.value.completion,
                },
                inFlight,
              ];
            }
            const completion = Deferred.makeUnsafe<ReadonlyArray<ServerProvider>>();
            return [
              { kind: "owner", completion },
              Option.some({ completion, generation: currentGeneration }),
            ];
          },
        );
        if (claimed.kind === "wait-stale") {
          // A pass started before `invalidateModelCaches` may have already read stale caches.
          // Wait for it to finish, then start or join a fresh pass for `targetGeneration`.
          yield* Deferred.await(claimed.completion).pipe(Effect.catchDefect(() => Effect.void));
          continue;
        }
        if (claimed.kind === "owner") {
          // Detach shared passes so the first caller's interruption cannot cancel other callers' work.
          // Syncing first keeps a refresh right after a rebuild from probing the replaced instance.
          yield* manifestService.current.pipe(
            Effect.flatMap(({ updatedAt }) =>
              syncLiveSourcesAndContinue.pipe(
                Effect.andThen(Ref.get(liveSubsRef)),
                Effect.flatMap((instances) =>
                  Effect.forEach(instances.values(), (instance) => refreshOneSource(instance), {
                    concurrency: "unbounded",
                    discard: true,
                  }),
                ),
                Effect.andThen(Ref.get(providersRef)),
                Effect.tap(() => Ref.set(probedManifestUpdatedAt, updatedAt)),
              ),
            ),
            Effect.onExit((exit) =>
              Ref.update(refreshAllInFlightRef, (current) =>
                Option.isSome(current) && current.value.completion === claimed.completion
                  ? Option.none()
                  : current,
              ).pipe(Effect.andThen(Deferred.done(claimed.completion, exit))),
            ),
            Effect.forkDetach,
          );
        }
        return yield* Deferred.await(claimed.completion);
      }
    });

    const refresh = Effect.fn("refresh")(function* (provider?: ProviderDriverKind) {
      if (provider === undefined) {
        return yield* refreshAll();
      }
      return yield* refreshInstance(defaultInstanceIdForDriver(provider));
    });

    const refreshInstance = Effect.fn("refreshInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      yield* refreshHostPath;
      yield* syncLiveSourcesAndContinue;
      const instance = (yield* Ref.get(liveSubsRef)).get(instanceId);
      if (!instance) {
        return yield* Ref.get(providersRef);
      }
      return yield* refreshOneSource(instance);
    });

    const reloadSecretsAndRefresh = Effect.fn("reloadSecretsAndRefresh")(function* (
      instanceId?: ProviderInstanceId,
    ) {
      yield* instanceRegistryMutator.reloadSecrets(instanceId);
      return yield* instanceId === undefined ? refresh() : refreshInstance(instanceId);
    });

    // Only instances whose CLI was not found are rebuilt; installed ones may have live sessions.
    const rebuildMissingAndRefresh = Effect.fn("rebuildMissingAndRefresh")(function* () {
      const instances = yield* instanceRegistry.listInstances;
      yield* refresh().pipe(Effect.catchCause(recoverRefreshFailure));
      const missing = yield* Effect.filter(instances, (instance) =>
        Effect.gen(function* () {
          // ACP also reports installed:false for setup states unrelated to executable discovery.
          if (
            !instance.enabled ||
            instance.driverKind === "acpRegistry" ||
            !(yield* isCurrentInstance(instance))
          )
            return false;
          const snapshot = yield* instance.snapshot.getSnapshot;
          return !snapshot.installed;
        }),
      );
      if (missing.length === 0) return yield* Ref.get(providersRef);
      yield* instanceRegistryMutator.rebuild(missing.map((instance) => instance.instanceId));
      // A shared pass already in flight may hold the retired instances, so probe each rebuilt one.
      yield* Effect.forEach(
        missing,
        (instance) =>
          refreshInstance(instance.instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
        { concurrency: "unbounded", discard: true },
      );
      return yield* Ref.get(providersRef);
    });

    const applySecretAndRefresh = Effect.fn("applySecretAndRefresh")(function* (
      reference: SecretReference,
      value: string,
    ) {
      const instanceIds = yield* instanceRegistryMutator.applySecret(reference, value);
      yield* Effect.forEach(instanceIds, refreshInstance, { discard: true });
      return yield* Ref.get(providersRef);
    });

    const prepareUpdate = Effect.fn("prepareUpdate")(function* (
      instanceIds: ReadonlyArray<ProviderInstanceId>,
    ) {
      yield* Effect.forEach(
        instanceIds,
        (instanceId) =>
          instanceRegistry
            .getInstance(instanceId)
            .pipe(Effect.flatMap((instance) => instance?.beforeUpdate ?? Effect.void)),
        { concurrency: "unbounded", discard: true },
      );
    });

    const refreshAfterUpdate = Effect.fn("refreshAfterUpdate")(function* (
      provider: ProviderDriverKind,
      selectedInstanceId: ProviderInstanceId,
    ) {
      yield* manifestService.forceRefresh;
      const instances = (yield* instanceRegistry.listInstances).filter(
        (instance) =>
          instance.driverKind === provider &&
          (instance.enabled || instance.instanceId === selectedInstanceId),
      );
      const failedInstances = new Set<ProviderInstanceId>();
      const recoverInstanceFailure = Effect.fn("recoverPostUpdateRefreshFailure")(function* (
        instanceId: ProviderInstanceId,
        cause: Cause.Cause<unknown>,
      ) {
        if (Cause.hasInterruptsOnly(cause)) {
          return yield* Effect.interrupt;
        }
        yield* Effect.logError("provider post-update refresh failed", {
          instanceId,
          cause: Cause.pretty(cause),
        });
        failedInstances.add(instanceId);
        // A cached ready snapshot cannot verify a successful update.
        return yield* updateProviders((providers) =>
          providers.map((candidate) =>
            candidate.instanceId === instanceId
              ? { ...candidate, status: "error", message: "Provider refresh failed after update." }
              : candidate,
          ),
        );
      });
      // Instances can share the replaced service, so none may invalidate before it restarts.
      const selectedInstance = instances.find(
        (instance) => instance.instanceId === selectedInstanceId,
      );
      if (selectedInstance?.afterUpdate !== undefined) {
        // The probe below reports what is running, so a failed hook needs no status of its own.
        yield* selectedInstance.afterUpdate.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logError("provider post-update hook failed", {
                  instanceId: selectedInstance.instanceId,
                  cause: Cause.pretty(cause),
                }),
          ),
        );
      }
      // Accounts can share an installation, but discovery must use each
      // instance's own executable, environment, and credentials.
      yield* Effect.forEach(
        instances,
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            const maintenance = yield* instance.snapshot.resolveMaintenance({ fresh: true });
            yield* Effect.forEach(
              latestProviderVersionCacheKeys(maintenance),
              latestVersions.invalidate,
              { discard: true },
            );
          }).pipe(Effect.catchCause((cause) => recoverInstanceFailure(instance.instanceId, cause))),
        { concurrency: "unbounded", discard: true },
      );
      yield* Effect.forEach(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        (instance) =>
          refreshOneSource(instance).pipe(
            Effect.catchCause((cause) => recoverInstanceFailure(instance.instanceId, cause)),
          ),
        { concurrency: "unbounded", discard: true },
      );
      // A replaced instance's cached row did not come from this pass's probe.
      const refreshedInstances = yield* Effect.filter(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        isCurrentInstance,
      );
      const refreshedInstanceIds = new Set(
        refreshedInstances.map((instance) => instance.instanceId),
      );
      return (yield* Ref.get(providersRef)).filter((candidate) =>
        refreshedInstanceIds.has(candidate.instanceId),
      );
    });

    const getProviderMaintenanceCapabilitiesForInstance = Effect.fn(
      "getProviderMaintenanceCapabilitiesForInstance",
    )(function* (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) {
      // liveSubsRef trails reconciliation and could run a retired instance's command; read the registry.
      const instance = yield* instanceRegistry.getInstance(instanceId);
      if (!instance || instance.driverKind !== provider) {
        return makeManualProviderMaintenanceCapabilities(provider);
      }
      return yield* instance.snapshot.resolveMaintenance(options);
    });

    const syncLiveSources = syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* instanceRegistry.listInstances;
        const rawUnavailableProviders = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<ProviderInstanceId, ProviderInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        const unavailableProviders = rawUnavailableProviders.filter(
          (provider) => !nextByInstance.has(snapshotInstanceKey(provider)),
        );
        const knownInstanceIds = new Set<ProviderInstanceId>(nextByInstance.keys());
        for (const provider of unavailableProviders) {
          knownInstanceIds.add(snapshotInstanceKey(provider));
        }
        const previousSubs = yield* Ref.get(liveSubsRef);

        const carriedOver = new Map<ProviderInstanceId, ProviderInstance>();
        for (const [instanceId, previousInstance] of previousSubs) {
          const nextInstance = nextByInstance.get(instanceId);
          if (nextInstance !== undefined && nextInstance === previousInstance) {
            carriedOver.set(instanceId, previousInstance);
          }
        }

        const newlyAdded: Array<readonly [ProviderInstanceId, ProviderInstance]> = [];
        for (const [instanceId, instance] of nextByInstance) {
          if (carriedOver.has(instanceId)) {
            continue;
          }
          newlyAdded.push([instanceId, instance] as const);
        }

        const rebuiltInstanceIds = new Set(
          newlyAdded
            .map(([instanceId]) => instanceId)
            .filter((instanceId) => previousSubs.has(instanceId)),
        );
        if (rebuiltInstanceIds.size > 0) {
          const [previousProviders, providers] = yield* Ref.modify(
            providersRef,
            (previousProviders) => {
              const providers = previousProviders.map((provider) => {
                if (!rebuiltInstanceIds.has(provider.instanceId)) return provider;
                const { workspaceSnapshots: _workspaceSnapshots, ...machineSnapshot } = provider;
                return machineSnapshot;
              });
              return [[previousProviders, providers] as const, providers];
            },
          );
          if (haveProvidersChanged(previousProviders, providers)) {
            yield* PubSub.publish(changesPubSub, providers);
          }
        }

        // Hydrate on-disk cache before subscribing/syncing instances becoming live for the first
        // time or recovering from an unavailable placeholder (deferred startup secrets, unlocked vaults).
        const currentByInstance = new Map(
          (yield* Ref.get(providersRef)).map(
            (provider) => [snapshotInstanceKey(provider), provider] as const,
          ),
        );
        const unhydratedNewlyAdded = newlyAdded.filter(([instanceId, instance]) => {
          if (hydratedInstances.has(instance)) {
            return false;
          }
          const existing = currentByInstance.get(instanceId);
          return (
            existing === undefined ||
            existing.availability === "unavailable" ||
            hydratedSeedInstanceIds.has(instanceId)
          );
        });
        let unpublishedSeededByInstance:
          | ReadonlyMap<ProviderInstanceId, ServerProvider>
          | undefined;
        if (unhydratedNewlyAdded.length > 0) {
          const hydratedAwaitingSeeds: Array<readonly [ProviderInstance, ServerProvider]> = [];
          const hydratedCompletedSeeds: Array<readonly [ProviderInstance, ServerProvider]> = [];
          yield* Effect.forEach(
            unhydratedNewlyAdded,
            ([, instance]) =>
              Effect.gen(function* () {
                const source = buildSnapshotSource(instance);
                const fallbackProvider = yield* source.getSnapshot.pipe(
                  Effect.flatMap((snapshot) => correlateSnapshotWithSource(source, snapshot)),
                );
                // Read after getSnapshot: a snapshot read as awaiting is the pre-check placeholder.
                const awaitingFirstCheck = yield* (
                  instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)
                );
                const hydrated = yield* readHydratedCacheForInstance({
                  source,
                  fallbackProvider,
                  awaitingFirstCheck,
                });
                if (!(yield* isCurrentInstance(instance))) return;
                hydratedInstances.add(instance);
                if (awaitingFirstCheck) {
                  awaitingInitialCheckInstances.add(instance);
                  if (hydrated !== undefined) {
                    hydratedAwaitingSeeds.push([instance, hydrated] as const);
                  }
                } else if (hydrated !== undefined) {
                  hydratedCompletedSeeds.push([instance, hydrated] as const);
                }
              }).pipe(Effect.ignoreCause({ log: true })),
            { concurrency: "unbounded", discard: true },
          );
          const currentAwaitingSeeds = (yield* Effect.filter(hydratedAwaitingSeeds, ([instance]) =>
            isCurrentInstance(instance),
          )).map(([, provider]) => provider);
          if (currentAwaitingSeeds.length > 0) {
            yield* upsertProviders(currentAwaitingSeeds, {
              persist: false,
              replace: true,
              publish: true,
              hydratedSeed: true,
            });
          }
          const currentCompletedSeeds = (yield* Effect.filter(
            hydratedCompletedSeeds,
            ([instance]) => isCurrentInstance(instance),
          )).map(([, provider]) => provider);
          if (currentCompletedSeeds.length > 0) {
            const seededProviders = yield* upsertProviders(currentCompletedSeeds, {
              persist: false,
              replace: true,
              publish: false,
              hydratedSeed: true,
            });
            const completedSeedIds = new Set(currentCompletedSeeds.map(snapshotInstanceKey));
            unpublishedSeededByInstance = new Map(
              seededProviders
                .filter((provider) => completedSeedIds.has(snapshotInstanceKey(provider)))
                .map((provider) => [snapshotInstanceKey(provider), provider] as const),
            );
          }
        }

        const activeNewlyAdded: Array<readonly [ProviderInstanceId, ProviderInstance]> = [];
        // Subscribe before reading so a probe completing mid-sync is observed by at least one path.
        for (const entry of newlyAdded) {
          const [, instance] = entry;
          if (!(yield* isCurrentInstance(instance))) continue;
          activeNewlyAdded.push(entry);
          const source = buildSnapshotSource(instance);
          // Stamped on arrival: a slow cache write holds up the consumer, not the order.
          const updates = yield* source.streamChanges.pipe(
            Stream.map((provider) => ({ provider, source: nextSnapshotSource(instance) })),
            Stream.toQueue({ capacity: "unbounded" }),
          );
          // A replaced instance stays open while its sessions drain; its snapshots are stale.
          yield* Stream.runForEach(Stream.fromQueue(updates), (update) =>
            Effect.gen(function* () {
              if (!(yield* isCurrentInstance(instance))) return;
              yield* correlateSnapshotWithSource(source, update.provider).pipe(
                Effect.flatMap((next) => syncProvider(next, update.source)),
              );
            }),
          ).pipe(Effect.forkScoped);
          if (instance.workspaceRescans) {
            yield* Stream.runForEach(instance.workspaceRescans, (cwd) =>
              Queue.offer(workspaceRescans, { instance, cwd }),
            ).pipe(Effect.forkScoped);
          }
        }
        yield* Effect.yieldNow;

        yield* Effect.forEach(
          activeNewlyAdded,
          ([, instance]) =>
            Effect.gen(function* () {
              // Keep hydrated status until this instance's first check publishes a result.
              // Checked after subscribing so a check finishing now still arrives on streamChanges.
              if (
                awaitingInitialCheckInstances.has(instance) &&
                (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false))
              ) {
                return yield* refreshCompatibility;
              }
              const { provider, source } = yield* readInstanceSnapshot(instance);
              if (!(yield* isCurrentInstance(instance))) return;
              yield* correlateSnapshotWithSource(buildSnapshotSource(instance), provider).pipe(
                Effect.flatMap((next) => syncProvider(next, source)),
              );
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        if (unpublishedSeededByInstance !== undefined) {
          const currentProviders = yield* Ref.get(providersRef);
          const stillUnpublished = currentProviders.some((provider) => {
            const seeded = unpublishedSeededByInstance.get(snapshotInstanceKey(provider));
            return seeded !== undefined && Equal.equals(provider, seeded);
          });
          if (stillUnpublished) {
            yield* PubSub.publish(changesPubSub, currentProviders);
          }
        }
        // A rename or a usage access answer keeps the instance live, so it only arrives from a fresh read.
        const published = new Map(
          (yield* Ref.get(providersRef)).map((provider) => [provider.instanceId, provider]),
        );
        yield* Effect.forEach(
          carriedOver.values(),
          (instance) =>
            Effect.gen(function* () {
              // Its first check publishes the new label anyway; the placeholder must not replace the cache.
              if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) return;
              const { provider, source } = yield* readInstanceSnapshot(instance);
              const previous = published.get(instance.instanceId);
              if (
                previous?.displayName !== provider.displayName ||
                previous?.accentColor !== provider.accentColor ||
                previous?.usageLimits?.usageAccessDenied !== provider.usageLimits?.usageAccessDenied
              ) {
                yield* syncProvider(provider, source);
              }
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        yield* upsertProviders(unavailableProviders, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of activeNewlyAdded) {
          if (yield* isCurrentInstance(instance)) {
            nextSubs.set(instanceId, instance);
          }
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        const [previousProviders, providers] = yield* Ref.modify(
          providersRef,
          (previousProviders) => {
            const providers = orderProviderSnapshots(
              previousProviders.filter((provider) =>
                knownInstanceIds.has(snapshotInstanceKey(provider)),
              ),
            );
            return [[previousProviders, providers] as const, providers];
          },
        );
        if (haveProvidersChanged(previousProviders, providers)) {
          yield* PubSub.publish(changesPubSub, providers);
        }
        for (const instanceId of hydratedSeedInstanceIds) {
          if (!knownInstanceIds.has(instanceId)) {
            hydratedSeedInstanceIds.delete(instanceId);
          }
        }
        MutableRef.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!knownInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          return next;
        });
      }),
    );
    const syncLiveSourcesAndContinue = syncLiveSources.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logError(
          "provider registry instance sync failed; keeping subscription alive",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
      Scope.provide(serviceScope),
    );

    yield* upsertProviders(
      fallbackProviders.filter(
        (_, index) => !awaitingInitialCheckInstances.has(bootInstances[index]!),
      ),
      { publish: false },
    );
    const instanceChanges = yield* instanceRegistry.subscribeChanges;
    yield* syncLiveSources;
    yield* Stream.runForEach(
      Stream.fromSubscription(instanceChanges),
      () => syncLiveSourcesAndContinue,
    ).pipe(Effect.forkScoped);

    const recoverRefreshFailure = Effect.fn("recoverRefreshFailure")(function* (
      cause: Cause.Cause<unknown>,
    ) {
      if (Cause.hasInterruptsOnly(cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logError("provider registry refresh failed; preserving cached providers", {
        cause: Cause.pretty(cause),
      });
      return yield* Ref.get(providersRef);
    });

    const updateProviders = (
      update: (providers: ReadonlyArray<ServerProvider>) => ReadonlyArray<ServerProvider>,
    ) =>
      Ref.modify(providersRef, (currentProviders) => {
        const nextProviders = update(currentProviders);
        return [[currentProviders, nextProviders] as const, nextProviders];
      }).pipe(
        Effect.tap(([previousProviders, nextProviders]) =>
          haveProvidersChanged(previousProviders, nextProviders)
            ? PubSub.publish(changesPubSub, nextProviders)
            : Effect.void,
        ),
        Effect.map(([, nextProviders]) => nextProviders),
      );

    interface WorkspaceSnapshotRefresh {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      readonly scanCwd?: string;
      readonly fresh?: boolean;
      readonly modelsOnly?: boolean;
      // Set by an instance's own report that its workspace skills changed.
      readonly rescan?: ProviderInstance;
    }
    const scanWorkspaceSnapshot = (
      input: WorkspaceSnapshotRefresh,
    ): Effect.Effect<ReadonlyArray<ServerProvider>, ProviderDriverError> =>
      refreshWorkspaceSnapshot(input);
    const refreshWorkspaceSnapshot = Effect.fn("refreshWorkspaceSnapshot")(function* (
      input: WorkspaceSnapshotRefresh,
    ) {
      const workspaceSnapshotOf = (candidate: ServerProvider | undefined) =>
        candidate?.workspaceSnapshots?.find((s) => s.cwd === input.cwd);
      const scanCwd = input.scanCwd ?? input.cwd;
      const fallbackCwd = scanCwd === input.cwd ? undefined : scanCwd;
      // What clients saw before the awaited scan, which may already have published the change.
      const heldBeforeWait = input.rescan
        ? workspaceSnapshotOf(
            (yield* Ref.get(providersRef)).find(
              (candidate) => candidate.instanceId === input.instanceId,
            ),
          )
        : undefined;
      // A rescan waits for a running scan, which may have read files before the hook linked them.
      // Claims are read before snapshots: a scan publishes before it releases its claim.
      const runningScan = input.rescan
        ? (yield* Ref.get(workspaceRefreshesRef)).get(input.rescan)?.get(input.cwd)
        : undefined;
      if (runningScan) yield* Deferred.await(runningScan);
      if (input.fresh) {
        yield* updateProviders((providers) =>
          providers.map((candidate) =>
            candidate.instanceId === input.instanceId
              ? candidate
              : dropProviderWorkspaceSnapshot(candidate, input.cwd),
          ),
        );
      }
      const providers = yield* Ref.get(providersRef);
      const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
      const scannedFrom = workspaceSnapshotOf(provider);
      const now = yield* DateTime.now;
      if (
        !provider ||
        !provider.enabled ||
        (!input.fresh &&
          !input.rescan &&
          scannedFrom &&
          // A folder that is back is scanned at once; its fallback's TTL does not hold it off.
          (scannedFrom.fallbackCwd === undefined || scannedFrom.fallbackCwd === fallbackCwd) &&
          !isProviderWorkspaceSnapshotPending(scannedFrom) &&
          isProviderWorkspaceSnapshotCurrent(scannedFrom, DateTime.toEpochMillis(now)))
      ) {
        return providers;
      }
      // Use scan start for TTL, not checkedAt inherited from the machine health check.
      const scannedAt = DateTime.formatIso(now);
      const instance = yield* instanceRegistry.getInstance(input.instanceId);
      const snapshotForCwd = instance?.snapshotForCwd;
      if (!instance || !snapshotForCwd) return providers;
      if (input.modelsOnly && !instance.listsWorkspaceModels) return providers;
      // A report never enrolls a cwd nobody requested, nor outlives the instance that made it.
      if (input.rescan && (input.rescan !== instance || (!runningScan && !scannedFrom))) {
        return providers;
      }
      const token = yield* Deferred.make<void>();
      // A machine refresh can change this cwd's snapshot, so the scan publishes against the result.
      const refreshMachineSnapshot = input.fresh
        ? (instance.invalidateCaches ?? Effect.void).pipe(
            Effect.andThen(refreshInstance(input.instanceId)),
            Effect.andThen(Ref.get(providersRef)),
            Effect.map((current) =>
              workspaceSnapshotOf(
                current.find((candidate) => candidate.instanceId === input.instanceId),
              ),
            ),
          )
        : Effect.succeed(scannedFrom);
      const runScan = refreshMachineSnapshot.pipe(
        Effect.zipWith(snapshotForCwd(scanCwd), (scanBase, scopedSnapshot) => ({
          scanBase,
          scopedSnapshot,
        })),
        // Scans fail on error; returned inventory remains valid even when provider health reports an error.
        Effect.flatMap(({ scanBase, scopedSnapshot }) =>
          instanceRegistry.getInstance(input.instanceId).pipe(
            Effect.flatMap((currentInstance) => {
              if (currentInstance !== instance) return Ref.get(providersRef);
              return updateProviders((currentProviders) => {
                // Read ownership inside the update so a newer claim cannot race publication.
                if (Ref.getUnsafe(workspaceRefreshesRef).get(instance)?.get(input.cwd) !== token) {
                  return currentProviders;
                }
                return currentProviders.map((candidate) => {
                  if (
                    candidate.instanceId !== input.instanceId ||
                    !Equal.equals(workspaceSnapshotOf(candidate), scanBase)
                  ) {
                    return candidate;
                  }
                  const scanned = upsertProviderWorkspaceSnapshot(
                    candidate,
                    input.cwd,
                    {
                      ...scopedSnapshot,
                      checkedAt: scannedAt,
                      // Without driver command discovery, retain previous commands after failed health checks and retry.
                      slashCommandsPending:
                        scopedSnapshot.slashCommandsPending ?? scopedSnapshot.status === "error",
                    },
                    fallbackCwd,
                  );
                  // Clients keep fetched snapshots, so a changed rescan must tell them to fetch again.
                  const rescanned = workspaceSnapshotOf(scanned);
                  const held = heldBeforeWait ?? scanBase;
                  return input.rescan &&
                    !(
                      Equal.equals(rescanned?.skills, held?.skills) &&
                      Equal.equals(rescanned?.models, held?.models) &&
                      Equal.equals(rescanned?.slashCommands, held?.slashCommands)
                    )
                    ? { ...scanned, workspaceRescannedAt: scannedAt }
                    : scanned;
                });
              });
            }),
          ),
        ),
        Effect.ensuring(
          Ref.update(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(instance);
            if (current?.get(input.cwd) !== token) return refreshes;
            const next = new Map(refreshes);
            const nextCwds = new Map(current);
            nextCwds.delete(input.cwd);
            if (nextCwds.size) next.set(instance, nextCwds);
            else next.delete(instance);
            return next;
          }).pipe(Effect.andThen(Deferred.succeed(token, undefined))),
        ),
      );
      // The claim and the fork happen together, so the token is always completed. The scan is
      // detached so a disconnecting owner cannot cancel the result its waiters depend on.
      const claim = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const inFlight = yield* Ref.modify(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(instance);
            const running = current?.get(input.cwd);
            if (!input.fresh && running) return [running, refreshes] as const;
            const next = new Map(refreshes);
            next.set(instance, new Map(current).set(input.cwd, token));
            return [undefined, next] as const;
          });
          if (inFlight) return { inFlight } as const;
          return {
            // Starting now attaches the scan's `ensuring` before anything can close the scope.
            scan: yield* Effect.forkIn(runScan, serviceScope, { startImmediately: true }),
          } as const;
        }),
      );
      // Wait for the running scan: on-demand clients get its result only in this reply.
      if ("inFlight" in claim) {
        const joined = yield* Deferred.await(claim.inFlight).pipe(
          Effect.andThen(Ref.get(providersRef)),
        );
        const joinedFrom = workspaceSnapshotOf(
          joined.find((candidate) => candidate.instanceId === input.instanceId),
        )?.fallbackCwd;
        // The joined scan read another directory in this cwd's place; this request scans its own.
        return joinedFrom !== undefined && joinedFrom !== fallbackCwd
          ? yield* scanWorkspaceSnapshot(input)
          : joined;
      }
      return yield* Fiber.join(claim.scan);
    });
    yield* Stream.runForEach(Stream.fromQueue(workspaceRescans), ({ instance, cwd }) =>
      refreshWorkspaceSnapshot({ instanceId: instance.instanceId, cwd, rescan: instance }).pipe(
        Effect.ignoreCause({ log: true }),
      ),
    ).pipe(Effect.forkScoped);
    const rescanWorkspace = Effect.fn("ProviderRegistry.rescanWorkspace")(function* (cwd: string) {
      const instances = yield* instanceRegistry.listInstances;
      yield* Queue.offerAll(
        workspaceRescans,
        instances.map((instance) => ({ instance, cwd })),
      );
    });

    const preloadAdapter = Effect.fn("ProviderRegistry.preloadAdapter")(function* (
      instanceId: ProviderInstanceId,
    ) {
      const instance = yield* instanceRegistry.getInstance(instanceId);
      if (instance?.enabled && instance.orchestrationAdapter.preload) {
        yield* instance.orchestrationAdapter.preload;
      }
      return instance;
    });

    const runtimeModeLimits = Effect.fn("ProviderRegistry.runtimeModeLimits")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly scanCwd: string;
    }) {
      // Draft threads have no subscription yet. The composer asks for limits on provider selection.
      const instance = yield* preloadAdapter(input.instanceId);
      return instance?.runtimeModeLimitsForCwd === undefined
        ? []
        : yield* instance.runtimeModeLimitsForCwd(input.scanCwd);
    });

    const invalidateModelCaches = Effect.fn("ProviderRegistry.invalidateModelCaches")(function* (
      input: Parameters<ProviderRegistry["Service"]["invalidateModelCaches"]>[0],
    ) {
      yield* manifestService.forceRefresh;
      const instances = yield* instanceRegistry.listInstances;
      const resolved = yield* Effect.forEach(
        instances.filter(
          (instance) => input.instanceId === undefined || input.instanceId === instance.instanceId,
        ),
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            // Instance and full refreshes resolve installer metadata fresh
            // themselves; a cached workspace refresh needs it resolved here.
            const maintenance = yield* instance.snapshot.resolveMaintenance({
              fresh:
                input.instanceId !== undefined && input.cwd !== undefined && input.fresh !== true,
            });
            return { instance, maintenance };
          }),
        { concurrency: "unbounded" },
      );
      if (yield* updateChecksEnabled) {
        // The version cache shares a key's run in flight, so instances on one installation (and
        // a second check started meanwhile) wait for a single refresh before reading versions.
        yield* Effect.forEach(
          new Map(
            resolved.flatMap(({ instance, maintenance }) =>
              instance.enabled && maintenance.refreshLatestVersionSource
                ? [
                    [
                      maintenance.refreshLatestVersionSource.key,
                      maintenance.refreshLatestVersionSource,
                    ] as const,
                  ]
                : [],
            ),
          ),
          ([key, { lockKey, run }]) =>
            latestVersions.cached(
              key,
              runUnlessUpdating(lockKey, run).pipe(
                // A skipped refresh must not count as done, or the next check would skip it too.
                Effect.flatMap((ran) => (ran ? Effect.void : latestVersions.invalidate(key))),
                Effect.as(null),
              ),
            ),
          // One at a time: two Homebrews share a lock, and the second would skip its refresh.
          { discard: true },
        );
      }
      yield* Effect.forEach(
        resolved.flatMap(({ maintenance }) => latestProviderVersionCacheKeys(maintenance)),
        latestVersions.invalidate,
        { discard: true },
      );
      yield* Ref.update(cacheGenerationRef, (generation) => generation + 1);
    });

    const refreshModelCatalog = Effect.fn("ProviderRegistry.refreshModelCatalog")(function* () {
      const { updatedAt } = yield* manifestService.refreshOnDemand;
      // The first pass can be one that started before the fetch, so allow one more.
      for (let pass = 0; pass < 2; pass++) {
        if ((yield* Ref.get(probedManifestUpdatedAt)) === updatedAt) return;
        // A new model usually ships with the CLI release that supports it.
        yield* latestVersions.invalidateAll;
        yield* Ref.update(cacheGenerationRef, (generation) => generation + 1);
        yield* refreshAll();
      }
    });

    const refreshOneUsage = Effect.fn("refreshOneUsage")(function* (
      instance: ProviderInstance,
      fresh: boolean,
    ) {
      if (!instance.enabled || !instance.snapshot.refreshUsage) return;
      const providerSource = buildSnapshotSource(instance);
      const result = yield* instance.snapshot
        .refreshUsage({ fresh })
        .pipe(Effect.andThen(readInstanceSnapshot(instance)), Effect.exit);
      if (!(yield* isCurrentInstance(instance))) return;
      if (Exit.isFailure(result)) {
        if (Cause.hasInterruptsOnly(result.cause)) return yield* Effect.interrupt;
        yield* Effect.logWarning("provider usage limits refresh failed", result.cause).pipe(
          Effect.annotateLogs({
            instanceId: instance.instanceId,
            failure: Cause.hasDies(result.cause) ? "defect" : "error",
          }),
        );
        return;
      }
      const { provider, source } = result.value;
      yield* correlateSnapshotWithSource(providerSource, provider).pipe(
        Effect.flatMap((next) => syncProvider(next, source)),
      );
    });

    const refreshUsageLimitsInFlightRef = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(
      Option.none(),
    );

    const runAllUsageLimits = syncLiveSourcesAndContinue.pipe(
      Effect.andThen(Ref.get(liveSubsRef)),
      Effect.flatMap((instances) =>
        Effect.forEach(instances.values(), (instance) => refreshOneUsage(instance, false), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    );

    // Claim and fork together: an interrupt between them would leave a completion nobody settles.
    const claimUsageLimitsRefresh = Effect.uninterruptibleMask((restore) =>
      Ref.modify(
        refreshUsageLimitsInFlightRef,
        (
          inFlight,
        ): readonly [
          { readonly owner: boolean; readonly completion: Deferred.Deferred<void> },
          Option.Option<Deferred.Deferred<void>>,
        ] => {
          if (Option.isSome(inFlight)) {
            return [{ owner: false, completion: inFlight.value }, inFlight];
          }
          const completion = Deferred.makeUnsafe<void>();
          return [{ owner: true, completion }, Option.some(completion)];
        },
      ).pipe(
        Effect.tap((claimed) =>
          claimed.owner
            ? restore(runAllUsageLimits).pipe(
                Effect.onExit((exit) =>
                  Ref.set(refreshUsageLimitsInFlightRef, Option.none()).pipe(
                    Effect.andThen(Deferred.done(claimed.completion, exit)),
                  ),
                ),
                Effect.forkDetach,
              )
            : Effect.void,
        ),
      ),
    );

    const refreshAllUsageLimits = Effect.fn("refreshAllUsageLimits")(function* () {
      const claimed = yield* claimUsageLimitsRefresh;
      yield* Deferred.await(claimed.completion);
    });

    const refreshUsageLimits = Effect.fn("ProviderRegistry.refreshUsageLimits")(function* (
      instanceId?: ProviderInstanceId,
      options?: { readonly fresh?: boolean },
    ) {
      const fresh = options?.fresh === true;
      // A user's refresh does not join an automatic one, which may skip a recent read.
      if (instanceId === undefined && !fresh) {
        yield* refreshAllUsageLimits();
        return;
      }
      yield* syncLiveSourcesAndContinue;
      const live = yield* Ref.get(liveSubsRef);
      if (instanceId === undefined) {
        yield* Effect.forEach(live.values(), (instance) => refreshOneUsage(instance, true), {
          concurrency: "unbounded",
          discard: true,
        });
        return;
      }
      const instance = live.get(instanceId);
      if (instance) yield* refreshOneUsage(instance, fresh);
    });

    return {
      getProviders: Ref.get(providersRef),
      refresh: (provider?: ProviderDriverKind) =>
        refresh(provider).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshInstance: (instanceId: ProviderInstanceId) =>
        refreshInstance(instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
      reloadSecretsAndRefresh: (instanceId?: ProviderInstanceId) =>
        reloadSecretsAndRefresh(instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
      rebuildMissingAndRefresh: rebuildMissingAndRefresh().pipe(
        Effect.catchCause(recoverRefreshFailure),
      ),
      applySecretAndRefresh: (reference: SecretReference, value: string) =>
        applySecretAndRefresh(reference, value).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshWorkspaceSnapshot: (input) =>
        refreshWorkspaceSnapshot(input).pipe(Effect.catchCause(recoverRefreshFailure)),
      rescanWorkspace,
      prepareUpdate,
      refreshAfterUpdate,
      preloadAdapter: (instanceId) => preloadAdapter(instanceId).pipe(Effect.asVoid),
      runtimeModeLimits,
      invalidateModelCaches,
      refreshModelCatalog: refreshModelCatalog().pipe(
        Effect.catchCause(recoverRefreshFailure),
        Effect.asVoid,
      ),
      refreshUsageLimits: (instanceId, options) =>
        refreshUsageLimits(instanceId, options).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.asVoid,
        ),
      getProviderMaintenanceCapabilitiesForInstance,
      setProviderMaintenanceActionState,
      get streamChanges() {
        return Stream.fromPubSub(changesPubSub);
      },
    } satisfies ProviderRegistry["Service"];
  }),
);

export const layerEmpty: Layer.Layer<ProviderRegistry> = Layer.succeed(
  ProviderRegistry,
  ProviderRegistry.of({
    getProviders: Effect.succeed([]),
    preloadAdapter: Effect.fn("ProviderRegistry.preloadAdapter")(() => Effect.void),
    refresh: Effect.fn("ProviderRegistry.refresh")(() => Effect.succeed([])),
    refreshInstance: Effect.fn("ProviderRegistry.refreshInstance")(() => Effect.succeed([])),
    reloadSecretsAndRefresh: Effect.fn("ProviderRegistry.reloadSecretsAndRefresh")(() =>
      Effect.succeed([]),
    ),
    rebuildMissingAndRefresh: Effect.succeed([]),
    applySecretAndRefresh: Effect.fn("ProviderRegistry.applySecretAndRefresh")(() =>
      Effect.succeed([]),
    ),
    prepareUpdate: Effect.fn("ProviderRegistry.prepareUpdate")(() => Effect.void),
    refreshAfterUpdate: Effect.fn("ProviderRegistry.refreshAfterUpdate")(() => Effect.succeed([])),
    refreshWorkspaceSnapshot: Effect.fn("ProviderRegistry.refreshWorkspaceSnapshot")(() =>
      Effect.succeed([]),
    ),
    rescanWorkspace: Effect.fn("ProviderRegistry.rescanWorkspace")(() => Effect.void),
    runtimeModeLimits: Effect.fn("ProviderRegistry.runtimeModeLimits")(() => Effect.succeed([])),
    invalidateModelCaches: Effect.fn("ProviderRegistry.invalidateModelCaches")(() => Effect.void),
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: Effect.fn("ProviderRegistry.refreshUsageLimits")(() => Effect.void),
    getProviderMaintenanceCapabilitiesForInstance: Effect.fn(
      "ProviderRegistry.getProviderMaintenanceCapabilitiesForInstance",
    )(() => Effect.die("ProviderRegistry.layerEmpty: maintenance capabilities unavailable")),
    setProviderMaintenanceActionState: Effect.fn(
      "ProviderRegistry.setProviderMaintenanceActionState",
    )(() => Effect.succeed([])),
    streamChanges: Stream.empty,
  }),
);
