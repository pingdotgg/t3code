import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ModelCapabilities,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  type CustomModelDefinition,
  createModelCapabilities,
  resolveSelectableModel,
} from "@t3tools/shared/model";

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});
const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");
const RUNTIME_MODEL_CATALOG_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "opencode",
  "antigravity",
  "cursor",
  "pi",
  "acpRegistry",
]);

// These drivers discover models at runtime, so a refresh can briefly omit a model the user chose.
export function hasRuntimeModelCatalog(provider: ProviderDriverKind): boolean {
  return RUNTIME_MODEL_CATALOG_DRIVERS.has(provider);
}

// These markers follow the session's current model rather than naming an unavailable model.
export function isRuntimeModelDefaultAlias(
  provider: ProviderDriverKind,
  model: string | null | undefined,
): boolean {
  return (
    (provider === "antigravity" || provider === "acpRegistry") &&
    model === DEFAULT_MODEL_BY_PROVIDER[provider]
  );
}

// Antigravity lists its default model only as an alias, which a slug lookup would call missing.
export function keepsUnavailableModelOptions(
  provider: ProviderDriverKind,
  model: string | null | undefined,
): boolean {
  return (
    provider !== "antigravity" &&
    !isRuntimeModelDefaultAlias(provider, model) &&
    hasRuntimeModelCatalog(provider)
  );
}

export function formatProviderDriverKindLabel(provider: ProviderDriverKind): string {
  return provider
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

// A provider can start reporting a slug the user already saved as a custom entry. The catalog row
// then wins with `isCustom: false`, so the saved entry, not `isCustom`, decides whether the row
// keeps the custom badge and its edit/remove controls.
export function hasCustomModelOverride(
  customModels: ReadonlyArray<Pick<CustomModelDefinition, "slug">>,
  model: Pick<ServerProviderModel, "slug" | "isCustom">,
): boolean {
  return model.isCustom || customModels.some((entry) => entry.slug === model.slug);
}

export function getProviderModels(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind,
): ReadonlyArray<ServerProviderModel> {
  return getProviderSnapshot(providers, provider)?.models ?? [];
}

function getProviderSnapshot(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind,
): ServerProvider | undefined {
  const defaultInstanceId = defaultInstanceIdForDriver(provider);
  return providers.find((candidate) => candidate.instanceId === defaultInstanceId);
}

export function resolveSelectableProvider(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind | ProviderInstanceId | null | undefined,
): ProviderDriverKind {
  const requestedEntry = providers.find((candidate) => candidate.instanceId === provider);
  if (requestedEntry?.enabled) {
    return requestedEntry.driver;
  }
  return providers.find((candidate) => candidate.enabled)?.driver ?? DEFAULT_DRIVER_KIND;
}

export function getProviderModelCapabilities(
  models: ReadonlyArray<ServerProviderModel>,
  model: string | null | undefined,
  provider: ProviderDriverKind,
  includePlanAgent = false,
): ModelCapabilities {
  const slug = resolveSelectableModel(provider, model, models);
  const selectedModel = models.find((candidate) => candidate.slug === slug);
  const caps = selectedModel?.capabilities ?? EMPTY_CAPABILITIES;
  if (includePlanAgent) {
    return caps;
  }
  return withoutPlanAgentOption(caps);
}

function withoutPlanAgentOption(caps: ModelCapabilities): ModelCapabilities {
  return {
    ...caps,
    optionDescriptors: (caps.optionDescriptors ?? []).flatMap((descriptor) => {
      if (descriptor.type !== "select" || descriptor.id !== "agent") {
        return [descriptor];
      }
      const options = descriptor.options.filter((option) => option.id !== "plan");
      if (options.length === 0) {
        return [];
      }
      const { currentValue: storedValue, ...rest } = descriptor;
      const currentValue =
        storedValue && options.some((option) => option.id === storedValue)
          ? storedValue
          : options.find((option) => option.isDefault)?.id;
      return [{ ...rest, options, ...(currentValue ? { currentValue } : {}) }];
    }),
  };
}

export function getDefaultServerModel(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind,
): string {
  const models = getProviderModels(providers, provider);
  return (
    models.find((model) => model.isDefault && !model.isCustom)?.slug ??
    models.find((model) => !model.isCustom)?.slug ??
    models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[provider] ??
    DEFAULT_MODEL
  );
}
