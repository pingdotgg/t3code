import { resolveTextGenerationProvider } from "@t3tools/client-runtime/provider-instance-settings";
import {
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type ServerSettings,
  type ClientSettings,
  UnifiedSettings,
} from "@t3tools/contracts/settings";
import {
  type CustomModelDefinition,
  createModelSelection,
  normalizeCustomModelSlug,
  readCustomModelEntries,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { getComposerProviderState } from "./components/chat/composerProviderState";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import {
  scopedModelSelectionsAreMixed,
  type ScopedModelTarget,
} from "@t3tools/client-runtime/scoped-model-selection";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import {
  getDefaultServerModel,
  getProviderModels,
  hasRuntimeModelCatalog,
  isRuntimeModelDefaultAlias,
  resolveSelectableProvider,
} from "./providerModels";
import { ModelEsque } from "./components/chat/providerIconUtils";
import {
  type ProviderInstanceEntry,
  deriveProviderInstanceEntries,
  NO_PROVIDER_MODEL_SELECTION,
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
} from "./providerInstances";
import { MAX_CUSTOM_MODEL_LENGTH } from "@t3tools/client-runtime/custom-model-editor";
import { sortModelsForProviderInstance } from "@t3tools/client-runtime/model-ordering";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";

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
  notice?: string;
  isUnavailable?: boolean;
  isHidden?: boolean;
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
  if (model.notice) option.notice = model.notice;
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
    options.flatMap((option) => {
      if (option.isCustom || !hiddenModels.has(option.slug)) return [option];
      return option.slug === keptSlug ? [{ ...option, isHidden: true }] : [];
    }),
    { modelOrder: preferences.modelOrder },
  );
}

function normalizeCustomModelEntries(
  models: ReadonlyArray<CustomModelDefinition>,
  builtInModelSlugs: ReadonlySet<string>,
): CustomModelDefinition[] {
  const normalizedModels: CustomModelDefinition[] = [];
  const seen = new Set<string>();

  for (const candidate of models) {
    if (
      candidate.slug.length > MAX_CUSTOM_MODEL_LENGTH ||
      builtInModelSlugs.has(candidate.slug) ||
      seen.has(candidate.slug)
    ) {
      continue;
    }

    seen.add(candidate.slug);
    normalizedModels.push(candidate);
  }

  return normalizedModels;
}

function getAppModelOptions(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind,
  selectedModel?: string | null,
): AppModelOption[] {
  const rawModels = getProviderModels(providers, provider);
  // Server custom-model snapshots can lag removals; rebuild custom rows from settings.
  const options: AppModelOption[] = rawModels
    .filter((model) => !model.isCustom)
    .map((model) => toAppModelOption(model, provider));
  const seen = new Set(options.map((option) => option.slug));
  const builtInModelSlugs = new Set(
    Arr.filterMap(getProviderModels(providers, provider), (model) =>
      model.isCustom ? Result.failVoid : Result.succeed(model.slug),
    ),
  );

  const defaultInstanceId = defaultInstanceIdForDriver(provider);
  const customModels = readInstanceCustomModels(settings, defaultInstanceId, provider);
  for (const entry of normalizeCustomModelEntries(customModels, builtInModelSlugs)) {
    if (seen.has(entry.slug)) {
      continue;
    }

    seen.add(entry.slug);
    const shortName = resolveModelShortName(entry, provider);
    options.push({
      slug: entry.slug,
      name: entry.name,
      isCustom: true,
      ...(shortName ? { shortName } : {}),
    });
  }

  const preferences = readInstanceModelPreferences(settings, defaultInstanceId);
  return appendUnavailableDynamicModelSelection(
    applyInstanceModelPreferences(options, preferences),
    rawModels,
    provider,
    selectedModel,
    preferences.hiddenModels,
  );
}

export function getAppModelOptionsForInstance(
  settings: UnifiedSettings,
  entry: ProviderInstanceEntry,
  selectedModel?: string | null,
  // Started threads and saved tasks keep a model the user hid later; hiding only affects new choices.
  listOptions?: { readonly keepHiddenSelection?: boolean },
): AppModelOption[] {
  const options: AppModelOption[] = entry.models
    .filter((model) => !model.isCustom)
    .map((model) => toAppModelOption(model, entry.driverKind));
  const seen = new Set(options.map((option) => option.slug));
  const builtInModelSlugs = new Set(
    Arr.filterMap(entry.models, (model) =>
      model.isCustom ? Result.failVoid : Result.succeed(model.slug),
    ),
  );

  const customModels = readInstanceCustomModels(settings, entry.instanceId, entry.driverKind);
  for (const custom of normalizeCustomModelEntries(customModels, builtInModelSlugs)) {
    if (seen.has(custom.slug)) {
      continue;
    }

    seen.add(custom.slug);
    const shortName = resolveModelShortName(custom, entry.driverKind);
    options.push({
      slug: custom.slug,
      name: custom.name,
      isCustom: true,
      ...(shortName ? { shortName } : {}),
    });
  }

  const preferences = readInstanceModelPreferences(settings, entry.instanceId);
  return appendUnavailableDynamicModelSelection(
    applyInstanceModelPreferences(
      options,
      preferences,
      listOptions?.keepHiddenSelection ? selectedModel : null,
    ),
    entry.models,
    entry.driverKind,
    selectedModel,
    preferences.hiddenModels,
  );
}

export function resolveAppModelSelection(
  provider: ProviderDriverKind,
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedModel: string | null | undefined,
): string {
  const resolvedProvider = resolveSelectableProvider(providers, provider);
  const options = getAppModelOptions(settings, providers, resolvedProvider, selectedModel);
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
  const entry = deriveProviderInstanceEntries(providers).find(
    (candidate) => candidate.instanceId === instanceId,
  );
  if (!entry) return null;
  const options = getAppModelOptionsForInstance(
    settings,
    entry,
    resolutionOptions?.preserveUnavailableSelection || resolutionOptions?.preserveHiddenSelection
      ? selectedModel
      : null,
    { keepHiddenSelection: resolutionOptions?.preserveHiddenSelection === true },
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
  targets: readonly ScopedModelTarget[],
): boolean {
  const selections = targets.map(({ projectId, settings, providers }) => {
    const stored = settings.defaultModelSelection;
    const selection =
      stored === null
        ? resolveProjectDefaultProviderModelSelection(providers, settings, projectId)
        : resolveDefaultProviderModelSelection(providers, stored);
    return {
      providers,
      projectId,
      settings,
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
  return (
    scopedModelSelectionsAreMixed(selections, (target) => target.stored) ||
    scopedModelSelectionsAreMixed(selections, (target) => target.effective)
  );
}

export function offersScopedModel(client: ClientSettings) {
  return (
    settings: ServerSettings,
    provider: ServerProvider,
    model: string,
    textGeneration: boolean,
  ) => {
    const optionsFor = textGeneration
      ? getTextGenerationModelOptionsByInstance
      : getCustomModelOptionsByInstance;
    const options = optionsFor(
      { ...client, ...settings, ...resolveModelPreferences(settings, client) },
      [provider],
    ).get(provider.instanceId);
    return options?.some((option) => option.slug === model && !option.isUnavailable) ?? false;
  };
}

export function getCustomModelOptionsByInstance(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedInstanceId?: ProviderInstanceId | null,
  selectedModel?: string | null,
  listOptions?: { readonly keepHiddenSelection?: boolean },
): ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>> {
  const out = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>();
  for (const entry of deriveProviderInstanceEntries(providers)) {
    out.set(
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selectedInstanceId ? selectedModel : null,
        listOptions,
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
  const provider = resolveTextGenerationProvider(
    selection.instanceId,
    scopedEntries
      ? providers.filter((candidate) =>
          scopedEntries.some(
            (scoped) => scoped.instanceId === candidate.instanceId && scoped.enabled,
          ),
        )
      : providers,
  );
  const entry = provider && deriveProviderInstanceEntries([provider])[0];
  const selectedEntry = entry?.instanceId === selection.instanceId ? entry : undefined;
  if (entry) {
    const selectedModel = selectedEntry ? selection.model : null;
    // Use the cheap generation default; the catalog default is the expensive chat flagship.
    const options = getTextGenerationModelOptionsForInstance(settings, entry);
    const model =
      resolveSelectableModel(entry.driverKind, selectedModel, options) ??
      resolveSelectableModel(
        entry.driverKind,
        DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[entry.driverKind],
        options,
      ) ??
      options.find((option) => option.isDefault)?.slug ??
      options[0]?.slug ??
      entry.models.find((model) => model.supportsTextGeneration !== false)?.slug ??
      DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[entry.driverKind];
    if (!model) {
      return createModelSelection(entry.instanceId, "", []);
    }
    const provider = entry.driverKind;
    const { modelOptionsForDispatch } = getComposerProviderState({
      provider,
      model,
      models: entry.models,
      modelOptions: selectedEntry ? selection.options : undefined,
      includePlanAgent: selectsPlanAgent(selection.options),
    });

    return createModelSelection(entry.instanceId, model, modelOptionsForDispatch);
  }

  return NO_PROVIDER_MODEL_SELECTION;
}
