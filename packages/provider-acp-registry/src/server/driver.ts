import {
  officialAcpRegistryIconUrlForAgentId,
  resolveOfficialAcpRegistryIconUrl,
  AcpRegistryOperationError,
  type AcpRegistryProbeModel,
} from "@t3tools/contracts/acpRegistry";
import type { CustomModelSetting } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { AcpRegistrySettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import type { AcpRegistryAdapterDriverEnv } from "./adapter.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  makeManagedServerProvider,
  ExplicitProviderRefresh,
  type ProviderRefreshIntent,
} from "@t3tools/provider-core/server/managedProvider";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import {
  providerModelsFromSettings,
  providerProbeEnvironment,
} from "@t3tools/provider-core/server/snapshotProbe";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  type AcpRegistryAvailableCommands,
  type AcpRegistryConfigurationProbe,
  type AcpRegistryConfigurationProbeResult,
  type AcpRegistryLiveConfiguration,
  type AcpRegistryModelDiscovery,
} from "./probe.ts";
import { makeAcpRegistrySessionPages } from "./sessionPages.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistryAuthenticationState from "./authenticationState.ts";
import {
  acpRegistryCurrentModelOptions,
  acpRegistryModelsToDiscover,
  makeAcpRegistryLearnedModelOptionsStore,
  withAcpRegistryLearnedModelOptions,
} from "./learnedModelOptions.ts";
import { isAcpSessionAccessDenied } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Fiber from "effect/Fiber";
import * as ProviderSessionAccessChanges from "@t3tools/provider-core/server/ProviderSessionAccessChanges";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

const DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
// Cache only successful authenticated probes so sign-in changes remain visible.
const PROBE_SUCCESS_TTL_MS = 15 * 60 * 1_000;
const PROBE_PROVISIONAL_TTL_MS = 30 * 1_000;
// An agent that always reports one model should stop costing a startup every 30 seconds.
const PROBE_PROVISIONAL_MAX_TTL_MS = 5 * 60 * 1_000;
const REGISTRY_REFRESH_FAILURE_BACKOFF_MS = 60 * 1_000;

const loadProbe = Effect.fn("AcpRegistryDriver.loadProbe")(function (
  reason: AcpRegistryOperationError["reason"],
) {
  return Effect.tryPromise({
    try: () => import("./probe.ts"),
    catch: (cause) =>
      new AcpRegistryOperationError({
        reason,
        message: "Could not load the ACP Registry module.",
        cause,
      }),
  });
});

function hasProvisionalCatalog(provider: ServerProvider): boolean {
  return provider.models.filter((model) => !model.isCustom).length <= 1;
}

export function acpRegistryProbeTtlMs(provider: ServerProvider, provisionalProbes = 0): number {
  if (!hasProvisionalCatalog(provider)) return PROBE_SUCCESS_TTL_MS;
  const streak = Math.max(1, provisionalProbes);
  return Math.min(
    PROBE_PROVISIONAL_TTL_MS * 2 ** Math.min(streak - 1, 10),
    PROBE_PROVISIONAL_MAX_TTL_MS,
  );
}

interface AcpRegistryEnrichmentCache {
  readonly generation: number;
  readonly entry: {
    readonly provider: ServerProvider;
    readonly probeStartLiveRevision?: number;
    readonly launchIdentity?: string;
    readonly expiresAt: number;
    /** Consecutive probes that found at most one model; drives the backoff. */
    readonly provisionalProbes?: number;
  } | null;
}

export function isAcpRegistryCacheValid(
  entry: NonNullable<AcpRegistryEnrichmentCache["entry"]>,
  inspectedVersion: string | null,
  local: boolean,
  now: number,
  inspectedLaunchIdentity?: string,
): boolean {
  return (
    entry.expiresAt > now &&
    ((local && inspectedVersion === null) || entry.provider.version === inspectedVersion) &&
    (inspectedLaunchIdentity === undefined || entry.launchIdentity === inspectedLaunchIdentity)
  );
}

export function updateAcpRegistryEnrichmentCache(input: {
  readonly cache: AcpRegistryEnrichmentCache;
  readonly configuration: AcpRegistryLiveConfiguration;
  readonly customModels: ReadonlyArray<CustomModelSetting>;
  readonly now: number;
}): AcpRegistryEnrichmentCache {
  const { cache, configuration, customModels, now } = input;
  if (cache.entry === null) {
    // Only a live catalog update advances the epoch; options-only updates must not discard an in-flight probe.
    return configuration.models.length > 0 ? { ...cache, generation: cache.generation + 1 } : cache;
  }
  const provider = applyAcpRegistryLiveConfiguration(
    cache.entry.provider,
    configuration,
    customModels,
  );
  if (Equal.equals(provider, cache.entry.provider)) return cache;
  const catalogChanged = !Equal.equals(
    cache.entry.provider.models.filter((model) => !model.isCustom).map((model) => model.slug),
    provider.models.filter((model) => !model.isCustom).map((model) => model.slug),
  );
  const provisionalProbes = hasProvisionalCatalog(provider)
    ? (cache.entry.provisionalProbes ?? 0)
    : 0;
  return {
    ...cache,
    // Advance the epoch and renew TTL only when the live session actually changed the model catalog.
    generation: catalogChanged ? cache.generation + 1 : cache.generation,
    entry: {
      ...cache.entry,
      provider,
      provisionalProbes,
      expiresAt: catalogChanged
        ? now + acpRegistryProbeTtlMs(provider, provisionalProbes)
        : cache.entry.expiresAt,
    },
  };
}
const EMPTY_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

function modelsFromDiscovery(
  discovery:
    | Pick<
        AcpRegistryLiveConfiguration,
        "models" | "currentModelId" | "configOptions" | "modelOptionIds"
      >
    | undefined,
  customModels: ReadonlyArray<CustomModelSetting>,
  previousModels: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  const discovered = discovery?.models ?? [];
  const capabilities =
    discovery === undefined || discovery.configOptions.length === 0
      ? EMPTY_CAPABILITIES
      : createModelCapabilities({ optionDescriptors: discovery.configOptions });
  // Model-specific options describe only the session's current model; other
  // models keep the shared ones plus what an earlier session reported for them.
  const modelOptionIds = new Set(discovery?.modelOptionIds ?? []);
  const shared = (discovery?.configOptions ?? []).filter(
    (descriptor) => !modelOptionIds.has(descriptor.id),
  );
  const sharedIds = new Set(shared.map((descriptor) => descriptor.id));
  const capabilitiesFor = ({ id: slug, reasoningEffort }: AcpRegistryProbeModel) => {
    if (slug === discovery?.currentModelId) return capabilities;
    // The levels a model advertises replace the ones an earlier session reported.
    const own = (
      previousModels.find((model) => model.slug === slug)?.capabilities?.optionDescriptors ?? []
    ).filter(
      (descriptor) =>
        !sharedIds.has(descriptor.id) &&
        (reasoningEffort === undefined ||
          descriptor.type !== "select" ||
          descriptor.role !== "reasoning"),
    );
    const optionDescriptors = [...shared, ...own, ...(reasoningEffort ? [reasoningEffort] : [])];
    return optionDescriptors.length === 0
      ? EMPTY_CAPABILITIES
      : createModelCapabilities({ optionDescriptors });
  };
  const builtInModels: ReadonlyArray<ServerProviderModel> =
    discovered.length === 0
      ? [
          {
            slug: "default",
            name: "Default",
            isCustom: false,
            isDefault: true,
            capabilities,
          },
        ]
      : discovered.map((model) => ({
          slug: model.id,
          name: model.name,
          isCustom: false,
          ...(model.id === discovery?.currentModelId ? { isDefault: true } : {}),
          capabilities: capabilitiesFor(model),
        }));
  return providerModelsFromSettings(builtInModels, customModels, capabilities);
}

function withAudioInput(
  models: ReadonlyArray<ServerProviderModel>,
  supported: boolean,
): ReadonlyArray<ServerProviderModel> {
  if (models.every((model) => (model.supportsAudioInput === true) === supported)) return models;
  return models.map(({ supportsAudioInput: _previous, ...model }) =>
    supported ? { ...model, supportsAudioInput: true } : model,
  );
}

function acpRegistrySnapshotReadiness(
  inspection:
    | AcpRegistrySupport.AcpRegistryInspection
    | { readonly status: "failed"; readonly message: string },
): Pick<ServerProvider, "installed" | "version" | "status" | "message"> {
  switch (inspection.status) {
    case "ready":
      return { installed: true, version: inspection.version, status: "ready" };
    case "unconfigured":
      return {
        installed: false,
        version: null,
        status: "warning",
        message:
          "Select an ACP Registry agent or configure a local ACP executable before starting a thread.",
      };
    case "not_found":
      return {
        installed: false,
        version: null,
        status: "error",
        message: `ACP Registry does not contain agent '${inspection.agentId}'.`,
      };
    case "unsupported":
      return {
        installed: false,
        version: inspection.version,
        status: "error",
        message: `ACP Registry agent '${inspection.agentId}' has no compatible distribution for this environment.`,
      };
    case "missing_runner":
      return {
        installed: false,
        version: inspection.version,
        status: "error",
        message:
          inspection.distribution === "local"
            ? "Local ACP executable is not available on this environment's PATH."
            : `ACP executable '${inspection.runner}' is not available on this environment's PATH.`,
      };
    case "unprepared":
      return {
        installed: false,
        version: inspection.version,
        status: "warning",
        message: `ACP Registry agent '${inspection.agentId}' has not been prepared on this environment.`,
      };
    case "failed":
      return {
        installed: false,
        version: null,
        status: "error",
        message: inspection.message,
      };
  }
}

interface SnapshotIdentity {
  readonly instanceId: ProviderInstance["instanceId"];
  readonly displayName: string | undefined;
  readonly accentColor: string | undefined;
  readonly continuationKey: string;
}

function baseSnapshot(
  input: SnapshotIdentity & {
    readonly settings: AcpRegistrySettings;
    readonly checkedAt: string;
    readonly installed: boolean;
    readonly version: string | null;
    readonly status: ServerProvider["status"];
    readonly auth: ServerProvider["auth"];
    readonly documentationUrl?: string;
    readonly message?: string;
    readonly probe?: AcpRegistryConfigurationProbeResult;
    readonly probeError?: AcpRegistryOperationError;
  },
): ServerProvider {
  const iconUrl =
    input.settings.source === "local"
      ? null
      : (resolveOfficialAcpRegistryIconUrl(input.probe?.probe.icon) ??
        officialAcpRegistryIconUrlForAgentId(input.settings.agentId));
  return {
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    continuation: { groupKey: input.continuationKey },
    enabled: input.settings.enabled,
    installed: input.installed,
    version: input.version,
    status: input.settings.enabled ? input.status : "disabled",
    auth: {
      ...input.auth,
      canLogout: input.auth.canLogout ?? input.probeError?.canLogout ?? false,
    },
    checkedAt: input.checkedAt,
    setup: {
      canInstall: false,
      ...(input.documentationUrl ? { documentationUrl: input.documentationUrl } : {}),
      canAuthenticate:
        input.installed &&
        (input.probe
          ? input.probe.probe.authMethods.length > 0
          : input.settings.source === "local"
            ? (input.probeError?.authMethods?.length ?? 0) > 0
            : input.settings.agentId.length > 0),
    },
    ...(input.message ? { message: input.message } : {}),
    models: withAudioInput(
      modelsFromDiscovery(input.probe?.probe, input.settings.customModels),
      input.probe?.supportsAudioInput === true,
    ),
    ...(input.probe === undefined
      ? input.probeError?.nativeSessions === undefined
        ? {}
        : {
            nativeSessions: input.probeError.nativeSessions,
            ...(input.probeError.configurableProviders === undefined
              ? {}
              : { configurableProviders: input.probeError.configurableProviders }),
          }
      : {
          nativeSessions: {
            canList: input.probe.probe.sessionManagement.canList,
            canLoad: input.probe.probe.sessionManagement.canLoad,
            canResume: input.probe.probe.sessionManagement.canResume,
            canDelete: input.probe.probe.sessionManagement.canDelete,
          },
          configurableProviders: input.probe.probe.sessionManagement.canConfigureProviders,
        }),
    slashCommands: input.probe?.slashCommands ?? [],
    skills: input.probe?.skills ?? [],
  };
}

function applyAcpRegistryAvailableCommands(
  provider: ServerProvider,
  commands: Option.Option<AcpRegistryAvailableCommands>,
): ServerProvider {
  return Option.match(commands, {
    onNone: () => provider,
    onSome: ({ slashCommands, skills }) => ({ ...provider, slashCommands, skills }),
  });
}

export function applyAcpRegistryLiveConfiguration(
  provider: ServerProvider,
  configuration: AcpRegistryLiveConfiguration,
  customModels: ReadonlyArray<CustomModelSetting>,
  previousModels: ReadonlyArray<ServerProviderModel> = provider.models,
): ServerProvider {
  const { message: _staleProbeMessage, ...snapshot } = provider;
  // session/load may omit models (Kimi returns `{}`); keep the probed list
  // and apply any live option descriptors to it.
  const probedModels = provider.models.filter((model) => !model.isCustom);
  // A cold-start session can report one placeholder model before its catalog
  // settles, while the probe may already have observed the full catalog. A
  // single model enumerated by an explicit select is not that fallback but
  // the agent's deliberate statement, so it wins over the probe catalog.
  const liveCatalogIsProvisional =
    configuration.models.length === 1 &&
    !configuration.modelsFromModelSelect &&
    probedModels.length > 1;
  const useLiveCatalog =
    configuration.models.length > 1 ||
    (configuration.models.length === 1 && !liveCatalogIsProvisional);
  const selectedProbedModelId =
    configuration.currentModelId !== null &&
    probedModels.some((model) => model.slug === configuration.currentModelId)
      ? configuration.currentModelId
      : (probedModels.find((model) => model.isDefault)?.slug ?? null);
  const discovery = useLiveCatalog
    ? configuration
    : {
        ...configuration,
        models: probedModels.map((model) => ({
          id: model.slug,
          name: model.name,
          description: null,
        })),
        currentModelId: selectedProbedModelId,
      };
  return {
    ...snapshot,
    status: provider.enabled ? "ready" : provider.status,
    models: withAudioInput(
      !useLiveCatalog && configuration.configOptions.length === 0
        ? withAcpRegistryDefaultModel(provider.models, selectedProbedModelId)
        : modelsFromDiscovery(
            discovery,
            customModels,
            previousModels.filter((model) => !model.isCustom),
          ),
      configuration.supportsAudioInput === true,
    ),
  };
}

function withAcpRegistryDefaultModel(
  models: ReadonlyArray<ServerProviderModel>,
  currentModelId: string | null,
): ReadonlyArray<ServerProviderModel> {
  if (currentModelId === null) return models;
  let changed = false;
  const next = models.map((model) => {
    if (model.isCustom) return model;
    const isDefault = model.slug === currentModelId;
    if ((model.isDefault ?? false) === isDefault) return model;
    changed = true;
    const { isDefault: _previous, ...rest } = model;
    return isDefault ? { ...rest, isDefault: true } : rest;
  });
  return changed ? next : models;
}

function applyAcpRegistryUrlAuthAction(
  provider: ServerProvider,
  action: Option.Option<NonNullable<ServerProvider["auth"]["action"]>>,
): ServerProvider {
  const { action: _previousAction, ...auth } = provider.auth;
  return {
    ...provider,
    auth: Option.match(action, {
      onNone: () => auth,
      onSome: (nextAction) => ({ ...auth, action: nextAction }),
    }),
  };
}

const buildInitialAcpRegistrySnapshot = Effect.fn("AcpRegistryDriver.buildInitialSnapshot")(
  function* (input: SnapshotIdentity & { readonly settings: AcpRegistrySettings }) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return baseSnapshot({
      ...input,
      checkedAt,
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: input.settings.enabled
        ? "Checking ACP Registry agent readiness..."
        : "ACP Registry is disabled in T3 Code settings.",
    });
  },
);

export function buildCheckedAcpRegistrySnapshot(
  input: SnapshotIdentity & {
    readonly settings: AcpRegistrySettings;
    readonly checkedAt: string;
    readonly inspection:
      | AcpRegistrySupport.AcpRegistryInspection
      | { readonly status: "failed"; readonly message: string };
    readonly probe?: AcpRegistryConfigurationProbeResult;
    readonly probeError?: AcpRegistryOperationError;
  },
): ServerProvider {
  const readiness = acpRegistrySnapshotReadiness(input.inspection);
  const probeFailed = input.probeError !== undefined;
  const advertisedAuthMethod =
    input.probeError?.reason === "authentication_failed"
      ? (input.probeError.authMethods?.find(
          (method) => method.id === input.settings.authMethodId,
        ) ?? input.probeError.authMethods?.[0])
      : undefined;
  const authenticationMessage = advertisedAuthMethod
    ? advertisedAuthMethod.type === "terminal" && advertisedAuthMethod.command
      ? `Sign in in provider settings using "${advertisedAuthMethod.name}". The login terminal runs on this environment.`
      : advertisedAuthMethod.type === "env_var" &&
          (advertisedAuthMethod.envVarNames?.length ?? 0) > 0
        ? `Set ${advertisedAuthMethod.envVarNames!.join(", ")} under this instance's environment variables in provider settings. T3 Code will detect it on the next provider refresh.`
        : `Sign in in provider settings using "${advertisedAuthMethod.name}".`
    : undefined;
  return baseSnapshot({
    ...input,
    ...(input.inspection.status === "ready" && input.inspection.documentationUrl
      ? { documentationUrl: input.inspection.documentationUrl }
      : {}),
    installed: readiness.installed,
    version:
      input.settings.source === "local"
        ? (input.probe?.probe.agentVersion ?? input.probeError?.agentVersion ?? readiness.version)
        : readiness.version,
    // Failed discovery is a warning: an installed agent may still run real turns.
    status: probeFailed ? "warning" : readiness.status,
    auth: input.probe
      ? {
          // Discovery sessions and an empty auth-method list do not prove sign-in.
          status: "unknown",
          canLogout: input.probe.probe.sessionManagement.canLogout,
        }
      : input.probeError?.reason === "authentication_failed"
        ? {
            status: "unauthenticated",
            ...(advertisedAuthMethod
              ? { type: advertisedAuthMethod.type, label: advertisedAuthMethod.name }
              : {}),
            ...(input.probeError.authAction === undefined
              ? {}
              : { action: input.probeError.authAction }),
          }
        : { status: "unknown" },
    ...(input.probeError
      ? { message: authenticationMessage ?? input.probeError.message }
      : readiness.message
        ? { message: readiness.message }
        : {}),
  });
}

const checkAcpRegistryProviderStatus = Effect.fn("AcpRegistryDriver.checkProviderStatus")(
  function* <Requirements>(
    input: SnapshotIdentity & {
      readonly settings: AcpRegistrySettings;
      readonly cwd: string;
      readonly environment: NodeJS.ProcessEnv;
      readonly modelDiscovery?: Omit<AcpRegistryModelDiscovery, "onProbed"> & {
        readonly onProbed: (provider: ServerProvider) => Effect.Effect<ReadonlyArray<string>>;
      };
    },
    probeConfiguration: AcpRegistryConfigurationProbe<Requirements>,
  ): Effect.fn.Return<ServerProvider, never, AcpRegistrySupport.AcpRegistryCatalog | Requirements> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (!input.settings.enabled) {
      return yield* buildInitialAcpRegistrySnapshot(input);
    }
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const inspected = yield* Effect.result(catalog.inspect(input.settings, input.environment));
    if (Result.isFailure(inspected)) {
      return buildCheckedAcpRegistrySnapshot({
        ...input,
        checkedAt,
        inspection: {
          status: "failed",
          message: `Could not inspect ACP Registry agent: ${inspected.failure.message}`,
        },
      });
    }
    if (inspected.success.status !== "ready") {
      return buildCheckedAcpRegistrySnapshot({
        ...input,
        checkedAt,
        inspection: inspected.success,
      });
    }
    const inspection = inspected.success;
    const modelDiscovery = input.modelDiscovery;
    const probed = yield* Effect.result(
      probeConfiguration({
        instanceId: input.instanceId,
        settings: input.settings,
        cwd: input.cwd,
        environment: providerProbeEnvironment(input.environment),
        ...(modelDiscovery === undefined
          ? {}
          : {
              modelDiscovery: {
                onProbed: (probe) =>
                  modelDiscovery.onProbed(
                    buildCheckedAcpRegistrySnapshot({ ...input, checkedAt, inspection, probe }),
                  ),
                onDiscovered: modelDiscovery.onDiscovered,
              },
            }),
      }),
    );
    return Result.isFailure(probed)
      ? buildCheckedAcpRegistrySnapshot({
          ...input,
          checkedAt,
          inspection: inspected.success,
          probeError: probed.failure,
        })
      : buildCheckedAcpRegistrySnapshot({
          ...input,
          checkedAt,
          inspection: inspected.success,
          probe: probed.success,
        });
  },
);

const checkAcpRegistryProviderReadiness = Effect.fn("AcpRegistryDriver.checkProviderReadiness")(
  function* (
    input: SnapshotIdentity & {
      readonly settings: AcpRegistrySettings;
      readonly environment: NodeJS.ProcessEnv;
    },
  ): Effect.fn.Return<ServerProvider, never, AcpRegistrySupport.AcpRegistryCatalog> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (!input.settings.enabled) {
      return yield* buildInitialAcpRegistrySnapshot(input);
    }
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const inspected = yield* Effect.result(catalog.inspect(input.settings, input.environment));
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...input,
      checkedAt,
      inspection: Result.isFailure(inspected)
        ? {
            status: "failed",
            message: `Could not inspect ACP Registry agent: ${inspected.failure.message}`,
          }
        : inspected.success,
    });
    return inspected._tag === "Success" && inspected.success.status === "ready"
      ? {
          ...snapshot,
          message: "Checking ACP authentication, models, and commands in the background...",
        }
      : snapshot;
  },
);

export type AcpRegistryDriverEnv =
  | AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator
  | AcpRegistryAdapterDriverEnv
  | Digest.Digest
  | ProviderHost.ProviderHost;

export const AcpRegistryDriver: ProviderDriver<AcpRegistrySettings, AcpRegistryDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "ACP Registry",
    snapshotOmitsDisplayName: true,
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: AcpRegistrySettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("AcpRegistryDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const accessChanges = yield* Effect.serviceOption(
      ProviderSessionAccessChanges.ProviderSessionAccessChanges,
    );
    const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
    yield* coordinator.clearAvailableCommands(instanceId);
    yield* coordinator.clearLiveConfiguration(instanceId);
    yield* Effect.addFinalizer(() =>
      coordinator
        .clearAvailableCommands(instanceId)
        .pipe(Effect.andThen(coordinator.clearLiveConfiguration(instanceId))),
    );
    const random = yield* SecureRandom.SecureRandom;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hostEnvironment = yield* HostProcess.Environment;
    const terminalAuthentication = Option.isSome(
      yield* Effect.serviceOption(PtyAdapter.PtyAdapter),
    );
    const host = yield* ProviderHost.ProviderHost;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const identity = {
      instanceId,
      displayName,
      accentColor,
      continuationKey: continuationIdentity.continuationKey,
    };
    const effectiveConfig = { ...config, enabled } satisfies AcpRegistrySettings;
    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      hostEnvironment,
    );
    const confirmedAuthentication =
      yield* AcpRegistryAuthenticationState.makeAcpRegistryAuthenticationState({
        cacheDir: host.paths.providerStatusCacheDir,
        instanceId,
        settings: effectiveConfig,
        environment,
        processEnvironment,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "Could not read the saved ACP session access state.",
              cause,
            }),
        ),
      );
    const sessionExtraRoots = (id: string, threadId?: ThreadId) =>
      host.nativeSessionExtraRoots?.(instanceId, id, threadId) ?? Effect.succeed(null);
    const verifySessionRead = Effect.fn("AcpRegistryDriver.verifySessionRead")(function* (
      id: string,
      directory?: string,
      threadId?: ThreadId,
      source: "reconnect" | "probe" = "reconnect",
    ) {
      const cwd = confirmedAuthentication.sessionDirectory(id, directory) ?? host.paths.cwd;
      const record = yield* confirmedAuthentication.beginVerification(
        id,
        cwd,
        source === "reconnect",
      );
      const { makeAcpRegistryManagementRuntime } = yield* loadProbe("probe_failed").pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterProtocolError({
              driver: DRIVER_KIND,
              detail: "Could not load the ACP Registry module to verify conversation access.",
              cause,
            }),
        ),
      );
      return yield* makeAcpRegistryManagementRuntime({
        ...identity,
        settings: effectiveConfig,
        environment:
          source === "probe" ? providerProbeEnvironment(processEnvironment) : processEnvironment,
        cwd,
        terminalAuthentication,
        sessionExtraRoots: (id) => sessionExtraRoots(id, threadId),
      }).pipe(
        Effect.flatMap((runtime) => runtime.verifyReadAccess(id, cwd)),
        Effect.scoped,
        Effect.retry({ times: 1, while: (cause) => cause._tag === "AcpTransportError" }),
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.andThen(record("readable")),
        Effect.catch((cause) =>
          isAcpSessionAccessDenied(cause)
            ? record("denied")
            : Effect.fail(
                new ProviderAdapterProtocolError({
                  driver: DRIVER_KIND,
                  detail: "Could not verify access to this conversation. Try again.",
                  cause,
                }),
              ),
        ),
      );
    }, Effect.scoped);
    const lazyAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ AcpRegistryAdapterDriver }) =>
        AcpRegistryAdapterDriver.create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config,
          guardSessionAccess: confirmedAuthentication.guardSessionAccess,
          isSessionAccessDenied: confirmedAuthentication.isSessionAccessDenied,
        }),
    });
    const orchestrationAdapter = {
      ...lazyAdapter,
      isSessionAccessDenied: confirmedAuthentication.isSessionAccessDenied,
      verifySessionRead,
      canSendToSession: confirmedAuthentication.canSendToSession,
    };
    const readinessInput = {
      ...identity,
      settings: effectiveConfig,
      environment: processEnvironment,
    };
    // Refreshes rebuild the snapshot from the probe, so per-model options
    // reported by sessions and probe discovery are kept here and on disk.
    const learnedModelOptions = yield* makeAcpRegistryLearnedModelOptionsStore({
      cacheDir: host.paths.providerStatusCacheDir,
      instanceId,
      settings: effectiveConfig,
    });
    const applyLiveConfiguration = Effect.fn("AcpRegistryDriver.applyLiveConfiguration")(function* (
      provider: ServerProvider,
      configuration: AcpRegistryLiveConfiguration,
    ) {
      const reported = acpRegistryCurrentModelOptions(configuration);
      if (reported !== undefined) {
        yield* learnedModelOptions.learn(reported.modelId, reported.options, "live");
      }
      return withAcpRegistryLearnedModelOptions(
        applyAcpRegistryLiveConfiguration(provider, configuration, effectiveConfig.customModels),
        yield* learnedModelOptions.get,
      );
    });
    // Tracks the latest live revision already applied so restarting enrichSnapshot skips replaying it.
    const lastObservedLiveRevision = yield* Ref.make(0);
    // Retains the last settled catalog so readiness stays populated after a probe clears live state.
    const lastAcceptedCatalog = yield* Ref.make<ReadonlyArray<ServerProviderModel> | null>(null);
    // The model a live session reported as current, kept after a fresh probe clears that session's
    // configuration: the probe runs in the server's directory, which may not choose the same model.
    const lastLiveModelId = yield* Ref.make<string | null>(null);
    const forgetAcceptedCatalog = Ref.set(lastAcceptedCatalog, null).pipe(
      Effect.andThen(Ref.set(lastLiveModelId, null)),
    );
    const enrichmentCache = yield* Ref.make<AcpRegistryEnrichmentCache>({
      generation: 0,
      entry: null,
    });
    const observeLiveRevision = (revision: number) =>
      Ref.update(lastObservedLiveRevision, (current) => Math.max(current, revision));
    const isSyntheticDefaultOnly = (models: ReadonlyArray<ServerProviderModel>) => {
      const builtIn = models.filter((model) => !model.isCustom);
      return builtIn.length === 0 || (builtIn.length === 1 && builtIn[0]?.slug === "default");
    };
    const clearLearnedModels = learnedModelOptions.clear;
    const withLiveRuntimeState = Effect.fn("AcpRegistryDriver.withLiveRuntimeState")(function* (
      input: ServerProvider,
    ) {
      if (input.auth.status === "unauthenticated") {
        yield* confirmedAuthentication.set(false);
        yield* forgetAcceptedCatalog;
      }
      if (input.installed) yield* learnedModelOptions.setVersion(input.version);
      const cached = (yield* Ref.get(enrichmentCache)).entry;
      const provider =
        input.enabled &&
        input.installed &&
        input.auth.status === "unknown" &&
        (yield* confirmedAuthentication.get)
          ? { ...input, auth: { ...input.auth, status: "authenticated" as const } }
          : input;
      const withAcceptedFallback = Effect.fnUntraced(function* (candidate: ServerProvider) {
        const learned = yield* learnedModelOptions.get;
        const accepted = yield* Ref.get(lastAcceptedCatalog);
        if (
          accepted !== null &&
          candidate.enabled &&
          candidate.installed &&
          candidate.auth.status !== "unauthenticated" &&
          isSyntheticDefaultOnly(candidate.models)
        ) {
          const custom = candidate.models.filter((model) => model.isCustom);
          const models = withAudioInput(
            [...accepted, ...custom],
            (cached?.provider.models ?? accepted)[0]?.supportsAudioInput === true,
          );
          return withAcpRegistryLearnedModelOptions({ ...candidate, models }, learned);
        }
        return withAcpRegistryLearnedModelOptions(candidate, learned);
      });
      const withCommands = applyAcpRegistryAvailableCommands(
        provider,
        yield* coordinator.getAvailableCommands(instanceId),
      );
      const liveSnapshot = yield* coordinator.getLiveConfigurationWithRevision(instanceId);
      yield* observeLiveRevision(liveSnapshot.revision);
      const base = yield* withAcceptedFallback(withCommands);
      let withConfiguration = yield* Ref.get(lastLiveModelId).pipe(
        Effect.map((modelId) =>
          modelId !== null && base.models.some((model) => !model.isCustom && model.slug === modelId)
            ? { ...base, models: withAcpRegistryDefaultModel(base.models, modelId) }
            : base,
        ),
      );
      if (Option.isSome(liveSnapshot.configuration)) {
        const configuration = liveSnapshot.configuration.value;
        // A provisional probe can keep an older live catalog, but its handshake is newer.
        withConfiguration = yield* applyLiveConfiguration(
          base,
          cached?.probeStartLiveRevision === liveSnapshot.revision
            ? {
                ...configuration,
                supportsAudioInput: cached.provider.models[0]?.supportsAudioInput === true,
              }
            : configuration,
        );
      }
      return applyAcpRegistryUrlAuthAction(
        withConfiguration,
        yield* coordinator.getUrlAuthAction(instanceId),
      );
    });
    // A local executable's version comes only from probing it, so readiness checks reuse the last report.
    const reportedLocalVersion = yield* Ref.make<string | null>(null);
    const checkProvider = checkAcpRegistryProviderReadiness(readinessInput).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.zipWith(Ref.get(reportedLocalVersion), (provider, version) =>
        provider.installed && provider.version === null && version !== null
          ? { ...provider, version }
          : provider,
      ),
      Effect.flatMap(withLiveRuntimeState),
    );
    const modelsToDiscover = Effect.fn("AcpRegistryDriver.modelsToDiscover")(function* (
      provider: ServerProvider,
    ) {
      yield* learnedModelOptions.setVersion(provider.version);
      const settings = yield* host.settings.get.pipe(Effect.option);
      // Without settings the hidden models are unknown, so nothing is opened.
      if (Option.isNone(settings)) return [];
      return acpRegistryModelsToDiscover({
        provider,
        settings: settings.value,
        learned: yield* learnedModelOptions.get,
      });
    });
    const publishRead = Effect.fn("AcpRegistryDriver.publishRead")(function* (
      nativeId: string,
      readable: boolean,
    ) {
      if (
        Option.isNone(accessChanges) ||
        (!readable && !confirmedAuthentication.isSessionAccessDenied(nativeId))
      )
        return;
      yield* accessChanges.value.publish(
        {
          instanceId,
          nativeId,
          isSessionAccessDenied: confirmedAuthentication.isSessionAccessDenied,
        },
        readable
          ? undefined
          : (host.queuedNativeSessionRuns?.(instanceId, nativeId) ?? Effect.succeed(null)),
      );
    });
    const enrichProvider = Effect.fn("AcpRegistryDriver.enrichProvider")(function* (
      base: ServerProvider,
      explicitRefresh: ProviderRefreshIntent,
      publishProbed: (
        provider: ServerProvider,
        modelsFromModelSelect: boolean,
      ) => Effect.Effect<void>,
    ) {
      const probe = yield* loadProbe("probe_failed").pipe(Effect.result);
      if (probe._tag === "Failure")
        return {
          provider: { ...base, status: "warning" as const, message: probe.failure.message },
          modelsFromModelSelect: false,
        };
      const {
        makeAcpRegistryManagementRuntime,
        probeAcpRegistryConfiguration,
        nativeSessionCapabilities,
        reportedAgentVersion,
      } = probe.success;
      const sessions =
        explicitRefresh !== "passive" && host.viewedNativeSessions
          ? yield* host.viewedNativeSessions(instanceId)
          : [];
      const viewed = (sessions ?? []).filter(
        (session) => !confirmedAuthentication.isSessionAccessDenied(session.nativeId),
      );
      const recoveredSessionId = yield* confirmedAuthentication.recoveredSession;
      if (
        explicitRefresh === "passive" ||
        sessions === null ||
        (explicitRefresh === "credentials" && !viewed.length && !recoveredSessionId) ||
        (!viewed.length && (yield* confirmedAuthentication.usePassiveStatusCheck))
      ) {
        const initialized = yield* makeAcpRegistryManagementRuntime({
          ...readinessInput,
          environment: providerProbeEnvironment(readinessInput.environment),
          cwd: host.paths.cwd,
          terminalAuthentication,
        }).pipe(
          Effect.flatMap((runtime) => runtime.initialize()),
          Effect.scoped,
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.option,
        );
        if (Option.isNone(initialized))
          return {
            provider: {
              ...base,
              status: "warning" as const,
              message: "The ACP agent did not complete initialization. Refresh to try again.",
            },
            modelsFromModelSelect: false,
          };
        const capabilities = initialized.value.agentCapabilities;
        const { message: _progress, ...ready } = base;
        return {
          provider: {
            ...ready,
            version:
              effectiveConfig.source === "local"
                ? (reportedAgentVersion(initialized.value).agentVersion ?? ready.version)
                : ready.version,
            setup: {
              ...base.setup,
              canInstall: false,
              canAuthenticate:
                usableAcpAuthMethods(initialized.value.authMethods, terminalAuthentication).length >
                0,
            },
            nativeSessions: {
              ...nativeSessionCapabilities(initialized.value),
              canDelete: capabilities?.sessionCapabilities?.delete != null,
            },
            configurableProviders: capabilities?.providers != null,
            auth: { ...base.auth, canLogout: capabilities?.auth?.logout != null },
          },
          modelsFromModelSelect: false,
        };
      }
      const modelsFromSelectRef = yield* Ref.make(false);
      const secondaryReads = yield* Effect.forEach(
        viewed.slice(1),
        (session) =>
          verifySessionRead(session.nativeId, session.cwd, session.threadId, "probe").pipe(
            Effect.orElseSucceed(() => false),
            Effect.tap((readable) => publishRead(session.nativeId, readable)),
          ),
        { concurrency: 3 },
      ).pipe(Effect.forkChild);
      const existingSessionId = viewed[0]?.nativeId ?? recoveredSessionId;
      const cwd =
        viewed[0]?.cwd ??
        (existingSessionId && confirmedAuthentication.sessionDirectory(existingSessionId)) ??
        host.paths.cwd;
      const recordProbeRead = existingSessionId
        ? yield* confirmedAuthentication.beginVerification(existingSessionId, cwd)
        : undefined;
      const provider = yield* checkAcpRegistryProviderStatus(
        {
          ...readinessInput,
          cwd,
          modelDiscovery: {
            // Publish what the probe found first; discovery only adds options to it.
            onProbed: (provider) =>
              modelsToDiscover(provider).pipe(
                Effect.tap((modelIds) =>
                  modelIds.length === 0
                    ? Effect.void
                    : Ref.get(modelsFromSelectRef).pipe(
                        Effect.flatMap((fromSelect) => publishProbed(provider, fromSelect)),
                      ),
                ),
              ),
            onDiscovered: (configuration) => {
              const discovered = acpRegistryCurrentModelOptions(configuration);
              return discovered === undefined
                ? Effect.void
                : learnedModelOptions.learn(discovered.modelId, discovered.options, "discovered");
            },
          },
        },
        (input) =>
          probeAcpRegistryConfiguration({
            ...input,
            ...(existingSessionId && recordProbeRead
              ? {
                  existingSessionId,
                  sessionExtraRoots: (id) => sessionExtraRoots(id, viewed[0]?.threadId),
                  onSessionRead: Effect.fn("AcpRegistryDriver.recordSessionProbe")(
                    function* (error) {
                      if (error === undefined || isAcpSessionAccessDenied(error)) {
                        const readable = yield* recordProbeRead(
                          error === undefined ? "readable" : "denied",
                        );
                        yield* publishRead(existingSessionId, readable);
                      } else if (
                        error._tag === "AcpRequestError" &&
                        error.code === -32002 &&
                        (error.method === "session/load" || error.method === "session/resume")
                      ) {
                        yield* recordProbeRead("missing");
                      }
                    },
                  ),
                }
              : {}),
          }).pipe(
            Effect.flatMap(
              Effect.fn("AcpRegistryDriver.discoverViewedSessionModels")(function* (result) {
                if (
                  !existingSessionId ||
                  explicitRefresh !== "models" ||
                  !result.probe.sessionManagement?.canDelete
                )
                  return result;
                return yield* probeAcpRegistryConfiguration({
                  ...input,
                  requireDisposableSession: true,
                }).pipe(Effect.orElseSucceed(() => result));
              }),
            ),
            Effect.tap((result) =>
              Ref.set(modelsFromSelectRef, result.modelsFromModelSelect === true),
            ),
          ),
      ).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      yield* Fiber.join(secondaryReads);
      return { provider, modelsFromModelSelect: yield* Ref.get(modelsFromSelectRef) };
    }, Effect.scoped);
    const hasRegistryAgent =
      effectiveConfig.enabled &&
      effectiveConfig.source !== "local" &&
      effectiveConfig.agentId.trim().length > 0;
    const clearLiveState = coordinator
      .clearLiveConfiguration(instanceId)
      .pipe(
        Effect.andThen(coordinator.clearAvailableCommands(instanceId)),
        Effect.andThen(clearLearnedModels),
        Effect.andThen(forgetAcceptedCatalog),
      );
    const liveSnapshotSemaphore = yield* Semaphore.make(1);
    const invalidateEnrichmentCache = Ref.update(enrichmentCache, (current) => ({
      generation: current.generation + 1,
      entry: null,
    }));
    const enrichProviderCached = Effect.fn("AcpRegistryDriver.enrichProviderCached")(function* (
      baseSnapshot: ServerProvider,
      explicitRefresh: ProviderRefreshIntent,
      publish: (enriched: {
        readonly provider: ServerProvider;
        readonly generation: number;
        readonly fresh: boolean;
        readonly probeStartLiveRevision: number;
        readonly modelsFromModelSelect: boolean;
        readonly runtimeChanged: boolean;
      }) => Effect.Effect<void>,
    ) {
      if (hasRegistryAgent) {
        yield* catalog
          .refreshIndex({
            maxAgeMs: PROBE_SUCCESS_TTL_MS,
            failureBackoffMs: REGISTRY_REFRESH_FAILURE_BACKOFF_MS,
          })
          .pipe(Effect.ignore);
      }
      const currentInspection = hasRegistryAgent
        ? yield* catalog.inspect(effectiveConfig, processEnvironment).pipe(Effect.option)
        : Option.none();
      const inspectedVersion =
        Option.isSome(currentInspection) && currentInspection.value.status === "ready"
          ? currentInspection.value.version
          : baseSnapshot.version;
      const inspectedLaunchIdentity =
        Option.isSome(currentInspection) && currentInspection.value.status === "ready"
          ? currentInspection.value.launchIdentity
          : undefined;
      const now = yield* Clock.currentTimeMillis;
      const cacheState = yield* Ref.get(enrichmentCache);
      const cached = cacheState.entry;
      if (
        explicitRefresh === "passive" &&
        cached !== null &&
        isAcpRegistryCacheValid(
          cached,
          inspectedVersion,
          effectiveConfig.source === "local",
          now,
          inspectedLaunchIdentity,
        )
      ) {
        return {
          provider: { ...cached.provider, checkedAt: baseSnapshot.checkedAt },
          generation: cacheState.generation,
          fresh: false,
          probeStartLiveRevision: 0,
          modelsFromModelSelect: false,
          runtimeChanged: false,
        };
      }
      const probeStartLiveRevision = (yield* coordinator.getLiveConfigurationWithRevision(
        instanceId,
      )).revision;
      const runtimeChanged =
        (cached !== null &&
          (cached.provider.version !== inspectedVersion ||
            (inspectedLaunchIdentity !== undefined &&
              cached.launchIdentity !== inspectedLaunchIdentity))) ||
        (inspectedVersion !== null &&
          baseSnapshot.version !== null &&
          inspectedVersion !== baseSnapshot.version);
      const remember = Effect.fn("AcpRegistryDriver.rememberEnrichment")(function* (
        enriched: ServerProvider,
      ) {
        if (effectiveConfig.source === "local" && enriched.status === "ready") {
          yield* Ref.set(reportedLocalVersion, enriched.version);
        }
        if (enriched.status === "ready") {
          const completedAt = yield* Clock.currentTimeMillis;
          // A new version or launch identity starts its own backoff. A local agent's new version
          // is only known from the probe itself, so compare that too.
          const sameRuntime = !runtimeChanged && cached?.provider.version === enriched.version;
          const provisionalProbes = hasProvisionalCatalog(enriched)
            ? (sameRuntime ? (cached?.provisionalProbes ?? 0) : 0) + 1
            : 0;
          yield* Ref.update(enrichmentCache, (current) =>
            current.generation === cacheState.generation
              ? {
                  ...current,
                  entry: {
                    provider: enriched,
                    probeStartLiveRevision,
                    ...(inspectedLaunchIdentity === undefined
                      ? {}
                      : { launchIdentity: inspectedLaunchIdentity }),
                    provisionalProbes,
                    expiresAt: completedAt + acpRegistryProbeTtlMs(enriched, provisionalProbes),
                  },
                }
              : current,
          );
        }
      });
      const { provider: enriched, modelsFromModelSelect } = yield* enrichProvider(
        baseSnapshot,
        explicitRefresh,
        (provider, fromSelect) =>
          remember(provider).pipe(
            Effect.andThen(
              publish({
                provider,
                generation: cacheState.generation,
                fresh: true,
                probeStartLiveRevision,
                modelsFromModelSelect: fromSelect,
                runtimeChanged,
              }),
            ),
          ),
      );
      yield* remember(enriched);
      return {
        provider: enriched,
        generation: cacheState.generation,
        fresh: true,
        probeStartLiveRevision,
        modelsFromModelSelect,
        runtimeChanged,
      };
    });
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<
      ProviderSnapshotSettings<AcpRegistrySettings>
    >({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      // Inspection may fetch the registry when its disk cache is missing; creation must not wait on that.
      initialSnapshot: () => buildInitialAcpRegistrySnapshot(readinessInput),
      checkProvider,
      enrichSnapshot: Effect.fn("enrichSnapshot")(function* ({
        explicitRefresh,
        signalEnriched,
        snapshot,
        getSnapshot,
        publishSnapshot,
      }) {
        let targetSnapshot = snapshot;
        if (!targetSnapshot.installed) {
          if (!hasRegistryAgent) return;
          const refresh = catalog
            .refreshIndex({
              maxAgeMs: PROBE_SUCCESS_TTL_MS,
              failureBackoffMs: REGISTRY_REFRESH_FAILURE_BACKOFF_MS,
            })
            .pipe(Effect.orElseSucceed(() => false));
          const refreshed = yield* coordinator.runBackgroundProbe(effectiveConfig.agentId, refresh);
          if (Option.isNone(refreshed)) return;
          targetSnapshot = yield* checkProvider;
          if (!targetSnapshot.installed) {
            if (refreshed.value) {
              yield* liveSnapshotSemaphore.withPermit(publishSnapshot(targetSnapshot));
            }
            return;
          }
          yield* liveSnapshotSemaphore.withPermit(publishSnapshot(targetSnapshot));
        }
        const publishEnriched = ({
          provider,
          generation,
          fresh,
          probeStartLiveRevision,
          modelsFromModelSelect,
          runtimeChanged,
        }: {
          readonly provider: ServerProvider;
          readonly generation: number;
          readonly fresh: boolean;
          readonly probeStartLiveRevision: number;
          readonly modelsFromModelSelect: boolean;
          readonly runtimeChanged: boolean;
        }) =>
          liveSnapshotSemaphore.withPermit(
            Effect.gen(function* () {
              const current = yield* Ref.get(enrichmentCache);
              if (current.generation !== generation) return;
              if (fresh && provider.status === "ready") {
                const probedBuiltIn = provider.models.filter((model) => !model.isCustom);
                const authoritativeProbe =
                  probedBuiltIn.length > 1 || (probedBuiltIn.length === 1 && modelsFromModelSelect);
                if (runtimeChanged || authoritativeProbe) {
                  const live = yield* coordinator.getLiveConfigurationWithRevision(instanceId);
                  const cleared = yield* coordinator.clearLiveConfigurationIfRevision(
                    instanceId,
                    probeStartLiveRevision,
                  );
                  if (
                    cleared &&
                    live !== undefined &&
                    Option.isSome(live.configuration) &&
                    live.revision === probeStartLiveRevision
                  ) {
                    yield* Ref.set(lastLiveModelId, live.configuration.value.currentModelId);
                  }
                  if (cleared) {
                    if (runtimeChanged) {
                      yield* clearLiveState;
                    }
                    if (authoritativeProbe) {
                      yield* Ref.set(lastAcceptedCatalog, probedBuiltIn);
                    }
                  }
                }
              }
              yield* publishSnapshot(yield* withLiveRuntimeState(provider));
            }),
          );
        const enrichment = enrichProviderCached(targetSnapshot, explicitRefresh, publishEnriched);
        const publishEnrichment = coordinator
          .runBackgroundProbe(
            effectiveConfig.source === "local" ? `local:${instanceId}` : effectiveConfig.agentId,
            enrichment,
          )
          .pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.void,
                onSome: publishEnriched,
              }),
            ),
            Effect.andThen(signalEnriched),
          );

        const publishLiveCommands = coordinator.watchAvailableCommands(instanceId, () =>
          liveSnapshotSemaphore.withPermit(
            Effect.gen(function* () {
              // A runtime change can clear the advertised commands while this update waits.
              const commands = yield* coordinator.getAvailableCommands(instanceId);
              if (Option.isNone(commands)) return;
              const current = yield* getSnapshot;
              yield* publishSnapshot(applyAcpRegistryAvailableCommands(current, commands));
            }),
          ),
        );
        const publishLiveConfiguration = Ref.get(lastObservedLiveRevision).pipe(
          Effect.flatMap((afterRevision) =>
            coordinator.watchLiveConfiguration(
              instanceId,
              (configuration, revision) =>
                liveSnapshotSemaphore.withPermit(
                  Effect.gen(function* () {
                    const live = yield* coordinator.getLiveConfigurationWithRevision(instanceId);
                    // A fresh probe cleared this revision; replaying it would restore a stale catalog.
                    if (live.revision !== revision && Option.isNone(live.configuration)) return;
                    yield* observeLiveRevision(revision);
                    const current = yield* getSnapshot;
                    const updated = yield* applyLiveConfiguration(current, configuration);
                    if (configuration.models.length > 0) {
                      const builtIn = updated.models.filter((model) => !model.isCustom);
                      if (
                        builtIn.length > 1 ||
                        (builtIn.length === 1 && configuration.modelsFromModelSelect === true)
                      ) {
                        yield* Ref.set(lastAcceptedCatalog, builtIn);
                      }
                    }
                    const now = yield* Clock.currentTimeMillis;
                    yield* Ref.update(enrichmentCache, (cache) =>
                      updateAcpRegistryEnrichmentCache({
                        cache,
                        configuration,
                        customModels: effectiveConfig.customModels,
                        now,
                      }),
                    );
                    yield* publishSnapshot(updated);
                  }),
                ),
              { afterRevision },
            ),
          ),
        );
        const publishUrlAuthAction = coordinator.watchUrlAuthAction(instanceId, (action) =>
          liveSnapshotSemaphore.withPermit(
            getSnapshot.pipe(
              Effect.flatMap((current) =>
                publishSnapshot(
                  applyAcpRegistryUrlAuthAction(current, Option.fromNullishOr(action)),
                ),
              ),
            ),
          ),
        );
        yield* Effect.all(
          [publishEnrichment, publishLiveCommands, publishLiveConfiguration, publishUrlAuthAction],
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build the ACP Registry provider snapshot.",
            cause,
          }),
      ),
    );

    const sessionPages = yield* makeAcpRegistrySessionPages.pipe(
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
    const provideAcpManagementServices = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        AcpRegistrySupport.AcpRegistryCatalog | ChildProcessSpawner.ChildProcessSpawner
      >,
    ): Effect.Effect<A, E> => {
      const provided = effect.pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      return provided.pipe(
        Effect.provideService(
          AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
          coordinator,
        ),
      );
    };

    const { makeAcpRegistryAuth, usableAcpAuthMethods } = yield* Effect.tryPromise({
      try: () => import("./auth.ts"),
      catch: (cause) =>
        new ProviderDriverError({
          driver: DRIVER_KIND,
          instanceId,
          detail: "Could not load ACP Registry authentication.",
          cause,
        }),
    });
    const controller = yield* makeAcpRegistryAuth({
      recoverySessionIds: confirmedAuthentication.recoverySessionIds,
      sessionExtraRoots,
      sessionDirectory: confirmedAuthentication.sessionDirectory,
      beginVerification: confirmedAuthentication.beginVerification,
      instanceId,
      settings: effectiveConfig,
      cwd: host.paths.cwd,
      environment: processEnvironment,
      onChanged: (authenticated) =>
        confirmedAuthentication
          .set(authenticated)
          .pipe(
            Effect.andThen(authenticated ? Effect.void : clearLiveState),
            Effect.andThen(liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
            Effect.andThen(
              snapshot.refresh.pipe(
                Effect.provideService(
                  ExplicitProviderRefresh,
                  authenticated ? "credentials" : "passive",
                ),
              ),
            ),
            Effect.asVoid,
          ),
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
    const auth = {
      ...controller,
      invalidate: (controller.invalidate ?? Effect.void).pipe(
        Effect.andThen(confirmedAuthentication.set(false)),
        Effect.andThen(clearLiveState),
        Effect.andThen(liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
        Effect.andThen(snapshot.refresh),
        Effect.asVoid,
      ),
    };

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      auth,
      snapshot: {
        ...snapshot,
        refresh: snapshot.refresh.pipe(Effect.tap(() => controller.refreshMethods ?? Effect.void)),
      },
      invalidateCaches: liveSnapshotSemaphore
        .withPermit(
          coordinator
            .clearLiveConfiguration(instanceId)
            .pipe(
              Effect.andThen(clearLearnedModels),
              Effect.andThen(forgetAcceptedCatalog),
              Effect.andThen(invalidateEnrichmentCache),
            ),
        )
        .pipe(Effect.andThen(hasRegistryAgent ? catalog.invalidateIndex() : Effect.void)),
      orchestrationAdapter,
      textGeneration: yield* makeLazyProviderTextGeneration({
        driver: DRIVER_KIND,
        load: Effect.promise(() => import("./textGeneration.ts")).pipe(
          Effect.flatMap(({ makeAcpRegistryTextGeneration }) =>
            makeAcpRegistryTextGeneration({
              instanceId,
              settings: effectiveConfig,
              environment: processEnvironment,
            }),
          ),
        ),
      }),
      acpSessionManagement: {
        listSessions: (input) =>
          provideAcpManagementServices(
            sessionPages.list(input, (cursor) =>
              loadProbe("probe_failed").pipe(
                Effect.flatMap(({ listAcpRegistrySessions }) =>
                  listAcpRegistrySessions({
                    instanceId,
                    settings: effectiveConfig,
                    cwd: input.cwd,
                    environment: processEnvironment,
                    ...(cursor === undefined ? {} : { cursor }),
                  }),
                ),
              ),
            ),
          ),
        deleteSession: ({ cwd, sessionId }) =>
          provideAcpManagementServices(
            loadProbe("session_delete_failed").pipe(
              Effect.flatMap(({ deleteAcpRegistrySession }) =>
                deleteAcpRegistrySession({
                  instanceId,
                  settings: effectiveConfig,
                  cwd,
                  environment: processEnvironment,
                  sessionId,
                }),
              ),
            ),
          ).pipe(
            Effect.tap(() => sessionPages.forgetSession(sessionId)),
            Effect.tap(() => confirmedAuthentication.forgetSession(sessionId)),
          ),
        listProviders: (cwd) =>
          provideAcpManagementServices(
            loadProbe("providers_list_failed").pipe(
              Effect.flatMap(({ listAcpRegistryProviders }) =>
                listAcpRegistryProviders({
                  instanceId,
                  settings: effectiveConfig,
                  cwd,
                  environment: processEnvironment,
                }),
              ),
            ),
          ),
        setProvider: ({ cwd, providerId, apiType, baseUrl, headers }) =>
          provideAcpManagementServices(
            loadProbe("provider_configuration_failed").pipe(
              Effect.flatMap(({ setAcpRegistryProvider }) =>
                setAcpRegistryProvider({
                  instanceId,
                  settings: effectiveConfig,
                  cwd,
                  environment: processEnvironment,
                  providerId,
                  apiType,
                  baseUrl,
                  ...(headers === undefined ? {} : { headers }),
                }),
              ),
            ),
          ).pipe(
            Effect.tap(() =>
              liveSnapshotSemaphore.withPermit(
                coordinator
                  .clearLiveConfiguration(instanceId)
                  .pipe(
                    Effect.andThen(forgetAcceptedCatalog),
                    Effect.andThen(invalidateEnrichmentCache),
                  ),
              ),
            ),
          ),
        disableProvider: ({ cwd, providerId }) =>
          provideAcpManagementServices(
            loadProbe("provider_configuration_failed").pipe(
              Effect.flatMap(({ disableAcpRegistryProvider }) =>
                disableAcpRegistryProvider({
                  instanceId,
                  settings: effectiveConfig,
                  cwd,
                  environment: processEnvironment,
                  providerId,
                }),
              ),
            ),
          ).pipe(
            Effect.tap(() =>
              liveSnapshotSemaphore.withPermit(
                coordinator
                  .clearLiveConfiguration(instanceId)
                  .pipe(
                    Effect.andThen(forgetAcceptedCatalog),
                    Effect.andThen(invalidateEnrichmentCache),
                  ),
              ),
            ),
          ),
        logout: (cwd) => {
          const logout = loadProbe("logout_failed").pipe(
            Effect.flatMap(({ logoutAcpRegistry }) =>
              logoutAcpRegistry({
                instanceId,
                settings: effectiveConfig,
                cwd,
                environment: processEnvironment,
              }),
            ),
            Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.tap(() => confirmedAuthentication.set(false)),
            Effect.tap(() =>
              liveSnapshotSemaphore.withPermit(
                invalidateEnrichmentCache.pipe(
                  Effect.andThen(forgetAcceptedCatalog),
                  Effect.andThen(clearLearnedModels),
                  Effect.andThen(
                    Effect.all(
                      [
                        coordinator.clearAvailableCommands(instanceId),
                        coordinator.clearLiveConfiguration(instanceId),
                      ],
                      { concurrency: "unbounded", discard: true },
                    ),
                  ),
                ),
              ),
            ),
          );
          return logout.pipe(
            Effect.provideService(
              AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
              coordinator,
            ),
          );
        },
      },
    } satisfies ProviderInstance;
  }),
};
