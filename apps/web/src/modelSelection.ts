import {
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  isProviderTextGenerationCapable,
  readProviderPreparationSelection,
  type ModelSelection,
  type ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  type CustomModelDefinition,
  createModelSelection,
  normalizeCustomModelSlug,
  readCustomModelEntries,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { getComposerProviderState } from "./components/chat/composerProviderState";
import { type ClientSettings, UnifiedSettings } from "@t3tools/contracts/settings";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import {
  getDefaultProviderSnapshot,
  getDefaultServerModel,
  hasRuntimeModelCatalog,
  isRuntimeModelDefaultAlias,
  resolveSelectableProvider,
} from "./providerModels";
import { ModelEsque } from "./components/chat/providerIconUtils";
import {
  type ProviderInstanceEntry,
  deriveProviderInstanceEntries,
  deriveProviderInstanceEntry,
  NO_PROVIDER_MODEL_SELECTION,
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
} from "./providerInstances";
import { sortModelsForProviderInstance } from "./modelOrdering";
import {
  isPreparationCatalogStale,
  resolveModelShortName,
} from "@t3tools/client-runtime/provider-clients";

export const MAX_CUSTOM_MODEL_LENGTH = 256;
const DEFAULT_TEXT_GENERATION_INSTANCE_ID = ProviderInstanceId.make("codex");

// Legacy per-driver buckets would leak custom-instance models into stock instances.
export function readInstanceCustomModels(
  settings: UnifiedSettings,
  instanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
): ReadonlyArray<CustomModelDefinition> {
  if (driverKind === "antigravity") return [];
  const instance = settings.providerInstances?.[instanceId];
  const config = instance?.config;
  if (config !== null && typeof config === "object") {
    const value = (config as Record<string, unknown>).customModels;
    if (Array.isArray(value)) {
      return readCustomModelEntries(value);
    }
  }
  return [];
}

export interface AppModelOption {
  slug: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  aliases?: ReadonlyArray<string>;
  badge?: "new";
  isCustom: boolean;
  isDefault?: boolean;
  isLegacy?: boolean;
  isUnavailable?: boolean;
}

function appendUnavailableDynamicModelSelection(
  options: AppModelOption[],
  rawModels: ReadonlyArray<ServerProvider["models"][number]>,
  provider: ProviderDriverKind,
  selectedModel: string | null | undefined,
  hiddenModels: ReadonlyArray<string>,
): AppModelOption[] {
  if (!hasRuntimeModelCatalog(provider)) return options;
  const slug = normalizeCustomModelSlug(selectedModel);
  if (!slug) return options;
  if (isRuntimeModelDefaultAlias(provider, slug)) return options;

  if (resolveSelectableModel(provider, slug, rawModels) !== null) return options;
  if (hiddenModels.includes(slug)) return options;
  if (options.some((option) => option.slug === slug)) return options;

  return [...options, { slug, name: slug, isCustom: false, isUnavailable: true }];
}

function toAppModelOption(
  model: ServerProvider["models"][number],
  driverKind: ProviderDriverKind,
): AppModelOption {
  const option: AppModelOption = {
    slug: model.slug,
    name: model.name,
    isCustom: model.isCustom,
  };
  const shortName = resolveModelShortName(model, driverKind);
  if (shortName) option.shortName = shortName;
  if (model.subProvider) option.subProvider = model.subProvider;
  if (model.aliases) option.aliases = model.aliases;
  if (model.badge) option.badge = model.badge;
  if (model.isDefault) option.isDefault = true;
  if (model.isLegacy) option.isLegacy = true;
  return option;
}

function readInstanceModelPreferences(
  settings: UnifiedSettings,
  instanceId: ProviderInstanceId,
): { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> } {
  const preferences = settings.providerModelPreferences?.[instanceId];
  return preferences?.hiddenModels ? preferences : { hiddenModels: [], modelOrder: [] };
}

function applyInstanceModelPreferences(
  options: ReadonlyArray<AppModelOption>,
  preferences: {
    readonly hiddenModels: ReadonlyArray<string>;
    readonly modelOrder: ReadonlyArray<string>;
  },
  keptSlug?: string | null,
): AppModelOption[] {
  const hiddenModels = new Set(preferences.hiddenModels);
  return sortModelsForProviderInstance(
    options.filter(
      (option) => option.isCustom || !hiddenModels.has(option.slug) || option.slug === keptSlug,
    ),
    { modelOrder: preferences.modelOrder },
  );
}

function exactCatalogModel(
  options: readonly AppModelOption[],
  selectedModel: string | null | undefined,
) {
  return options.find(({ slug }) => slug === selectedModel)?.slug ?? options[0]?.slug;
}

function preparedModelOptions(
  settings: UnifiedSettings,
  entry: ProviderInstanceEntry,
  keptSlug?: string | null,
): AppModelOption[] | undefined {
  const instance = settings.providerInstances?.[entry.instanceId];
  if (entry.snapshot.preparationCatalog === undefined) {
    return !entry.isAvailable &&
      readProviderPreparationSelection(instance?.environment) !== undefined
      ? []
      : undefined;
  }
  if (isPreparationCatalogStale(entry.snapshot, instance)) return [];
  return applyInstanceModelPreferences(
    entry.models.map(({ slug }) => ({ slug, name: slug, isCustom: false })),
    readInstanceModelPreferences(settings, entry.instanceId),
    keptSlug,
  );
}

function directModelOptions(
  settings: UnifiedSettings,
  {
    instanceId,
    driverKind,
    models,
  }: Pick<ProviderInstanceEntry, "instanceId" | "driverKind" | "models">,
  selectedModel?: string | null,
  keptSlug?: string | null,
): AppModelOption[] {
  // Server custom-model snapshots can lag removals; rebuild custom rows from settings.
  const options = models
    .filter((model) => !model.isCustom)
    .map((model) => toAppModelOption(model, driverKind));
  const builtInSlugs = new Set(options.map((option) => option.slug));
  for (const custom of readInstanceCustomModels(settings, instanceId, driverKind)) {
    if (custom.slug.length > MAX_CUSTOM_MODEL_LENGTH || builtInSlugs.has(custom.slug)) continue;
    const shortName = resolveModelShortName(custom, driverKind);
    options.push({
      slug: custom.slug,
      name: custom.name,
      isCustom: true,
      ...(shortName ? { shortName } : {}),
    });
  }

  const preferences = readInstanceModelPreferences(settings, instanceId);
  return appendUnavailableDynamicModelSelection(
    applyInstanceModelPreferences(options, preferences, keptSlug),
    models,
    driverKind,
    selectedModel,
    preferences.hiddenModels,
  );
}

export function getAppModelOptionsForInstance(
  settings: UnifiedSettings,
  entry: ProviderInstanceEntry,
  selectedModel?: string | null,
  // A started thread keeps a model the user hid after picking it; hiding only affects new choices.
  listOptions?: { readonly keepHiddenSelection?: boolean },
): AppModelOption[] {
  const keptSlug = listOptions?.keepHiddenSelection ? selectedModel : null;
  return (
    preparedModelOptions(settings, entry, keptSlug) ??
    directModelOptions(settings, entry, selectedModel, keptSlug)
  );
}

export function resolveAppModelSelection(
  provider: ProviderDriverKind,
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedModel: string | null | undefined,
): string {
  const resolvedProvider = resolveSelectableProvider(providers, provider);
  const snapshot = getDefaultProviderSnapshot(providers, resolvedProvider);
  const options = snapshot
    ? getAppModelOptionsForInstance(settings, deriveProviderInstanceEntry(snapshot), selectedModel)
    : directModelOptions(
        settings,
        {
          instanceId: defaultInstanceIdForDriver(resolvedProvider),
          driverKind: resolvedProvider,
          models: [],
        },
        selectedModel,
      );
  if (snapshot?.preparationCatalog !== undefined) {
    return exactCatalogModel(options, selectedModel) ?? "";
  }
  return (
    resolveSelectableModel(resolvedProvider, selectedModel, options) ??
    getDefaultServerModel(providers, resolvedProvider)
  );
}

export function resolveAppModelSelectionForInstance(
  instanceId: ProviderInstanceId,
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedModel: string | null | undefined,
  resolutionOptions?: {
    readonly preserveUnavailableSelection?: boolean;
    readonly preserveHiddenSelection?: boolean;
  },
): string | null {
  const snapshot = providers.find((candidate) => candidate.instanceId === instanceId);
  if (!snapshot) return null;
  const entry = deriveProviderInstanceEntry(snapshot);
  const keptSlug = resolutionOptions?.preserveHiddenSelection ? selectedModel : null;
  const prepared = preparedModelOptions(settings, entry, keptSlug);
  if (prepared !== undefined) return exactCatalogModel(prepared, selectedModel) ?? null;
  const options = directModelOptions(
    settings,
    entry,
    resolutionOptions?.preserveUnavailableSelection ? selectedModel : keptSlug,
    keptSlug,
  );
  const resolvedSelection = resolveSelectableModel(entry.driverKind, selectedModel, options);
  if (resolvedSelection) {
    return resolvedSelection;
  }
  if (resolutionOptions?.preserveUnavailableSelection && hasRuntimeModelCatalog(entry.driverKind)) {
    const unavailableSelection = normalizeCustomModelSlug(selectedModel);
    const hiddenModels = readInstanceModelPreferences(settings, entry.instanceId).hiddenModels;
    if (
      unavailableSelection &&
      !hiddenModels.includes(unavailableSelection) &&
      resolveSelectableModel(entry.driverKind, selectedModel, entry.models) === null &&
      !isRuntimeModelDefaultAlias(entry.driverKind, unavailableSelection)
    ) {
      return unavailableSelection;
    }
  }
  return options.find((option) => option.isDefault)?.slug ?? options[0]?.slug ?? null;
}

// New drafts carry the stored selection; capabilities resolve its raw options later.
export function resolveEffectiveDefaultModelSelection(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): ModelSelection {
  const model = resolveAppModelSelectionForInstance(
    selection.instanceId,
    settings,
    providers,
    selection.model,
    { preserveUnavailableSelection: true },
  );
  return model === null || model === selection.model ? selection : { ...selection, model };
}

export function defaultModelSelectionsAreMixed(
  clientSettings: ClientSettings,
  targets: ReadonlyArray<{
    projectId: ProjectId | null;
    settings: ServerSettings;
    providers: ReadonlyArray<ServerProvider>;
  }>,
): boolean {
  const selections = targets.map(({ projectId, settings, providers }) => {
    const stored = settings.defaultModelSelection;
    const selection =
      stored === null
        ? resolveProjectDefaultProviderModelSelection(providers, settings, projectId)
        : resolveDefaultProviderModelSelection(providers, stored);
    return {
      stored,
      effective: selection
        ? resolveEffectiveDefaultModelSelection(
            {
              ...clientSettings,
              ...settings,
              ...resolveModelPreferences(settings, clientSettings),
            },
            providers,
            selection,
          )
        : null,
    };
  });
  return selections.some((selection) => !Equal.equals(selection, selections[0]));
}

export function getCustomModelOptionsByInstance(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedInstanceId?: ProviderInstanceId | null,
  selectedModel?: string | null,
): ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>> {
  const out = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>();
  for (const entry of deriveProviderInstanceEntries(providers)) {
    out.set(
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selectedInstanceId ? selectedModel : null,
      ),
    );
  }
  return out;
}

function getTextGenerationModelOptionsForInstance(
  settings: UnifiedSettings,
  entry: ProviderInstanceEntry,
  selectedModel?: string | null,
): AppModelOption[] {
  const unsupported = new Set(
    entry.models
      .filter((model) => model.supportsTextGeneration === false)
      .map((model) => model.slug),
  );
  // Filter after custom entries are rebuilt so a display-name override cannot restore a model.
  return getAppModelOptionsForInstance(settings, entry, selectedModel).filter(
    (option) => !unsupported.has(option.slug),
  );
}

export function getTextGenerationModelOptionsByInstance(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedInstanceId?: ProviderInstanceId | null,
  selectedModel?: string | null,
): ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>> {
  return new Map(
    deriveProviderInstanceEntries(
      providers.filter((provider) => provider.supportsTextGeneration !== false),
    ).map((entry) => [
      entry.instanceId,
      getTextGenerationModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selectedInstanceId ? selectedModel : null,
      ),
    ]),
  );
}

export function selectsPlanAgent(options: ModelSelection["options"]): boolean {
  return options?.some((option) => option.id === "agent" && option.value === "plan") ?? false;
}

export function resolveAppModelSelectionState(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  // Project-scoped entries; snapshots alone carry only the environment's enabled flag.
  scopedEntries?: ReadonlyArray<ProviderInstanceEntry>,
): ModelSelection {
  const selection = settings.textGenerationModelSelection ?? {
    instanceId: DEFAULT_TEXT_GENERATION_INSTANCE_ID,
    model: DEFAULT_TEXT_GENERATION_MODEL,
  };
  const supportedProviders = providers.filter((provider) =>
    isProviderTextGenerationCapable(provider),
  );
  const entries = deriveProviderInstanceEntries(supportedProviders).filter(
    (entry) =>
      !scopedEntries ||
      scopedEntries.some((scoped) => scoped.instanceId === entry.instanceId && scoped.enabled),
  );
  const selectedEntry = entries.find(
    (entry) => entry.instanceId === selection.instanceId && entry.enabled && entry.isAvailable,
  );
  const entry =
    selectedEntry ?? entries.find((candidate) => candidate.enabled && candidate.isAvailable);
  if (entry) {
    const selectedModel = selectedEntry ? selection.model : null;
    // Use the cheap generation default; the catalog default is the expensive chat flagship.
    const options = getTextGenerationModelOptionsForInstance(settings, entry);
    const model =
      entry.snapshot.preparationCatalog === undefined
        ? (resolveSelectableModel(entry.driverKind, selectedModel, options) ??
          resolveSelectableModel(
            entry.driverKind,
            DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[entry.driverKind],
            options,
          ) ??
          options.find((option) => option.isDefault)?.slug ??
          options[0]?.slug ??
          entry.models.find((model) => model.supportsTextGeneration !== false)?.slug ??
          DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[entry.driverKind])
        : exactCatalogModel(options, selectedModel);
    if (!model) {
      return createModelSelection(entry.instanceId, "", []);
    }
    const provider = entry.driverKind;
    const { modelOptionsForDispatch } = getComposerProviderState({
      provider,
      model,
      models: entry.models,
      modelOptions: selectedEntry ? selection.options : undefined,
      planModeEnabled: settings.planModeEnabled || selectsPlanAgent(selection.options),
    });

    return createModelSelection(entry.instanceId, model, modelOptionsForDispatch);
  }

  return NO_PROVIDER_MODEL_SELECTION;
}
