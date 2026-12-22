import type { ModelPreferences } from "@t3tools/contracts/settings";
import {
  codexMcpToolApprovalKey,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  globalIdleCompaction,
  type IdleCompactionMode,
  isProviderAvailable,
  isProviderCheckoutInvestigationCapable,
  resolveProjectProviderInstanceEnabled,
  resolvePromptSuggestionPreference,
  resolveTextGenerationSelectionEnabled,
  textGeneratorForSelection,
  isProviderTextGenerationCapable,
  type McpServerName,
  type McpServerProjectOverride,
  type SettingsModelSelection as ModelSelection,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  ProjectSettingsOverrides,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type VirtualModel,
  type ListTextGeneratorModelsResult,
  ServerSettings,
  type ServerSettingsPatch,
  sourceControlTokenHost,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { deepMerge } from "./Struct.ts";
import { normalizeProviderInstanceOrder } from "./providerOrder.ts";
import {
  resolveVirtualModel,
  resolveVirtualModelTarget,
  virtualModelReference,
} from "./virtualModels.ts";
import { fromLenientJson } from "./schemaJson.ts";
import { createModelSelection, readCustomModelEntries } from "./model.ts";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveBackgroundActivitySettings,
} from "./backgroundActivitySettings.ts";

// Only observability: a value the server migrates on load elsewhere in the file must not drop it.
const ServerObservabilitySettingsJson = fromLenientJson(
  Schema.Struct({ observability: ServerSettings.fields.observability }),
);
const decodeServerObservabilitySettingsJson = Schema.decodeUnknownOption(
  ServerObservabilitySettingsJson,
);

export function configuredTransferDriver(settings: ServerSettings, id: ProviderInstanceId) {
  const generator = settings.textGenerators[id];
  return generator
    ? ProviderDriverKind.make(`text-generator-${generator.kind}`)
    : settings.providerInstances[id]?.driver;
}

export const loadVirtualGeneratorCatalog = Effect.fn(
  "SettingsTransfer.loadVirtualGeneratorCatalog",
)(function* <E>(
  models: ServerSettings["virtualModels"] | undefined,
  target: ServerSettings,
  list: (id: ProviderInstanceId) => Effect.Effect<ListTextGeneratorModelsResult, E>,
) {
  const ids = new Set<ProviderInstanceId>();
  for (const [id, { binding, fallbackBinding }] of Object.entries(models ?? {})) {
    if (target.virtualModels?.[id]?.binding != null) continue;
    for (const candidate of [
      binding && typeof binding !== "string" ? binding : null,
      fallbackBinding ?? null,
    ]) {
      if (!candidate) continue;
      const generator = target.textGenerators[candidate.instanceId];
      if (generator?.enabled && !generator.model) ids.add(candidate.instanceId);
    }
  }
  return new Map(
    yield* Effect.forEach(
      ids,
      (id) =>
        list(id).pipe(
          Effect.map(({ models }) => models.map((m) => m.id)),
          Effect.orElseSucceed(() => [] as string[]),
          Effect.map((slugs) => [id, slugs] as const),
        ),
      { concurrency: 4 },
    ),
  );
});

export function importVirtualBindings(
  models: ServerSettings["virtualModels"] | undefined,
  target: ServerSettings,
  matches: (id: ProviderInstanceId) => boolean,
  providers?: readonly ServerProvider[],
  generators?: ReadonlyMap<ProviderInstanceId, readonly string[]>,
) {
  const additions: [string, VirtualModel][] = [];
  const isBindingAvailable = (candidate: Exclude<VirtualModel["binding"], string | null>) => {
    const { instanceId, model } = candidate;
    const generator = target.textGenerators[instanceId];
    const config = target.providerInstances[instanceId]?.config as
      | { customModels?: unknown }
      | undefined;
    return (
      !target.removedProviderInstances?.includes(instanceId) &&
      matches(instanceId) &&
      (generator
        ? generator.enabled &&
          (generator.model === model || !!generators?.get(instanceId)?.includes(model))
        : !providers ||
          !!providers
            .find((p) => p.instanceId === instanceId)
            ?.models.some((m) => m.slug === model) ||
          readCustomModelEntries(config?.customModels).some((m) => m.slug === model))
    );
  };
  for (const [id, entry] of Object.entries(models ?? {})) {
    if (target.virtualModels?.[id]?.binding != null) continue;
    const binding = entry.binding;
    const available = !binding || typeof binding === "string" || isBindingAvailable(binding);
    const fallbackAvailable =
      entry.fallbackBinding !== undefined && isBindingAvailable(entry.fallbackBinding);
    const { fallbackBinding: _ignoredFallback, ...entryWithoutFallback } = entry;
    const imported: VirtualModel = {
      ...entryWithoutFallback,
      binding: available ? entry.binding : null,
      ...(fallbackAvailable && entry.fallbackBinding
        ? { fallbackBinding: entry.fallbackBinding }
        : {}),
    };
    additions.push([id, imported]);
  }
  return additions.length ? { importVirtualModels: Object.fromEntries(additions) } : {};
}

export function isModelSelectionProviderEnabled(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  return resolveTextGenerationSelectionEnabled(settings, null, selection.instanceId);
}

const TEXT_GENERATION_FALLBACK_DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "pi",
  "opencode",
  "antigravity",
].map((driver) => ProviderDriverKind.make(driver));

export function fallbackVirtualTextGenerationModelSelection(
  settings: ServerSettings,
  isUsable: (selection: ModelSelection) => boolean,
): ModelSelection | null {
  if (!settings.virtualModels?.textGenerationModelSelection) return null;
  const resolved = resolveVirtualModel(
    settings,
    virtualModelReference("textGenerationModelSelection"),
  );
  if (resolved.virtualModelId || !isUsable(resolved)) return null;
  if (textGeneratorForSelection(settings, resolved.instanceId) === undefined) {
    const config = settings.providerInstances[resolved.instanceId]?.config as
      | { customModels?: unknown; customModelsOnly?: boolean }
      | undefined;
    if (
      config?.customModelsOnly === true &&
      !readCustomModelEntries(config.customModels).some((entry) => entry.slug === resolved.model)
    ) {
      return null;
    }
  }
  return resolved;
}

/** Configured instances come after every default instance, so they only win when no default qualifies. */
export function fallbackTextGenerationModelSelection(
  providerInstances: ServerSettings["providerInstances"],
  isEnabled: (instanceId: ProviderInstanceId, driver: ProviderDriverKind, model: string) => boolean,
  options?: { readonly defaultModelSelection?: ModelSelection | null },
): ModelSelection | null {
  const threadDefault = options?.defaultModelSelection;
  const selectionsFor = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
    const instance = providerInstances[instanceId];
    if (instance && instance.driver !== driver) return [];
    const config = instance?.config as
      | { customModels?: unknown; customModelsOnly?: boolean }
      | undefined;
    const customModels = readCustomModelEntries(config?.customModels).map((entry) => entry.slug);
    const models = config?.customModelsOnly ? customModels : [defaultTextGenerationModel(driver)];
    if (threadDefault?.instanceId === instanceId && customModels.includes(threadDefault.model)) {
      return [threadDefault.model, ...models.filter((model) => model !== threadDefault.model)].map(
        (model) => ({ instanceId, model }),
      );
    }
    return models.map((model) => ({ instanceId, model }));
  };
  const candidates = [
    ...TEXT_GENERATION_FALLBACK_DRIVERS.map(
      (driver) => [defaultInstanceIdForDriver(driver), driver] as const,
    ),
    ...Object.entries(providerInstances).flatMap(([instanceId, instance]) =>
      TEXT_GENERATION_FALLBACK_DRIVERS.includes(instance.driver)
        ? [[ProviderInstanceId.make(instanceId), instance.driver] as const]
        : [],
    ),
  ];
  for (const [instanceId, driver] of candidates) {
    for (const selection of selectionsFor(instanceId, driver)) {
      if (isEnabled(instanceId, driver, selection.model)) return selection;
    }
  }
  return null;
}

function defaultTextGenerationModel(driver: ProviderDriverKind): string {
  return (
    DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_TEXT_GENERATION_MODEL
  );
}

/** A text generator, or a provider whose snapshot can generate text; no snapshots trusts settings. */
function isTextGenerationTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  if (providers === undefined || textGeneratorForSelection(settings, instanceId) !== undefined) {
    return true;
  }
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return (
    provider?.enabled === true &&
    isProviderAvailable(provider) &&
    isProviderTextGenerationCapable(provider)
  );
}

function isVirtualTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
  selection: ModelSelection,
  checkEnabled: (
    settings: ServerSettings,
    projectId: ProjectId | null,
    selection: ModelSelection,
  ) => boolean,
): boolean {
  const target = resolveVirtualModelTarget(settings, selection);
  if (target.selection.virtualModelId) return true;
  if (
    checkEnabled(settings, projectId, target.selection) &&
    isTextGenerationTargetUsable(settings, providers, target.selection.instanceId)
  ) {
    return true;
  }
  return (
    target.fallbackBinding !== null &&
    checkEnabled(settings, projectId, target.fallbackBinding) &&
    isTextGenerationTargetUsable(settings, providers, target.fallbackBinding.instanceId)
  );
}

/** Preserves virtual model references so TextGeneration can apply fallback and error cooldowns. */
export function selectSourceControlWriterModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const configured = settings.sourceControlWriterModelSelection;
  if (
    configured &&
    isVirtualTargetUsable(settings, providers, projectId, configured, (s, pid, sel) =>
      resolveTextGenerationSelectionEnabled(s, pid, sel.instanceId),
    )
  ) {
    return configured;
  }
  return settings.textGenerationModelSelection;
}

export function resolveSourceControlWriterModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = resolveVirtualModel(settings, settings.sourceControlWriterModelSelection);
  if (selection?.virtualModelId) return selection;
  return selection &&
    resolveTextGenerationSelectionEnabled(settings, projectId, selection.instanceId) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : resolveVirtualModel(settings, settings.textGenerationModelSelection);
}

function isReviewGuideTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  const provider = providers?.find((candidate) => candidate.instanceId === instanceId);
  return (
    isTextGenerationTargetUsable(settings, providers, instanceId) &&
    (provider === undefined || isProviderCheckoutInvestigationCapable(provider))
  );
}

export function resolveReviewGuideModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = resolveVirtualModel(settings, settings.reviewGuideModelSelection);
  if (selection?.virtualModelId) return selection;
  // Text generators and non-investigating agents cannot investigate a checkout read-only.
  return selection &&
    textGeneratorForSelection(settings, selection.instanceId) === undefined &&
    resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId) &&
    isReviewGuideTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : resolveSourceControlWriterModelSelection(settings, providers, projectId);
}

/** Preserves virtual model references so TextGeneration can apply fallback and error cooldowns. */
export function selectSpeechPostProcessingModelSelection(
  settings: ServerSettings,
  providers?: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const configured = settings.speechPostProcessingModelSelection;
  if (
    configured &&
    isVirtualTargetUsable(settings, providers, null, configured, (s, _pid, sel) =>
      isModelSelectionProviderEnabled(s, sel),
    )
  ) {
    return configured;
  }
  return settings.textGenerationModelSelection;
}

/** Transcript cleanup follows the text generation model unless its own usable model is set. */
export function resolveSpeechPostProcessingModelSelection(
  settings: ServerSettings,
  providers?: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const selection = resolveVirtualModel(settings, settings.speechPostProcessingModelSelection);
  if (selection?.virtualModelId) return selection;
  return selection &&
    isModelSelectionProviderEnabled(settings, selection) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : resolveVirtualModel(settings, settings.textGenerationModelSelection);
}

export interface PersistedServerObservabilitySettings {
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
  readonly otlpLogsUrl: string | undefined;
}

function normalizePersistedServerSettingString(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function extractPersistedServerObservabilitySettings(input: {
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  };
}): PersistedServerObservabilitySettings {
  return {
    otlpTracesUrl: normalizePersistedServerSettingString(input.observability?.otlpTracesUrl),
    otlpMetricsUrl: normalizePersistedServerSettingString(input.observability?.otlpMetricsUrl),
    otlpLogsUrl: normalizePersistedServerSettingString(input.observability?.otlpLogsUrl),
  };
}

export function parsePersistedServerObservabilitySettings(
  raw: string,
): PersistedServerObservabilitySettings {
  const decoded = decodeServerObservabilitySettingsJson(raw);
  if (Option.isSome(decoded)) {
    return extractPersistedServerObservabilitySettings(decoded.value);
  }
  return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined, otlpLogsUrl: undefined };
}

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }
  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }
  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

function mergeSettingsEntries<Value>(
  current: Readonly<Record<string, Value>>,
  patch: Readonly<Record<string, Value | null>>,
): Record<string, Value> {
  const next = new Map(Object.entries(current));
  for (const [id, config] of Object.entries(patch)) {
    if (config === null) {
      next.delete(id);
    } else {
      next.set(id, config);
    }
  }
  return Object.fromEntries(next);
}

function mergeVirtualModels(current: ServerSettings, patch: ServerSettingsPatch) {
  const entries = new Map(Object.entries(current.virtualModels ?? {}));
  for (const [id, imported] of Object.entries(patch.importVirtualModels ?? {})) {
    if (entries.get(id)?.binding == null) entries.set(id, imported);
  }
  for (const [id, change] of Object.entries(patch.virtualModels ?? {})) {
    if (change === null) entries.delete(id);
    else if (change === "unbind") {
      const saved = entries.get(id);
      if (saved) entries.set(id, { ...saved, binding: null });
    } else entries.set(id, "save" in change ? change.save : change);
  }
  return Object.fromEntries(entries);
}

// Secret persistence keys tokens by trimmed, lowercased host, so merge on the same key.
const byHost = (tokens: unknown) =>
  Object.fromEntries(
    Object.entries(Predicate.isObject(tokens) ? tokens : {}).map(([host, token]) => [
      host.trim().toLowerCase(),
      token,
    ]),
  );

function mergeSourceControlTokens(kind: string, stored: unknown, update: unknown) {
  const saved = byHost(stored);
  const patch = byHost(update);
  if (kind === "github") {
    for (const key of Object.keys(saved)) {
      const canonical = sourceControlTokenHost(kind, key);
      if (key !== canonical && patch[canonical] === "" && !Object.hasOwn(patch, key)) {
        saved[key] = "";
      }
    }
  }
  return { ...saved, ...patch };
}

const knownProjectOverrideKeys = new Set(Object.keys(ProjectSettingsOverrides.fields));

function pickOverrideKeys(entry: ProjectSettingsOverrides | undefined, known: boolean) {
  return Object.fromEntries(
    Object.entries<unknown>(entry ?? {}).filter(
      ([key]) => knownProjectOverrideKeys.has(key) === known,
    ),
  );
}

// Older clients omit providerInstances during whole-entry replacement; preserve it to avoid wiping overrides.
function mergeProjectSettingsOverridesPatch(
  current: Readonly<Record<string, ProjectSettingsOverrides>>,
  patch: Readonly<Record<string, ProjectSettingsOverrides | null>>,
): Record<string, ProjectSettingsOverrides> {
  const next = new Map(Object.entries(current));
  for (const [projectId, entry] of Object.entries(patch)) {
    if (entry === null) {
      next.delete(projectId);
      continue;
    }
    const storedProviderInstances = current[projectId]?.providerInstances;
    next.set(projectId, {
      // Preserve downgraded storage, but reject new unknown writes so clients can detect unsupported settings.
      ...pickOverrideKeys(current[projectId], false),
      ...pickOverrideKeys(entry, true),
      ...(Object.hasOwn(entry, "providerInstances") || storedProviderInstances === undefined
        ? {}
        : { providerInstances: storedProviderInstances }),
    });
  }
  return Object.fromEntries(next);
}

export function deriveLegacyProjectOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): Pick<
  ServerSettings,
  "projectAgentBrowserAccessOverrides" | "projectAutoPullOverrides" | "projectScriptOverrides"
> {
  const projectAgentBrowserAccessOverrides: Record<string, boolean> = {};
  const projectAutoPullOverrides: Record<string, boolean> = {};
  const projectScriptOverrides: Record<string, ServerSettings["defaultProjectScripts"] | null> = {};
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry.enableAgentBrowserAccess !== undefined) {
      projectAgentBrowserAccessOverrides[projectId] = entry.enableAgentBrowserAccess;
    }
    if (entry.defaultAutoPull !== undefined) {
      projectAutoPullOverrides[projectId] = entry.defaultAutoPull;
    }
    if (entry.defaultProjectScripts !== undefined) {
      projectScriptOverrides[projectId] = entry.defaultProjectScripts;
    }
  }
  return { projectAgentBrowserAccessOverrides, projectAutoPullOverrides, projectScriptOverrides };
}

function translateLegacyProjectOverridePatch(
  current: Pick<ServerSettings, "projectSettingsOverrides">,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const {
    projectAgentBrowserAccessOverrides,
    projectAutoPullOverrides,
    projectScriptOverrides,
    ...rest
  } = patch;
  if (
    projectAgentBrowserAccessOverrides === undefined &&
    projectAutoPullOverrides === undefined &&
    projectScriptOverrides === undefined
  ) {
    return patch;
  }
  const currentEntries: Readonly<Record<string, ProjectSettingsOverrides>> =
    current.projectSettingsOverrides;
  const entries = new Map<string, ProjectSettingsOverrides | null>(
    Object.entries(rest.projectSettingsOverrides ?? {}),
  );
  // Canonical entries outrank legacy maps, including deliberately omitted keys.
  const canonicalProjectIds = new Set(Object.keys(rest.projectSettingsOverrides ?? {}));
  const applyKey = <K extends ProjectScopedServerSettingKey>(
    map: Readonly<Record<string, ProjectSettingsOverrides[K] | null>> | undefined,
    key: K,
  ) => {
    if (map === undefined) return;
    for (const [projectId, value] of Object.entries(map)) {
      if (canonicalProjectIds.has(projectId)) continue;
      const entry: ProjectSettingsOverrides = {
        ...(entries.get(projectId) ?? currentEntries[projectId]),
      };
      if (value === null || value === undefined) {
        delete entry[key];
      } else {
        entry[key] = value;
      }
      entries.set(projectId, Object.keys(entry).length === 0 ? null : entry);
    }
  };
  applyKey(projectAgentBrowserAccessOverrides, "enableAgentBrowserAccess");
  applyKey(projectAutoPullOverrides, "defaultAutoPull");
  applyKey(projectScriptOverrides, "defaultProjectScripts");
  return {
    ...rest,
    projectSettingsOverrides: Object.fromEntries(entries),
  } as ServerSettingsPatch;
}

/**
 * A client from before `idleCompaction` patches the old boolean switch. Turning
 * it off keeps "Never" rather than reverting to the default.
 */
function patchedIdleCompaction(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): IdleCompactionMode {
  if (patch.idleCompaction !== undefined) return patch.idleCompaction;
  const legacy = patch.compactIdleThreads;
  if (legacy === undefined) return globalIdleCompaction(current);
  if (typeof legacy === "string") return legacy;
  if (legacy) return "beforeCacheExpires";
  return globalIdleCompaction(current) === "off" ? "off" : "onReturn";
}

/** `settings` with one server in a project's overrides set, or removed with `null`; the rest is kept. */
export function setProjectMcpServer(
  settings: ServerSettings,
  projectId: ProjectId,
  name: McpServerName,
  server: McpServerProjectOverride | null,
): ServerSettings {
  const entry = settings.projectSettingsOverrides[projectId];
  if (server === null && !Object.hasOwn(entry?.mcpServers ?? {}, name)) return settings;
  const { [name]: _replaced, ...others } = entry?.mcpServers ?? {};
  return {
    ...settings,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      [projectId]: {
        ...entry,
        mcpServers: server === null ? others : { ...others, [name]: server },
      },
    },
  };
}

function setMembership(names: readonly string[], name: string, include: boolean) {
  if (names.includes(name) === include) return names;
  return include ? [...names, name] : names.filter((entry) => entry !== name);
}

export function applyServerSettingsPatch(
  current: ServerSettings,
  rawPatch: ServerSettingsPatch,
): ServerSettings {
  const patch = translateLegacyProjectOverridePatch(current, rawPatch);
  const selectionPatch = patch.textGenerationModelSelection;
  const {
    migrateModelPreferences,
    setModelFavorites,
    setModelsHidden,
    setProviderModelOrder,
    providerModelPreferences,
    nativeSubagentDefaults: nativeSubagentDefaultsPatch,
    updateDelegationProfile,
    automaticGitFetchInterval,
    providerHealthRefreshInterval,
    backgroundActivityProfile,
    backgroundActivity,
    worktreeCleanup: worktreeCleanupPatch,
    // Merged per entry below; its `null` removals must not reach deepMerge.
    usageLimitSources: usageLimitSourcesPatch,
    textGenerators: textGeneratorsPatch,
    virtualModels,
    importVirtualModels,
    secretProviders: secretProvidersPatch,
    sourceControlHosts: sourceControlHostsPatch,
    usagePriceOverrides: usagePriceOverridesPatch,
    usageModelAliases: usageModelAliasesPatch,
    mcpServers: mcpServersPatch,
    removeProjectMcpServer,
    rememberCodexMcpToolApproval,
    revokeCodexMcpToolApprovals,
    setAgentMcpServerOff,
    setMcpServerEager,
    // Entry replacement: deepMerge would keep keys the client meant to clear.
    projectSettingsOverrides: projectSettingsOverridesPatch,
    projectAgentBrowserAccessOverrides: _legacyBrowserAccess,
    projectAutoPullOverrides: _legacyAutoPull,
    projectScriptOverrides: _legacyScripts,
    promptSuggestionPreference,
    ...patchForMerge
  } = patch;
  let codexMcpToolApprovals = current.codexMcpToolApprovals;
  if (rememberCodexMcpToolApproval !== undefined) {
    const key = codexMcpToolApprovalKey(rememberCodexMcpToolApproval);
    if (!codexMcpToolApprovals.some((approval) => codexMcpToolApprovalKey(approval) === key)) {
      codexMcpToolApprovals = [...codexMcpToolApprovals, rememberCodexMcpToolApproval];
    }
  }
  if (revokeCodexMcpToolApprovals !== undefined) {
    const revoked = new Set(revokeCodexMcpToolApprovals.map(codexMcpToolApprovalKey));
    codexMcpToolApprovals = codexMcpToolApprovals.filter(
      (approval) => !revoked.has(codexMcpToolApprovalKey(approval)),
    );
  }
  const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(current);
  const backgroundActivityPatch =
    backgroundActivityProfile !== undefined
      ? {
          schemaVersion: 1 as const,
          profile:
            automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
              ? ("custom" as const)
              : backgroundActivityProfile,
          ...(automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
            ? { baseProfile: backgroundActivityProfile }
            : {}),
          overrides: {
            ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
            ...(providerHealthRefreshInterval !== undefined
              ? { providerHealthRefreshInterval }
              : {}),
          },
        }
      : automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
            overrides: {
              ...(currentBackgroundActivity.profile === "custom"
                ? currentBackgroundActivity.overrides
                : {}),
              ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
              ...(providerHealthRefreshInterval !== undefined
                ? { providerHealthRefreshInterval }
                : {}),
            },
          }
        : undefined;
  const initialFavorites =
    patch.favorites ?? current.favorites ?? migrateModelPreferences?.favorites ?? null;
  const favorites =
    setModelFavorites?.reduce(
      (current, change) => {
        const exists = current.some(
          (favorite) => favorite.provider === change.provider && favorite.model === change.model,
        );
        if (change.favorite) {
          if (!exists) current.push({ provider: change.provider, model: change.model });
          return current;
        }
        return current.filter(
          (favorite) => favorite.provider !== change.provider || favorite.model !== change.model,
        );
      },
      [...(initialFavorites ?? [])],
    ) ?? initialFavorites;
  const initialModelPreferences =
    providerModelPreferences ??
    current.providerModelPreferences ??
    migrateModelPreferences?.providerModelPreferences ??
    null;
  let nextModelPreferences = initialModelPreferences;
  if (setModelsHidden?.length) {
    const updated = { ...initialModelPreferences };
    for (const change of setModelsHidden) {
      const preferences = (Object.hasOwn(updated, change.provider)
        ? updated[change.provider]
        : undefined) ?? {
        hiddenModels: [],
        modelOrder: [],
      };
      const hiddenModels = preferences.hiddenModels.filter((model) => model !== change.model);
      if (change.hidden) hiddenModels.push(change.model);
      updated[change.provider] = { ...preferences, hiddenModels };
    }
    nextModelPreferences = updated;
  }
  if (setProviderModelOrder) {
    const preferences = nextModelPreferences?.[setProviderModelOrder.provider] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    nextModelPreferences = {
      ...nextModelPreferences,
      [setProviderModelOrder.provider]: {
        ...preferences,
        modelOrder: [...setProviderModelOrder.modelOrder],
      },
    };
  }
  const { promptSuggestionPreference: previousPreference, ...currentWithoutPreference } = current;
  const next = deepMerge(currentWithoutPreference, patchForMerge);
  const delegationProfiles = new Map(
    current.delegationProfiles.map((profile) => [profile.id, profile]),
  );
  if (updateDelegationProfile?.type === "save") {
    delegationProfiles.set(updateDelegationProfile.profile.id, updateDelegationProfile.profile);
  } else if (updateDelegationProfile?.type === "remove") {
    delegationProfiles.delete(updateDelegationProfile.id);
  }
  let nextPreference = previousPreference;
  if (promptSuggestionPreference === null) {
    nextPreference = undefined;
  } else if (promptSuggestionPreference !== undefined) {
    const preference = resolvePromptSuggestionPreference(
      current,
      promptSuggestionPreference.legacyModelEnabled === true,
    );
    nextPreference = {
      enabled: promptSuggestionPreference.enabled ?? preference.enabled,
      source: promptSuggestionPreference.source ?? preference.source,
    };
  } else if (previousPreference && patch.promptSuggestionsEnabled !== undefined) {
    if (patch.promptSuggestionsEnabled) {
      nextPreference = { enabled: true, source: "native" };
    } else if (previousPreference.source === "native") {
      nextPreference = { enabled: false, source: "native" };
    }
  }
  const nextWithReplacementsBase = {
    ...next,
    ...(nextPreference === undefined ? {} : { promptSuggestionPreference: nextPreference }),
    disabledAgentMcpServers: setAgentMcpServerOff
      ? setMembership(
          next.disabledAgentMcpServers,
          setAgentMcpServerOff.name,
          setAgentMcpServerOff.off,
        )
      : next.disabledAgentMcpServers,
    eagerMcpServers: setMcpServerEager
      ? setMembership(next.eagerMcpServers, setMcpServerEager.name, setMcpServerEager.eager)
      : next.eagerMcpServers,
    favorites,
    providerModelPreferences: nextModelPreferences,
    ...(worktreeCleanupPatch === undefined
      ? {}
      : {
          worktreeCleanup:
            worktreeCleanupPatch?.mode === "custom"
              ? {
                  mode: "custom" as const,
                  rules: {
                    worktreeKeepWhen: next.storageCleanup.worktreeKeepWhen,
                    worktreeAfterDays: next.storageCleanup.worktreeAfterDays,
                    worktreeSettledAfterDays: next.storageCleanup.worktreeSettledAfterDays,
                    worktreeSubagentSettledAfterDays:
                      next.storageCleanup.worktreeSubagentSettledAfterDays,
                    worktreeOnMerge: next.storageCleanup.worktreeOnMerge,
                    worktreeOnDelete: next.storageCleanup.worktreeOnDelete,
                    worktreeUnchanged: next.storageCleanup.worktreeUnchanged,
                    ...(current.worktreeCleanup?.mode === "custom"
                      ? current.worktreeCleanup.rules
                      : {}),
                    ...worktreeCleanupPatch.rules,
                  },
                }
              : worktreeCleanupPatch,
        }),
    ...(backgroundActivity !== undefined
      ? {
          backgroundActivity: {
            ...deepMerge(currentBackgroundActivity, backgroundActivity),
            ...(backgroundActivity.overrides !== undefined
              ? { overrides: backgroundActivity.overrides }
              : {}),
          },
        }
      : { backgroundActivity: currentBackgroundActivity }),
    ...(backgroundActivity === undefined && backgroundActivityPatch !== undefined
      ? { backgroundActivity: backgroundActivityPatch }
      : {}),
    ...(patch.providerInstances !== undefined
      ? {
          providerInstances: Object.fromEntries(
            Object.entries(patch.providerInstances).map(([id, instance]) => {
              const profiles =
                current.providerInstances[ProviderInstanceId.make(id)]?.connectionProfiles;
              return [id, { ...instance, ...(profiles ? { connectionProfiles: profiles } : {}) }];
            }),
          ),
        }
      : {}),
    ...(patch.providerInstanceOrder !== undefined
      ? { providerInstanceOrder: normalizeProviderInstanceOrder(patch.providerInstanceOrder) }
      : {}),
    // A set layout replaces the old one whole, so `{}` restores the stock layout.
    ...(patch.defaultSidebarRowLayout !== undefined
      ? { defaultSidebarRowLayout: patch.defaultSidebarRowLayout }
      : {}),
    ...(patch.worktreesDirectory !== undefined &&
    patch.worktreesDirectory !== current.worktreesDirectory
      ? {
          previousWorktreesDirectories: [
            ...current.previousWorktreesDirectories.filter(
              (directory) => directory !== patch.worktreesDirectory,
            ),
            ...(current.worktreesDirectory !== "" &&
            !current.previousWorktreesDirectories.includes(current.worktreesDirectory)
              ? [current.worktreesDirectory]
              : []),
          ],
        }
      : {}),
    // Per host, a patched field replaces the saved one: deepMerge would keep a cleared account pin.
    ...(sourceControlHostsPatch !== undefined
      ? {
          sourceControlHosts: {
            ...current.sourceControlHosts,
            ...Object.fromEntries(
              Object.entries(sourceControlHostsPatch).map(([kind, fields]) => {
                const saved = current.sourceControlHosts[kind];
                return [
                  kind,
                  {
                    ...saved,
                    ...fields,
                    // Older clients send the whole token map; a host missing from it keeps its saved
                    // token. An empty map still clears them all.
                    ...(Predicate.isObject(fields.tokens) && Object.keys(fields.tokens).length > 0
                      ? {
                          tokens: mergeSourceControlTokens(kind, saved?.tokens, fields.tokens),
                        }
                      : {}),
                  },
                ];
              }),
            ),
          },
        }
      : {}),
    ...(projectSettingsOverridesPatch !== undefined
      ? {
          projectSettingsOverrides: Object.fromEntries(
            Object.entries(
              mergeProjectSettingsOverridesPatch(
                current.projectSettingsOverrides,
                projectSettingsOverridesPatch,
              ),
            ).filter(([, entry]) => Object.keys(entry).length > 0),
          ),
        }
      : {}),
    ...(patch.defaultModelSelection !== undefined
      ? { defaultModelSelection: patch.defaultModelSelection }
      : {}),
    ...(patch.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: patch.fallbackModelSelection }
      : {}),
    ...(patch.speechPostProcessingModelSelection !== undefined
      ? { speechPostProcessingModelSelection: patch.speechPostProcessingModelSelection }
      : {}),
    ...(patch.defaultProjectScripts !== undefined
      ? { defaultProjectScripts: patch.defaultProjectScripts }
      : {}),
    ...(usageLimitSourcesPatch !== undefined
      ? {
          usageLimitSources: mergeSettingsEntries(
            current.usageLimitSources,
            usageLimitSourcesPatch,
          ),
        }
      : {}),
    ...(textGeneratorsPatch !== undefined
      ? {
          textGenerators: mergeSettingsEntries(
            current.textGenerators,
            Object.fromEntries(
              Object.entries(textGeneratorsPatch).flatMap(([id, entry]) =>
                entry === null || !("update" in entry)
                  ? [[id, entry]]
                  : Object.hasOwn(current.textGenerators, id)
                    ? [[id, entry.update]]
                    : [],
              ),
            ),
          ),
        }
      : {}),
    ...(virtualModels === undefined && importVirtualModels === undefined
      ? {}
      : { virtualModels: mergeVirtualModels(current, patch) }),
    ...(secretProvidersPatch !== undefined
      ? { secretProviders: mergeSettingsEntries(current.secretProviders, secretProvidersPatch) }
      : {}),
    ...(usagePriceOverridesPatch !== undefined
      ? {
          usagePriceOverrides: mergeSettingsEntries(
            current.usagePriceOverrides,
            usagePriceOverridesPatch,
          ),
        }
      : {}),
    ...(usageModelAliasesPatch !== undefined
      ? {
          usageModelAliases: mergeSettingsEntries(
            current.usageModelAliases,
            usageModelAliasesPatch,
          ),
        }
      : {}),
    // Each server is replaced whole: deepMerge would mix a stdio and an http
    // transport, or keep a variable the client removed.
    ...(mcpServersPatch !== undefined
      ? { mcpServers: mergeSettingsEntries(current.mcpServers, mcpServersPatch) }
      : {}),
    ...(patch.disabledSkills !== undefined ? { disabledSkills: patch.disabledSkills } : {}),
    ...(patch.sourceControlWriterModelSelection !== undefined
      ? { sourceControlWriterModelSelection: patch.sourceControlWriterModelSelection }
      : {}),
    ...(patch.reviewGuideModelSelection !== undefined
      ? { reviewGuideModelSelection: patch.reviewGuideModelSelection }
      : {}),
    ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
    ...(providerHealthRefreshInterval !== undefined ? { providerHealthRefreshInterval } : {}),
  };
  const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
    nextWithReplacementsBase.backgroundActivity,
  );
  const resolvedBackgroundActivity = resolveBackgroundActivitySettings(
    normalizedBackgroundActivity,
  );
  const updated = {
    ...withIdleCompaction(nextWithReplacementsBase, patchedIdleCompaction(current, patch)),
    codexMcpToolApprovals,
    ...deriveLegacyProjectOverrides(nextWithReplacementsBase),
    backgroundActivity: normalizedBackgroundActivity,
    automaticGitFetchInterval: resolvedBackgroundActivity.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolvedBackgroundActivity.providerHealthRefreshInterval,
    backgroundActivityProfile: resolvedBackgroundActivity.profile,
    nativeSubagentDefaults: mergeSettingsEntries(
      current.nativeSubagentDefaults,
      nativeSubagentDefaultsPatch ?? {},
    ),
    delegationProfiles: [...delegationProfiles.values()],
  };
  const nextWithReplacements = removeProjectMcpServer
    ? setProjectMcpServer(
        updated,
        removeProjectMcpServer.projectId,
        removeProjectMcpServer.name,
        null,
      )
    : updated;
  if (!selectionPatch) {
    return nextWithReplacements;
  }
  if (selectionPatch.virtualModelId) {
    return {
      ...nextWithReplacements,
      textGenerationModelSelection: virtualModelReference(selectionPatch.virtualModelId),
    };
  }

  const instanceId = selectionPatch.instanceId ?? current.textGenerationModelSelection.instanceId;
  const model = selectionPatch.model ?? current.textGenerationModelSelection.model;
  const options = shouldReplaceTextGenerationModelSelection(selectionPatch)
    ? selectionPatch.options
    : mergeModelSelectionOptionsById({
        current: current.textGenerationModelSelection.options,
        patch: selectionPatch.options,
      });

  return {
    ...nextWithReplacements,
    textGenerationModelSelection: createModelSelection(instanceId, model, options),
  };
}

export function resolveModelPreferences(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences> = {},
): ModelPreferences {
  return {
    favorites: settings.favorites ?? legacy.favorites ?? [],
    providerModelPreferences:
      settings.providerModelPreferences ?? legacy.providerModelPreferences ?? {},
  };
}

type ModelFavorite = ModelPreferences["favorites"][number];
type FavoriteCatalog = ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>;

// A provider's model list is replaced, never changed, so each list is indexed once.
const slugsByModelName = new WeakMap<ServerProvider["models"], Map<string, string>>();

/**
 * The catalog slug of the row a saved favorite sits on. Older mobile builds saved a favorite
 * under an alias of its model, such as Antigravity's default. An exact slug wins over an alias,
 * and a model the instance does not list keeps its saved name.
 */
export function resolveModelFavoriteSlug(
  providers: FavoriteCatalog,
  favorite: ModelFavorite,
): string {
  const models = providers.find((provider) => provider.instanceId === favorite.provider)?.models;
  if (!models) return favorite.model;
  let slugs = slugsByModelName.get(models);
  if (!slugs) {
    slugs = new Map();
    for (const model of models) {
      for (const alias of model.aliases ?? []) {
        if (!slugs.has(alias)) slugs.set(alias, model.slug);
      }
    }
    for (const model of models) slugs.set(model.slug, model.slug);
    slugsByModelName.set(models, slugs);
  }
  return slugs.get(favorite.model) ?? favorite.model;
}

/**
 * The `setModelFavorites` changes that star or unstar the catalog row `row.model`. A star saves
 * the slug. An unstar also names each saved alias of the row, because the server removes by exact
 * model.
 */
export function modelFavoriteChanges(
  providers: FavoriteCatalog,
  favorites: ReadonlyArray<ModelFavorite>,
  row: ModelFavorite,
  favorite: boolean,
): NonNullable<ServerSettingsPatch["setModelFavorites"]> {
  const saved = favorite
    ? []
    : favorites
        .filter(
          (candidate) =>
            candidate.provider === row.provider &&
            resolveModelFavoriteSlug(providers, candidate) === row.model,
        )
        .map((candidate) => candidate.model);
  return [...new Set([row.model, ...saved])].map((model) => ({
    provider: row.provider,
    model,
    favorite,
  }));
}

/** Empty legacy values do not claim ownership before another client can migrate its saved list. */
export function modelPreferencesMigrationPatch(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences>,
): ServerSettingsPatch | null {
  const favorites =
    settings.favorites === null && (legacy.favorites?.length ?? 0) > 0
      ? legacy.favorites
      : undefined;
  const providerModelPreferences =
    settings.providerModelPreferences === null &&
    Object.keys(legacy.providerModelPreferences ?? {}).length > 0
      ? legacy.providerModelPreferences
      : undefined;
  return favorites === undefined && providerModelPreferences === undefined
    ? null
    : {
        migrateModelPreferences: {
          ...(favorites === undefined ? {} : { favorites }),
          ...(providerModelPreferences === undefined ? {} : { providerModelPreferences }),
        },
      };
}
