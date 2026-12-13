import * as SqlClient from "effect/sql/SqlClient";
import { isProviderWorkspaceSnapshotCurrent } from "@t3tools/contracts/provider";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId as ProviderId,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { DEFAULT_SECRET_READ_HINT, type SecretReference } from "@t3tools/contracts/secretReference";
import { usageLoginAccountKey } from "@t3tools/contracts/providerUsageLimits";
import {
  isProviderWorkspaceSnapshotPending,
  type ProviderRuntimeModeLimit,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import { isAccountReady } from "@t3tools/shared/serverSettings";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../serverSettings.ts";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ModelManifest from "./ModelManifest.ts";
import { applyProviderCompatibility } from "./providerCompatibility.ts";
import * as ServerConfig from "../config.ts";
import { refreshPathFromLoginShell, refreshWindowsPath } from "../os-jank.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import {
  type CachedUsageOwner,
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  orderProviderSnapshots,
  readProviderStatusCache,
  restoreProviderUsage,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import { withSameAccountMarks } from "./providerAccounts.ts";
import * as ApiCreditBalance from "./ApiCreditBalance.ts";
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

export type ProviderMaintenanceActionKind = "update";

export class ProviderRegistry extends Context.Service<
  ProviderRegistry,
  {
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly observeAutoStartAccount?: (
      id: ProviderInstanceId,
    ) => Effect.Effect<ServerProvider | null>;
    /** Undefined keeps the machine catalog; null means no current observation of this workspace. */
    readonly autoWorkspaceModels?: (input: {
      readonly provider: ServerProvider;
      readonly cwd: string | null;
      readonly cachedOnly: boolean;
    }) => Effect.Effect<ServerProvider["models"] | null | undefined>;
    /** Undefined means this driver has no native credential-owner check. */
    readonly confirmAutoCredentialOwner?: (
      provider: ServerProvider,
    ) => Effect.Effect<boolean | undefined>;
    readonly fundingForWorkspace?: NonNullable<ProviderInstance["fundingForWorkspace"]>;
    /** Shadow comparisons can reuse a recent verdict on this exact snapshot without launching a probe. */
    readonly observedWorkspaceFunding?: NonNullable<ProviderInstance["fundingForWorkspace"]>;

    readonly refresh: (
      provider?: ProviderDriverKind,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Unknown instance ids return the cached list without error. */
    readonly refreshInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Reads only requested, runnable accounts that still need a decisive quota observation. */
    readonly refreshUsageIfStale: (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      /** Stable keys for the stale account fields or meters that would affect this decision. */
      readonly staleObservations: (provider: ServerProvider) => ReadonlyArray<string>;
      readonly waitMs: number;
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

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
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /**
     * Modes the instance offers that cannot run in `scanCwd`. Empty for an unknown instance and
     * for a provider that reports none.
     */
    readonly runtimeModeLimits: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly scanCwd: string;
    }) => Effect.Effect<ReadonlyArray<ProviderRuntimeModeLimit>>;

    readonly retryFailedUsage: (instanceId?: ProviderInstanceId) => Effect.Effect<void>;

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

    readonly getProviderMaintenanceCapabilitiesForInstance: (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ProviderMaintenanceCapabilities>;

    readonly setProviderMaintenanceActionState: (input: {
      readonly instanceId: ProviderInstanceId;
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
): ServerProvider {
  const previousSnapshot = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
  const optionDescriptors = scopedSnapshot.optionDescriptors ?? previousSnapshot?.optionDescriptors;
  const models = scopedSnapshot.workspaceModelsPending
    ? previousSnapshot?.models
    : scopedSnapshot.workspaceModels;
  const workspaceSnapshot = {
    cwd,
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
    return true;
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

  // Antigravity's local health check does not authenticate or discover models, and an empty
  // authenticated catalog is degraded (never an authoritative wipe).
  const isPendingAntigravityAuthentication =
    isAntigravity && provider.status === "warning" && provider.auth.status === "unknown";
  const isEmptyAntigravityCatalog =
    isAntigravity &&
    provider.installed &&
    (provider.status === "warning" ||
      (provider.status === "ready" && provider.models.length === 0));
  const isPendingInitialProbe =
    provider.enabled && !provider.installed && provider.status === "warning";
  // A cold OpenCode server can finish its probe as a warning before it lists any models.
  const isIncompleteInstalledProbe =
    provider.installed &&
    (provider.status === "error" || ((isCodex || isOpenCode) && provider.status === "warning"));
  return (
    isPendingAntigravityAuthentication ||
    isEmptyAntigravityCatalog ||
    isPendingInitialProbe ||
    isIncompleteInstalledProbe
  );
};

const shouldRetainMissingOpenCodeMetadata = (provider: ServerProvider): boolean =>
  provider.driver === ProviderDriverKind.make("opencode") &&
  shouldRetainMissingProviderModels(provider);

const usageAccountIdentity = (provider: ServerProvider) => [
  provider.auth.profileId,
  provider.auth.workspaceId,
  provider.auth.email,
  provider.auth.type,
  provider.usageLimits?.accountKey,
  provider.usageLimits?.credentialFingerprint,
  provider.usageLimits?.plan,
];

const mergeProviderModels = (
  provider: ServerProvider,
  previousModels: ReadonlyArray<ServerProvider["models"][number]>,
  nextModels: ReadonlyArray<ServerProvider["models"][number]>,
  sameAccount: boolean,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const shouldRetainMissingModels = shouldRetainMissingProviderModels(provider);
  const updateRequiredSlugs = new Set(provider.updateRequiredModels?.map((model) => model.slug));
  const unavailableSubProviders = new Set(
    provider.subProviders?.flatMap((subProvider) =>
      subProvider.unavailableReason === undefined ? [] : [subProvider.name],
    ),
  );
  const retainablePreviousModels = previousModels
    .filter(
      (model) =>
        !model.isCustom &&
        !updateRequiredSlugs.has(model.slug) &&
        !unavailableSubProviders.has(model.subProvider ?? ""),
    )
    .map((model) =>
      model.funding !== undefined ||
      provider.auth.funding === "included" ||
      provider.auth.fundingScope === "workspace"
        ? { ...model, funding: "unknown" as const }
        : model,
    );

  if (shouldRetainMissingModels && nextModels.length === 0 && retainablePreviousModels.length > 0) {
    return retainablePreviousModels;
  }

  const previousBySlug = new Map(previousModels.map((model) => [model.slug, model] as const));
  const preserveDefault =
    nextModels.length > 0 && !nextModels.some((model) => model.isDefault === true);
  const mergedModels = nextModels.map((model) => {
    const previousModel = previousBySlug.get(model.slug);
    if (!previousModel || !sameAccount) {
      return model;
    }
    const retainCapabilities =
      (provider.driver !== "antigravity" || model.capabilities === null) &&
      !hasModelCapabilities(model) &&
      hasModelCapabilities(previousModel);
    const retainDefault = preserveDefault && previousModel.isDefault === true;
    if (!retainCapabilities && !retainDefault) {
      return model;
    }
    const aliases = retainDefault
      ? [...new Set([...(model.aliases ?? []), ...(previousModel.aliases ?? [])])]
      : undefined;
    return {
      ...model,
      ...(retainCapabilities ? { capabilities: previousModel.capabilities } : {}),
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
  const { funding: _funding, fundingScope: _scope, ...auth } = previousProvider.auth;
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
    // Usage and metadata updates republish the same check; an authenticated Antigravity
    // degraded-catalog warning stays retained across local health checks that never fetch models.
    (previousProvider.modelsRetained === true &&
      (previousProvider.checkedAt === nextProvider.checkedAt ||
        (nextProvider.driver === ProviderDriverKind.make("antigravity") &&
          status === "warning" &&
          nextProvider.auth.status === "authenticated"))));

export const mergeProviderSnapshot = (
  previousProvider: ServerProvider | undefined,
  nextProvider: ServerProvider,
): ServerProvider => {
  if (!previousProvider) {
    return nextProvider;
  }
  const savedAccount = carrySavedAntigravityAccount(previousProvider, nextProvider);
  const sameAccount = Equal.equals(
    usageAccountIdentity(previousProvider),
    usageAccountIdentity(savedAccount ? { ...nextProvider, ...savedAccount } : nextProvider),
  );
  const { message: _uncheckedMessage, ...nextWithoutMessage } = nextProvider;
  const models = mergeProviderModels(
    nextProvider,
    previousProvider.models,
    nextProvider.models,
    sameAccount,
  );
  // Folder catalogs were compared with the old machine catalog, so every folder rescans.
  const previousWorkspaceSnapshots = !sameAccount
    ? undefined
    : Equal.equals(models, previousProvider.models)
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
    ...(sameAccount &&
    nextProvider.workspaceRescannedAt === undefined &&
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
): boolean => !Equal.equals(previousProviders, nextProviders);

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
  if (
    !source.supportsPlugins &&
    !source.supportsMcpServers &&
    !source.supportsSkillInstall &&
    !source.supportsSkillToggle &&
    !source.sharesAddedAccounts
  ) {
    return Effect.succeed(snapshot);
  }
  return Effect.succeed({
    ...snapshot,
    ...(source.supportsPlugins ? { supportsPlugins: true } : {}),
    ...(source.supportsMcpServers ? { supportsMcpServers: true } : {}),
    ...(source.supportsSkillInstall ? { supportsSkillInstall: true } : {}),
    ...(source.supportsSkillToggle ? { supportsSkillToggle: true } : {}),
    ...(source.sharesAddedAccounts ? { sharesAddedAccounts: true } : {}),
  });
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
  supportsPlugins: instance.plugins !== undefined,
  supportsMcpServers: instance.mcp !== undefined,
  supportsSkillInstall: instance.personalSkillsDirectory !== undefined,
  supportsSkillToggle: instance.setSkillEnabled !== undefined,
  sharesAddedAccounts: instance.sharesAddedAccounts === true,
});

const decodeClaudeSettings = Schema.decodeOption(ClaudeSettings);

export const layer = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const instanceRegistryMutator =
      yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
    const manifestService = yield* ModelManifest.ModelManifest;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const serviceScope = yield* Effect.scope;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const apiCredit = yield* Effect.serviceOption(ApiCreditBalance.ApiCreditBalance);
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const withBilling = Effect.fn("ProviderRegistry.withBilling")(function* (
      providers: ReadonlyArray<ServerProvider>,
    ) {
      const settings = yield* settingsService.getSettings.pipe(Effect.option);
      const hasConfiguredKey = (apiKey: ClaudeSettings["apiKey"]) =>
        typeof apiKey === "string" ? apiKey.trim().length > 0 : apiKey.reference.trim().length > 0;
      return yield* Effect.forEach(providers, (provider) =>
        Effect.gen(function* () {
          if (provider.driver !== "claudeAgent") return provider;
          if (provider.availability === "unavailable") {
            const { payPerUse: _payPerUse, ...withoutCredit } = provider;
            return withoutCredit;
          }
          const config = Option.isSome(settings)
            ? decodeClaudeSettings(
                settings.value.providerInstances[provider.instanceId]?.config ?? {},
              )
            : Option.none();
          const isLegacyPayPerUse = provider.billingKind === "payPerUse";
          if (!isLegacyPayPerUse) {
            if (Option.isNone(config)) {
              const { payPerUse: _payPerUse, ...withoutCredit } = provider;
              return withoutCredit;
            }
            const value = config.value;
            const hasKey = hasConfiguredKey(value.apiKey);
            const hasGrant = value.apiCreditGrantUsd > 0;
            const hasCycleEnd = value.apiCreditCycleEnd.trim().length > 0;
            if (!hasKey && !hasGrant && !hasCycleEnd) {
              const { payPerUse: _payPerUse, ...withoutCredit } = provider;
              return withoutCredit;
            }
            const hasValidCycleEnd =
              /^\d{4}-\d{2}-\d{2}T/.test(value.apiCreditCycleEnd) &&
              Number.isFinite(Date.parse(value.apiCreditCycleEnd));
            const expectedCycle = hasValidCycleEnd
              ? ApiCreditBalance.apiCreditCycle(
                  value.apiCreditCycleEnd,
                  DateTime.toEpochMillis(yield* DateTime.now),
                )
              : undefined;
            const liveInstance = yield* instanceRegistry.getInstance(provider.instanceId);
            const apiKeySecretIssue = value.apiCreditsEnabled
              ? liveInstance?.optionalSecretIssues?.apiKey
              : undefined;
            let configurationError: string | undefined;
            if (!hasKey) {
              configurationError = "Configure an API credits key for this Claude account.";
            } else if (
              providers.some((candidate) => {
                if (
                  candidate.instanceId === provider.instanceId ||
                  candidate.driver !== provider.driver ||
                  Option.isNone(settings)
                )
                  return false;
                const other = decodeClaudeSettings(
                  settings.value.providerInstances[candidate.instanceId]?.config ?? {},
                );
                return (
                  Option.isSome(other) &&
                  hasConfiguredKey(other.value.apiKey) &&
                  Equal.equals(other.value.apiKey, value.apiKey)
                );
              })
            ) {
              configurationError = "Give each Claude account its own API credits key.";
            } else if (!hasGrant || !hasValidCycleEnd) {
              configurationError = "Set a positive API credit grant and a valid cycle end date.";
            } else if (apiKeySecretIssue !== undefined) {
              configurationError =
                apiKeySecretIssue.status === "reading"
                  ? `Reading API credits key from ${apiKeySecretIssue.providerLabel}…`
                  : `Could not read the API credits key from ${apiKeySecretIssue.providerLabel}. ${apiKeySecretIssue.readFailureHint ?? DEFAULT_SECRET_READ_HINT} Then refresh.`;
            }
            if (configurationError !== undefined || Option.isNone(apiCredit)) {
              const errorMessage =
                configurationError ?? "API credit balance tracking is unavailable.";
              const fallbackIso = provider.checkedAt;
              const rawExisting =
                Option.isSome(apiCredit) && hasGrant && expectedCycle !== undefined
                  ? yield* apiCredit.value.snapshot(provider.instanceId)
                  : undefined;
              // Reuse persisted cycle/spend only when settings still match that grant and cycle.
              const existingCredit =
                rawExisting !== undefined &&
                expectedCycle !== undefined &&
                rawExisting.grantUsd === value.apiCreditGrantUsd &&
                rawExisting.cycleEnd === expectedCycle.cycleEnd
                  ? rawExisting
                  : undefined;
              const paused = !value.apiCreditsEnabled;
              const reason = paused ? existingCredit?.reason : errorMessage;
              return {
                ...provider,
                payPerUse: {
                  linkedPlanInstanceId: provider.instanceId,
                  grantUsd: Math.max(0, value.apiCreditGrantUsd),
                  cycleStart:
                    existingCredit?.cycleStart ?? expectedCycle?.cycleStart ?? fallbackIso,
                  cycleEnd: existingCredit?.cycleEnd ?? expectedCycle?.cycleEnd ?? fallbackIso,
                  balanceState: "exhausted" as const,
                  checkedAt: fallbackIso,
                  ...(reason !== undefined ? { reason } : {}),
                  spendUsd: existingCredit?.spendUsd ?? null,
                  estimatedRemainingUsd: existingCredit?.estimatedRemainingUsd ?? null,
                  spendSource: "metered" as const,
                  meteringStartedAt: existingCredit?.meteringStartedAt ?? fallbackIso,
                  unpricedUsage: existingCredit?.unpricedUsage ?? true,
                  enabled: value.apiCreditsEnabled,
                  ...(paused ? {} : { configurationError: errorMessage }),
                },
              };
            }
            yield* apiCredit.value.configure(provider.instanceId, {
              linkedPlanInstanceId: provider.instanceId,
              grantUsd: value.apiCreditGrantUsd,
              cycleEnd: value.apiCreditCycleEnd,
            });
            const payPerUse = yield* apiCredit.value.snapshot(provider.instanceId);
            return {
              ...provider,
              ...(payPerUse
                ? { payPerUse: { ...payPerUse, enabled: value.apiCreditsEnabled } }
                : {}),
            };
          }
          let reason: string | undefined;
          if (Option.isNone(config))
            reason = "Could not read this Claude API credit configuration.";
          else {
            const value = config.value;
            const linked = providers.find(
              (candidate) => candidate.instanceId === value.linkedPlanInstanceId,
            );
            const hasKey = hasConfiguredKey(value.apiKey);
            if (!hasKey) reason = "Configure an API key for this Claude API credit account.";
            else if (
              !linked ||
              linked.instanceId === provider.instanceId ||
              linked.driver !== "claudeAgent" ||
              linked.billingKind === "payPerUse"
            )
              reason = "Link this API credit account to a different Claude subscription account.";
            else if (
              providers.some((candidate) => {
                if (
                  candidate.instanceId === provider.instanceId ||
                  candidate.driver !== provider.driver ||
                  Option.isNone(settings)
                )
                  return false;
                const other = decodeClaudeSettings(
                  settings.value.providerInstances[candidate.instanceId]?.config ?? {},
                );
                if (Option.isNone(other)) return false;
                if (
                  hasConfiguredKey(other.value.apiKey) &&
                  Equal.equals(other.value.apiKey, value.apiKey)
                ) {
                  return true;
                }
                return (
                  candidate.billingKind === "payPerUse" &&
                  other.value.linkedPlanInstanceId === value.linkedPlanInstanceId
                );
              })
            )
              reason =
                "Give each Claude API credit account its own API key and its own subscription account.";
            else if (
              !(value.apiCreditGrantUsd > 0) ||
              !/^\d{4}-\d{2}-\d{2}T/.test(value.apiCreditCycleEnd) ||
              !Number.isFinite(Date.parse(value.apiCreditCycleEnd))
            )
              reason = "Set a positive API credit grant and a valid cycle end date.";
            else if (Option.isNone(apiCredit))
              reason = "API credit balance tracking is unavailable.";
            else {
              yield* apiCredit.value.configure(provider.instanceId, {
                linkedPlanInstanceId: ProviderId.make(value.linkedPlanInstanceId),
                grantUsd: value.apiCreditGrantUsd,
                cycleEnd: value.apiCreditCycleEnd,
              });
              const payPerUse = yield* apiCredit.value.snapshot(provider.instanceId);
              return { ...provider, ...(payPerUse ? { payPerUse } : {}) };
            }
          }
          const { payPerUse: _payPerUse, ...withoutCredit } = provider;
          return {
            ...withoutCredit,
            status: "error" as const,
            availability: "unavailable" as const,
            auth: { ...provider.auth, status: "unauthenticated" as const },
            message: reason,
            unavailableReason: reason,
          };
        }),
      );
    });

    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerProvider>>(),
      PubSub.shutdown,
    );

    const isCurrentInstance = (instance: ProviderInstance) =>
      instanceRegistry
        .getInstance(instance.instanceId)
        .pipe(Effect.map((current) => current === instance));

    const confirmCredential = Effect.fn("ProviderRegistry.confirmCredential")(function* (
      instance: ProviderInstance,
      fingerprint: string,
    ) {
      if (!instance.enabled || !instance.confirmCredentialOwner) return false;
      const confirmed = yield* instance.confirmCredentialOwner(fingerprint).pipe(
        Effect.timeout("8 seconds"),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(false),
        ),
      );
      return confirmed && (yield* isCurrentInstance(instance));
    });

    const bootInstances = yield* instanceRegistry.listInstances;
    const optionalSecretIssuesRef = yield* Ref.make<
      ReadonlyMap<ProviderInstanceId, ProviderInstance["optionalSecretIssues"]>
    >(
      new Map(
        bootInstances.map((instance) => [instance.instanceId, instance.optionalSecretIssues]),
      ),
    );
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
    // Read after the snapshots: a snapshot read as awaiting is the pre-check placeholder.
    const awaitingBootInstances = new Set<ProviderInstance>();
    for (const instance of bootInstances) {
      if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) {
        awaitingBootInstances.add(instance);
      }
    }

    // A login can become known only after the first probe. Until then its saved measurements
    // stay private, separate from the cached labels shown while the check is pending.
    const pendingBootUsage = new Map<ProviderInstanceId, CachedUsageOwner>();
    const bootProviders = yield* Effect.forEach(
      bootSources,
      (source, index) =>
        Effect.gen(function* () {
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: source.instanceId,
          }).pipe(Effect.provideService(Path.Path, path));
          const fallbackProvider = fallbackByInstance.get(source.instanceId);
          if (fallbackProvider === undefined) {
            return undefined;
          }
          // A completed check is seeded by the boot upsert instead, which persists it.
          const placeholder = awaitingBootInstances.has(bootInstances[index]!)
            ? fallbackProvider
            : undefined;
          return yield* readProviderStatusCache(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.flatMap((cachedProvider) => {
              if (cachedProvider === undefined) {
                return Effect.succeed(placeholder);
              }
              const correlation = {
                cachedProvider,
                fallbackProvider,
              } as const;
              if (!isCachedProviderCorrelated(correlation)) {
                return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                  path: filePath,
                  instanceId: source.instanceId,
                  cachedInstanceId: cachedProvider.instanceId ?? null,
                  driver: source.driverKind,
                  cachedDriver: cachedProvider.driver ?? null,
                }).pipe(Effect.as(placeholder));
              }
              const saved = cachedProvider.usageLimits;
              if (
                cachedProvider.enabled &&
                fallbackProvider.enabled &&
                saved &&
                (usageLoginAccountKey(source.driverKind, saved) || saved.credentialFingerprint)
              ) {
                const { driver, instanceId, enabled, auth, usageLimits } = cachedProvider;
                pendingBootUsage.set(instanceId, {
                  driver,
                  instanceId,
                  enabled,
                  auth,
                  usageLimits,
                });
                // Only a stream-only login can need a local token check at boot. Other drivers
                // may contact a remote service to confirm the owner, so wait for their probe.
                const fingerprint = saved.credentialFingerprint;
                if (fingerprint && saved.streamOnly && placeholder?.expectedRateWindows?.length) {
                  return confirmCredential(bootInstances[index]!, fingerprint).pipe(
                    Effect.map((confirmed) => {
                      if (!confirmed) pendingBootUsage.delete(instanceId);
                      return hydrateCachedProvider({
                        ...correlation,
                        confirmedFingerprint: confirmed ? fingerprint : undefined,
                      });
                    }),
                  );
                }
              }
              return Effect.succeed(hydrateCachedProvider(correlation));
            }),
          );
        }),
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
      withSameAccountMarks(
        bootProviders.map((provider) => classifyCompatibility(provider, initialManifest)),
      ),
    );
    const workspaceRefreshesRef = yield* Ref.make<
      ReadonlyMap<ProviderInstance, ReadonlyMap<string, Deferred.Deferred<void>>>
    >(new Map());
    const workspaceRescans = yield* Queue.unbounded<{
      readonly instance: ProviderInstance;
      readonly cwd: string;
    }>();
    const maintenanceActionStatesRef = yield* Ref.make<
      ReadonlyMap<
        ProviderInstanceId,
        { readonly update?: ServerProviderUpdateState; readonly targetVersion?: string | undefined }
      >
    >(new Map());

    const liveSubsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderInstance>>(
      new Map(),
    );
    const syncSemaphore = yield* Semaphore.make(1);

    const failureDb = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    const persistProvider = Effect.fn("ProviderRegistry.persistProvider")(function* (
      provider: ServerProvider,
    ) {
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
      if (failureDb !== undefined && provider.version) {
        yield* failureDb`INSERT INTO failure_provider_versions(instance_id,version)
          VALUES(${key},${provider.version.slice(0, 128)}) ON CONFLICT(instance_id) DO UPDATE
          SET version=excluded.version WHERE version<>excluded.version`.pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not save provider version for local failure reports"),
          ),
        );
      }
      yield* writeProviderStatusCache({ filePath, provider: machineProvider }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.tapError(Effect.logError),
        Effect.ignore,
      );
    });

    const applyProviderUpdateState = Effect.fn("applyProviderUpdateState")(function* (
      provider: ServerProvider,
    ) {
      const maintenanceActionStates = yield* Ref.get(maintenanceActionStatesRef);
      const updateState = maintenanceActionStates.get(provider.instanceId)?.update;
      if (!updateState) {
        const { updateState: _updateState, ...providerWithoutUpdateState } = provider;
        return providerWithoutUpdateState;
      }
      return {
        ...provider,
        updateState,
      };
    });

    const upsertProviders = Effect.fn("upsertProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
      },
    ) {
      const manifest = yield* manifestService.current;
      const nextProvidersWithUpdateState = yield* Effect.forEach(
        nextProviders,
        applyProviderUpdateState,
        {
          concurrency: "unbounded",
        },
      );
      const [previousProviders, providers, providersToPersist] = yield* Ref.modify(
        providersRef,
        (previousProviders) => {
          const mergedProviders = new Map(
            previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
          );
          const updatedKeys = new Set<ProviderInstanceId>();

          for (const provider of nextProvidersWithUpdateState) {
            const key = snapshotInstanceKey(provider);
            updatedKeys.add(key);
            const pending = pendingBootUsage.get(key);
            const restored =
              pending && !options?.replace ? restoreProviderUsage(pending, provider) : undefined;
            if (pending) {
              if (restored) pendingBootUsage.set(key, { ...pending, usageLimits: restored });
              else if (
                options?.replace ||
                !provider.enabled ||
                provider.auth.status === "unauthenticated" ||
                provider.usageLimits
              )
                pendingBootUsage.delete(key);
            }
            mergedProviders.set(
              key,
              options?.replace === true
                ? provider
                : mergeProviderSnapshot(
                    mergedProviders.get(key),
                    restored ? { ...provider, usageLimits: restored } : provider,
                  ),
            );
          }

          const providers = withSameAccountMarks(
            orderProviderSnapshots(
              [...mergedProviders.values()].map((provider) =>
                classifyCompatibility(provider, manifest),
              ),
            ),
          );
          const providersToPersist = providers.filter((provider) =>
            updatedKeys.has(snapshotInstanceKey(provider)),
          );
          return [[previousProviders, providers, providersToPersist] as const, providers];
        },
      );

      if (haveProvidersChanged(previousProviders, providers)) {
        if (options?.persist !== false) {
          yield* Effect.forEach(providersToPersist, persistProvider, {
            concurrency: "unbounded",
            discard: true,
          });
        }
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
      options?: {
        readonly publish?: boolean;
      },
    ) {
      // Latest-version status cannot resolve a failed recommended-version install.
      if (provider.versionAdvisory?.status === "current") {
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const action = previous.get(provider.instanceId);
          if (
            action?.targetVersion !== undefined ||
            (action?.update?.status !== "unchanged" && action?.update?.status !== "failed")
          ) {
            return previous;
          }
          const next = new Map(previous);
          next.delete(provider.instanceId);
          return next;
        });
      }
      const providers = yield* upsertProviders([provider], options);
      yield* refreshCompatibility;
      return providers;
    });

    const setProviderMaintenanceActionState = Effect.fn("setProviderMaintenanceActionState")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly action: "update";
        readonly state: ServerProviderUpdateState | null;
        readonly targetVersion?: string | undefined;
      }) {
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          if (input.state === null || input.state.status === "idle") {
            next.delete(input.instanceId);
          } else {
            next.set(input.instanceId, { update: input.state, targetVersion: input.targetVersion });
          }
          return next;
        });

        const existingProviders = yield* Ref.get(providersRef);
        const matchingProvider = existingProviders.find(
          (candidate) => candidate.instanceId === input.instanceId,
        );
        if (!matchingProvider) {
          return existingProviders;
        }

        const nextProvider = yield* applyProviderUpdateState(matchingProvider);
        return yield* upsertProviders([nextProvider], {
          persist: false,
        });
      },
    );

    const refreshOneSource = Effect.fn("refreshOneSource")(function* (instance: ProviderInstance) {
      const providerSource = buildSnapshotSource(instance);
      // Enrichment can publish a newer snapshot before refresh returns its pre-enrichment probe.
      const probe = yield* providerSource.refresh.pipe(
        Effect.andThen(providerSource.getSnapshot),
        Effect.exit,
      );
      // Settings can replace or remove the instance mid-probe; its late result or failure is stale.
      if (!(yield* isCurrentInstance(instance))) {
        return yield* Ref.get(providersRef);
      }
      const nextProvider = yield* probe;
      return yield* correlateSnapshotWithSource(providerSource, nextProvider).pipe(
        Effect.flatMap(syncProvider),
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
    const refreshAllInFlightRef = yield* Ref.make<Option.Option<RefreshAllCompletion>>(
      Option.none(),
    );

    // What the last full pass could see; a later manifest fetch does not reach providers by itself.
    const probedManifestUpdatedAt = yield* Ref.make(initialManifest.updatedAt);

    const refreshAll = Effect.fn("refreshAll")(function* () {
      yield* refreshHostPath;
      const claimed = yield* Ref.modify(
        refreshAllInFlightRef,
        (
          inFlight,
        ): readonly [
          { readonly owner: boolean; readonly completion: RefreshAllCompletion },
          Option.Option<RefreshAllCompletion>,
        ] => {
          if (Option.isSome(inFlight)) {
            return [{ owner: false, completion: inFlight.value }, inFlight];
          }
          const completion = Deferred.makeUnsafe<ReadonlyArray<ServerProvider>>();
          return [{ owner: true, completion }, Option.some(completion)];
        },
      );
      if (claimed.owner) {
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
            Ref.set(refreshAllInFlightRef, Option.none()).pipe(
              Effect.andThen(Deferred.done(claimed.completion, exit)),
            ),
          ),
          Effect.forkDetach,
        );
      }
      return yield* Deferred.await(claimed.completion);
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
            yield* instance.retryFailedUsage ?? Effect.void;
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
        const unavailableProviders = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<ProviderInstanceId, ProviderInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        for (const id of pendingBootUsage.keys()) {
          const active = nextByInstance.get(id);
          if (!active || !bootInstances.includes(active)) pendingBootUsage.delete(id);
        }
        // Snapshot issues at entry so an in-place change during async work below is still detected.
        const nextIssues = new Map(
          instances.map((instance) => [instance.instanceId, instance.optionalSecretIssues]),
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

        // Subscribe before reading so a probe completing mid-sync is observed by at least one path.
        for (const [, instance] of newlyAdded) {
          const source = buildSnapshotSource(instance);
          yield* Stream.runForEach(source.streamChanges, (provider) =>
            correlateSnapshotWithSource(source, provider).pipe(Effect.flatMap(syncProvider)),
          ).pipe(Effect.forkScoped);
          if (instance.workspaceRescans) {
            yield* Stream.runForEach(instance.workspaceRescans, (cwd) =>
              Queue.offer(workspaceRescans, { instance, cwd }),
            ).pipe(Effect.forkScoped);
          }
        }
        yield* Effect.yieldNow;

        yield* Effect.forEach(
          newlyAdded,
          ([, instance]) =>
            Effect.gen(function* () {
              const source = buildSnapshotSource(instance);
              const provider = yield* source.getSnapshot;
              // Boot shows the cached status until this instance's first check publishes a result.
              if (
                awaitingBootInstances.has(instance) &&
                (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false))
              ) {
                return yield* refreshCompatibility;
              }
              yield* correlateSnapshotWithSource(source, provider).pipe(
                Effect.flatMap(syncProvider),
              );
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        // A rename keeps the instance live, so its new label only arrives from a fresh read.
        const published = new Map(
          (yield* Ref.get(providersRef)).map((provider) => [provider.instanceId, provider]),
        );
        yield* Effect.forEach(
          carriedOver.values(),
          (instance) =>
            Effect.gen(function* () {
              // Its first check publishes the new label anyway; the placeholder must not replace the cache.
              if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) return;
              const provider = yield* instance.snapshot.getSnapshot;
              const previous = published.get(instance.instanceId);
              if (
                previous?.displayName !== provider.displayName ||
                previous?.accentColor !== provider.accentColor
              ) {
                yield* syncProvider(provider);
              }
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        yield* upsertProviders(unavailableProviders, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of newlyAdded) {
          nextSubs.set(instanceId, instance);
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        const previousIssues = yield* Ref.get(optionalSecretIssuesRef);
        let optionalIssuesChanged = previousIssues.size !== nextIssues.size;
        if (!optionalIssuesChanged) {
          for (const [instanceId, issues] of nextIssues) {
            if (!Equal.equals(previousIssues.get(instanceId), issues)) {
              optionalIssuesChanged = true;
              break;
            }
          }
        }
        yield* Ref.set(optionalSecretIssuesRef, nextIssues);

        const [previousProviders, providers] = yield* Ref.modify(
          providersRef,
          (previousProviders) => {
            const providers = withSameAccountMarks(
              orderProviderSnapshots(
                previousProviders.filter((provider) =>
                  knownInstanceIds.has(snapshotInstanceKey(provider)),
                ),
              ),
            );
            return [[previousProviders, providers] as const, providers];
          },
        );
        if (haveProvidersChanged(previousProviders, providers) || optionalIssuesChanged) {
          yield* PubSub.publish(changesPubSub, providers);
        }
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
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
      fallbackProviders.filter((_, index) => !awaitingBootInstances.has(bootInstances[index]!)),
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

    type UsageInquiry = {
      keys: ReadonlyArray<string>;
      staleObservations: (provider: ServerProvider) => ReadonlyArray<string>;
    };
    type UsageRead = {
      account: ReadonlyArray<string | undefined>;
      done: Deferred.Deferred<void>;
      inquiries: UsageInquiry[];
    };
    const usageReads = new Map<ProviderInstance, UsageRead>();
    const unresolvedUsageReads = new WeakMap<
      ProviderInstance,
      { account: ReadonlyArray<string | undefined>; attempts: Map<string, number> }
    >();
    const usageRetryDelayMs = 10 * 60_000;
    const sharedUsageRead = Effect.fn("ProviderRegistry.sharedUsageRead")(function* (
      instance: ProviderInstance,
      staleObservations: (provider: ServerProvider) => ReadonlyArray<string>,
    ) {
      const providers = yield* Ref.get(providersRef);
      const provider = providers.find((entry) => entry.instanceId === instance.instanceId);
      if (provider === undefined || !isAccountReady(provider)) {
        return Option.none();
      }
      const stale = staleObservations(provider);
      if (stale.length === 0) return Option.none();
      const limits = provider.usageLimits;
      // Unsupported limits may be external; they have no local meter to re-read.
      if (limits?.unavailable?.reason === "unsupported") return Option.none();
      const source = buildSnapshotSource(instance);
      const dedicatedRead = instance.snapshot.refreshUsage;
      if (dedicatedRead === undefined && limits === undefined) return Option.none();

      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const account = usageAccountIdentity(provider);
      const running = usageReads.get(instance);
      const inquiry = { keys: stale, staleObservations };
      if (running && Equal.equals(running.account, account)) {
        running.inquiries.push(inquiry);
        return Option.some(running.done);
      }
      const last = unresolvedUsageReads.get(instance);
      const attempts =
        last && Equal.equals(last.account, account) ? last.attempts : new Map<string, number>();
      for (const [key, at] of attempts) {
        if (now - at >= usageRetryDelayMs) attempts.delete(key);
      }
      if (stale.every((key) => attempts.has(key))) return Option.none();
      const done = Deferred.makeUnsafe<void>();
      const inquiries = [inquiry];
      usageReads.set(instance, { account, done, inquiries });
      unresolvedUsageReads.set(instance, { account, attempts });
      let updated: ServerProvider | undefined;
      const read = dedicatedRead
        ? dedicatedRead.pipe(Effect.andThen(source.getSnapshot))
        : source.refresh;
      yield* Effect.gen(function* () {
        const next = yield* read.pipe(Effect.timeoutOption("60 seconds"));
        if (Option.isNone(next) || usageReads.get(instance)?.done !== done) return;
        if ((yield* instanceRegistry.getInstance(instance.instanceId)) !== instance) return;
        const current = (yield* Ref.get(providersRef)).find(
          (row) => row.instanceId === instance.instanceId,
        );
        if (!current || !isAccountReady(current)) return;
        const currentAccount = usageAccountIdentity(current);
        if (
          !Equal.equals(currentAccount, account) &&
          !Equal.equals(currentAccount, usageAccountIdentity(next.value))
        )
          return;
        const snapshots = yield* syncProvider(
          yield* correlateSnapshotWithSource(source, next.value),
        );
        updated = snapshots.find((row) => row.instanceId === instance.instanceId);
      }).pipe(
        Effect.catchCause(recoverRefreshFailure),
        Effect.ensuring(
          Effect.sync(() => {
            if (usageReads.get(instance)?.done !== done) return;
            usageReads.delete(instance);
            const unresolved = new Set<string>();
            for (const { keys, staleObservations } of inquiries) {
              const after = updated && new Set(staleObservations(updated));
              for (const key of keys) {
                attempts.delete(key);
                if (!after || after.has(key)) unresolved.add(key);
              }
            }
            for (const key of unresolved) attempts.set(key, now);
          }).pipe(Effect.ensuring(Deferred.succeed(done, undefined))),
        ),
        Effect.interruptible,
        Effect.forkIn(serviceScope),
      );
      return Option.some(done);
    }, Effect.uninterruptible);

    const refreshUsageIfStale = Effect.fn("ProviderRegistry.refreshUsageIfStale")(function* ({
      instanceIds,
      staleObservations,
      waitMs,
    }: Parameters<ProviderRegistry["Service"]["refreshUsageIfStale"]>[0]) {
      yield* Effect.forEach(
        new Set(instanceIds),
        (instanceId) =>
          instanceRegistry.getInstance(instanceId).pipe(
            Effect.flatMap((instance) =>
              instance?.enabled ? sharedUsageRead(instance, staleObservations) : Effect.succeedNone,
            ),
            Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: Deferred.await })),
          ),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.timeoutOption(Math.max(0, waitMs)));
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

    const refreshWorkspaceSnapshot = Effect.fn("refreshWorkspaceSnapshot")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      readonly scanCwd?: string;
      readonly fresh?: boolean;
      // Set by an instance's own report that its workspace skills changed.
      readonly rescan?: ProviderInstance;
    }) {
      const workspaceSnapshotOf = (candidate: ServerProvider | undefined) =>
        candidate?.workspaceSnapshots?.find((s) => s.cwd === input.cwd);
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
        Effect.flatMap((scanBase) =>
          Effect.map(snapshotForCwd(input.scanCwd ?? input.cwd), (scopedSnapshot) => ({
            scanBase,
            scopedSnapshot,
          })),
        ),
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
                  const scanned = upsertProviderWorkspaceSnapshot(candidate, input.cwd, {
                    ...scopedSnapshot,
                    checkedAt: scannedAt,
                    // Without driver command discovery, retain previous commands after failed health checks and retry.
                    slashCommandsPending:
                      scopedSnapshot.slashCommandsPending ?? scopedSnapshot.status === "error",
                  });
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
        return yield* Deferred.await(claim.inFlight).pipe(Effect.andThen(Ref.get(providersRef)));
      }
      return yield* Fiber.join(claim.scan);
    });
    yield* Stream.runForEach(Stream.fromQueue(workspaceRescans), ({ instance, cwd }) =>
      refreshWorkspaceSnapshot({ instanceId: instance.instanceId, cwd, rescan: instance }).pipe(
        Effect.ignoreCause({ log: true }),
      ),
    ).pipe(Effect.forkScoped);

    const runtimeModeLimits = Effect.fn("ProviderRegistry.runtimeModeLimits")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly scanCwd: string;
    }) {
      const instance = yield* instanceRegistry.getInstance(input.instanceId);
      return instance?.runtimeModeLimitsForCwd === undefined
        ? []
        : yield* instance.runtimeModeLimitsForCwd(input.scanCwd);
    });

    const retryFailedUsage = Effect.fn("ProviderRegistry.retryFailedUsage")(function* (
      instanceId?: ProviderInstanceId,
    ) {
      for (const instance of yield* instanceRegistry.listInstances) {
        if (instanceId !== undefined && instance.instanceId !== instanceId) continue;
        if (instance.retryFailedUsage) yield* instance.retryFailedUsage;
      }
    });

    const invalidateModelCaches = Effect.fn("ProviderRegistry.invalidateModelCaches")(function* (
      input: Parameters<ProviderRegistry["Service"]["invalidateModelCaches"]>[0],
    ) {
      yield* manifestService.forceRefresh;
      const instances = yield* instanceRegistry.listInstances;
      yield* Effect.forEach(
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
            yield* Effect.forEach(
              latestProviderVersionCacheKeys(maintenance),
              latestVersions.invalidate,
              { discard: true },
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
    });

    const refreshModelCatalog = Effect.fn("ProviderRegistry.refreshModelCatalog")(function* () {
      const { updatedAt } = yield* manifestService.refreshOnDemand;
      // The first pass can be one that started before the fetch, so allow one more.
      for (let pass = 0; pass < 2; pass++) {
        if ((yield* Ref.get(probedManifestUpdatedAt)) === updatedAt) return;
        // A new model usually ships with the CLI release that supports it.
        yield* latestVersions.invalidateAll;
        yield* refreshAll();
      }
    });

    type FundingObservation = {
      readonly cwd: string;
      readonly model: string;
      readonly funding: NonNullable<ServerProvider["auth"]["funding"]>;
      readonly observedAt: number;
    };
    const workspaceReadings = new WeakMap<ServerProvider, FundingObservation[]>();
    type WorkspaceCatalogReading = {
      owner: ServerProvider;
      at: number;
      models: ServerProvider["models"];
    };
    type WorkspaceCatalogProbe = {
      owner: ServerProvider;
      done: Deferred.Deferred<ServerProvider["models"] | null>;
    };
    const activeCatalogProbes = new WeakMap<ProviderInstance, Map<string, WorkspaceCatalogProbe>>();
    const autoCatalogs = new WeakMap<ProviderInstance, Map<string, WorkspaceCatalogReading>>();
    const sameCatalogAccount = (a: ServerProvider, b: ServerProvider) =>
      Equal.equals(a.auth, b.auth) &&
      Equal.equals(usageAccountIdentity(a), usageAccountIdentity(b));
    return {
      getProviders: Ref.get(providersRef).pipe(Effect.flatMap(withBilling)),
      autoWorkspaceModels: Effect.fn("ProviderRegistry.autoWorkspaceModels")(function* ({
        provider,
        cwd,
        cachedOnly,
      }) {
        const instance = yield* instanceRegistry.getInstance(provider.instanceId);
        const readCatalog = instance?.autoCatalogForCwd;
        if (!instance || !readCatalog) return undefined;
        if (!cwd) return null;
        const live = () =>
          Ref.get(providersRef).pipe(
            Effect.map((providers) => providers.find((p) => p.instanceId === provider.instanceId)),
          );
        const current = yield* live();
        if (!instance.enabled || !current?.enabled || !sameCatalogAccount(current, provider))
          return null;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const readings = autoCatalogs.get(instance) ?? new Map<string, WorkspaceCatalogReading>();
        if (cachedOnly) {
          const reading = readings.get(cwd);
          return reading &&
            now >= reading.at &&
            now - reading.at <= 60_000 &&
            sameCatalogAccount(current, reading.owner)
            ? reading.models
            : null;
        }
        const probes =
          activeCatalogProbes.get(instance) ?? new Map<string, WorkspaceCatalogProbe>();
        const running = probes.get(cwd);
        const done =
          running && sameCatalogAccount(current, running.owner)
            ? running.done
            : Deferred.makeUnsafe<ServerProvider["models"] | null>();
        if (running?.done !== done) {
          const pending = { owner: current, done };
          probes.set(cwd, pending);
          activeCatalogProbes.set(instance, probes);
          readings.delete(cwd);
          autoCatalogs.set(instance, readings);
          // A caller can leave while another admission still depends on the native result.
          yield* Effect.gen(function* () {
            const scoped = yield* readCatalog.call(instance, cwd).pipe(
              Effect.timeout("8 seconds"),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
              ),
            );
            const active = yield* instanceRegistry.getInstance(provider.instanceId);
            const at = DateTime.toEpochMillis(yield* DateTime.now);
            const owner = yield* live();
            if (
              !scoped ||
              scoped.status !== "ready" ||
              !scoped.enabled ||
              !scoped.installed ||
              scoped.auth.status === "unauthenticated" ||
              (scoped.auth.loginExpiresAt && Date.parse(scoped.auth.loginExpiresAt) <= at) ||
              !Equal.equals(usageAccountIdentity(scoped), usageAccountIdentity(current)) ||
              scoped.instanceId !== provider.instanceId ||
              scoped.driver !== provider.driver ||
              !owner?.enabled ||
              !sameCatalogAccount(owner, current) ||
              active !== instance ||
              probes.get(cwd) !== pending
            )
              return null;
            const models = scoped.models.map((model) =>
              model.funding !== undefined
                ? model
                : { ...model, funding: scoped.auth.funding ?? ("unknown" as const) },
            );
            readings.set(cwd, { owner, models, at });
            if (readings.size > 32) readings.delete(readings.keys().next().value!);
            return models;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (probes.get(cwd) === pending) probes.delete(cwd);
              }),
            ),
            Deferred.into(done),
            Effect.interruptible,
            Effect.forkIn(serviceScope, { startImmediately: true }),
          );
        }
        const models = yield* Effect.interruptible(Deferred.await(done));
        if (!models || (yield* instanceRegistry.getInstance(provider.instanceId)) !== instance)
          return null;
        const owner = yield* live();
        return owner?.enabled && sameCatalogAccount(owner, current) ? models : null;
      }, Effect.uninterruptible),
      observedWorkspaceFunding: Effect.fn("ProviderRegistry.observedWorkspaceFunding")(function* ({
        provider,
        cwd,
        model,
      }) {
        // getProviders decorates Claude API credit accounts with their balance; the reading belongs
        // to the undecorated snapshot it was taken from.
        const current = (yield* Ref.get(providersRef)).find(
          (row) => row.instanceId === provider.instanceId,
        );
        if (
          !current ||
          (current !== provider &&
            !Equal.equals(
              { ...current, payPerUse: undefined },
              { ...provider, payPerUse: undefined },
            ))
        )
          return "unknown";
        const reading = workspaceReadings
          .get(current)
          ?.find((row) => row.cwd === cwd && row.model === model);
        const age = reading && DateTime.toEpochMillis(yield* DateTime.now) - reading.observedAt;
        return reading && age !== undefined && age >= 0 && age <= 60_000
          ? reading.funding
          : "unknown";
      }),
      observeAutoStartAccount: Effect.fn("ProviderRegistry.observeAutoStartAccount")(
        function* (id) {
          const instance = yield* instanceRegistry.getInstance(id);
          if (!instance?.enabled) return null;
          const source = buildSnapshotSource(instance);
          const fresh = yield* source.refresh.pipe(
            Effect.flatMap((row) => correlateSnapshotWithSource(source, row)),
            Effect.timeout(instance.autoStartAccountTimeoutMs ?? 8_000),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
            ),
          );
          if (fresh === null || !(yield* isCurrentInstance(instance))) return null;
          if (!fresh.enabled || fresh.status !== "ready") return null;
          const providers = yield* syncProvider(fresh);
          const current = providers.find((row) => row.instanceId === id);
          return current?.usageLimits ? { ...fresh, usageLimits: current.usageLimits } : fresh;
        },
      ),
      confirmAutoCredentialOwner: Effect.fn("ProviderRegistry.confirmAutoCredentialOwner")(
        function* (provider) {
          const instance = yield* instanceRegistry.getInstance(provider.instanceId);
          if (!instance?.enabled) return false;
          if (!instance.confirmCredentialOwner) return undefined;
          const fingerprint = provider.usageLimits?.credentialFingerprint;
          if (!fingerprint || !(yield* confirmCredential(instance, fingerprint))) return false;
          const current = (yield* Ref.get(providersRef)).find(
            (p) => p.instanceId === provider.instanceId,
          );
          return (
            current?.enabled === true &&
            current.status === "ready" &&
            sameCatalogAccount(current, provider)
          );
        },
      ),
      fundingForWorkspace: Effect.fn("ProviderRegistry.fundingForWorkspace")(function* (input) {
        const instance = yield* instanceRegistry.getInstance(input.provider.instanceId);
        if (!instance?.enabled || !instance.fundingForWorkspace) return "unknown";
        const funding = yield* instance.fundingForWorkspace(input).pipe(
          Effect.timeout("8 seconds"),
          Effect.catchCause(() => Effect.succeed("unknown" as const)),
        );
        const current = (yield* Ref.get(providersRef)).find(
          (row) => row.instanceId === input.provider.instanceId,
        );
        const matches =
          instance === (yield* instanceRegistry.getInstance(input.provider.instanceId)) &&
          current?.enabled &&
          current.status === "ready" &&
          Equal.equals(current.auth, input.provider.auth) &&
          Equal.equals(usageAccountIdentity(current), usageAccountIdentity(input.provider)) &&
          current.models.some((model) => model.slug === input.model) &&
          Equal.equals(
            current.models.find((model) => model.slug === input.model),
            input.provider.models.find((model) => model.slug === input.model),
          );
        if (!matches || !current) return "unknown";
        const prior = workspaceReadings.get(current) ?? [];
        const observedAt = DateTime.toEpochMillis(yield* DateTime.now);
        workspaceReadings.set(current, [
          { cwd: input.cwd, model: input.model, funding, observedAt },
          ...prior.filter((row) => row.cwd !== input.cwd || row.model !== input.model).slice(0, 31),
        ]);
        return funding;
      }),
      refresh: (provider?: ProviderDriverKind) =>
        refresh(provider).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withBilling),
        ),
      refreshInstance: (instanceId: ProviderInstanceId) =>
        refreshInstance(instanceId).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withBilling),
        ),
      refreshUsageIfStale: (input) => refreshUsageIfStale(input).pipe(Effect.flatMap(withBilling)),
      reloadSecretsAndRefresh: (instanceId?: ProviderInstanceId) =>
        reloadSecretsAndRefresh(instanceId).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withBilling),
        ),
      rebuildMissingAndRefresh: rebuildMissingAndRefresh().pipe(
        Effect.catchCause(recoverRefreshFailure),
        Effect.flatMap(withBilling),
      ),
      applySecretAndRefresh: (reference: SecretReference, value: string) =>
        applySecretAndRefresh(reference, value).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withBilling),
        ),
      refreshWorkspaceSnapshot: (input) =>
        refreshWorkspaceSnapshot(input).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withBilling),
        ),
      refreshAfterUpdate: (...args) =>
        refreshAfterUpdate(...args).pipe(Effect.flatMap(withBilling)),
      runtimeModeLimits,
      retryFailedUsage,
      invalidateModelCaches,
      refreshModelCatalog: refreshModelCatalog().pipe(
        Effect.catchCause(recoverRefreshFailure),
        Effect.asVoid,
      ),
      getProviderMaintenanceCapabilitiesForInstance,
      setProviderMaintenanceActionState,
      get streamChanges() {
        const snapshots = Stream.fromPubSub(changesPubSub);
        return (
          Option.isSome(apiCredit)
            ? Stream.merge(
                snapshots,
                apiCredit.value.changes.pipe(Stream.mapEffect(() => Ref.get(providersRef))),
              )
            : snapshots
        ).pipe(Stream.mapEffect(withBilling));
      },
    } satisfies ProviderRegistry["Service"];
  }),
);
