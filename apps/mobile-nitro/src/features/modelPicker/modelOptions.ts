import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import { formatProviderUpdateRequiredNotice } from "@t3tools/client-runtime/providerUpdateRequiredModels";
import {
  createProviderInstanceBadgeResolver,
  type ProviderInstanceBadge,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import type { ModelCapabilities, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";
import type { M } from "gt-i18n";

export type ModelOption = {
  readonly key: string;
  readonly label: string;
  readonly shortName: string;
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly providerIconUrl: string | null;
  readonly providerBadge: ProviderInstanceBadge | undefined;
  readonly driver: string;
  readonly isDefault: boolean;
  readonly isLegacy: boolean;
  readonly notice?: string;
  readonly supportsAudioInput?: boolean;
  readonly capabilities: ModelCapabilities | null;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  readonly selection: ModelSelection;
};

export type ProviderGroup = {
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly providerIconUrl: string | null;
  readonly providerBadge: ProviderInstanceBadge | undefined;
  readonly driver: string;
  readonly models: ReadonlyArray<ModelOption>;
};

type Provider = ServerConfig["providers"][number];

/** A saved selection can name a model by an alias, such as Antigravity's default. */
function findSelectedModel(provider: Provider | undefined, model: string) {
  return (
    provider?.models.find((candidate) => candidate.slug === model) ??
    provider?.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

/**
 * The row `selection` sits on. A saved alias sits on the catalog row of its own instance. The
 * row keeps its catalog slug, so compare with this and not with the row's selection.
 */
export function findModelOption(
  config: ServerConfig | null,
  options: ReadonlyArray<ModelOption>,
  selection: ModelSelection | null,
): ModelOption | null {
  if (!selection) return null;
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const slug = findSelectedModel(provider, selection.model)?.slug ?? selection.model;
  return (
    options.find(
      (option) =>
        option.selection.instanceId === selection.instanceId && option.selection.model === slug,
    ) ?? null
  );
}

/**
 * The models a thread may switch to, as apps/mobile's buildModelOptions lists them: providers the
 * policy allows, enabled for the project, installed and signed in; hidden models left out unless
 * selected; each provider's saved order. The current selection is always listed.
 */
export function buildModelOptions(
  config: ServerConfig | null,
  current: ModelSelection | null,
  projectId: ProjectId | null,
): ReadonlyArray<ModelOption> {
  if (config === null) return computeModelOptions(config, current, projectId);
  let byArguments = modelOptionsCache.get(config);
  if (!byArguments) {
    byArguments = new Map();
    modelOptionsCache.set(config, byArguments);
  }
  const key = JSON.stringify([hiddenSelection(config, current), projectId]);
  let options = byArguments.get(key);
  if (!options) {
    options = computeModelOptions(config, current, projectId);
    byArguments.set(key, options);
  }
  return options;
}

// A config is replaced, never changed, when the server pushes one. The composer, its menus and
// the picker each rebuild options on every render for every model offered, hundreds with some
// providers.
const modelOptionsCache = new WeakMap<ServerConfig, Map<string, ReadonlyArray<ModelOption>>>();

/** The selection changes the list only when it keeps a hidden model listed. */
function hiddenSelection(config: ServerConfig, current: ModelSelection | null) {
  const hidden = current
    ? config.settings?.providerModelPreferences?.[current.instanceId]?.hiddenModels
    : undefined;
  if (!current || !hidden?.length) return null;
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === current.instanceId,
  );
  const model = findSelectedModel(provider, current.model);
  return model && !model.isCustom && hidden.includes(model.slug)
    ? [current.instanceId, model.slug]
    : null;
}

function isProviderUsable(
  config: ServerConfig | null,
  provider: Provider,
  projectId: ProjectId | null,
): boolean {
  return (
    (!isProviderDriverKind(provider.driver) ||
      isManagedDriverAllowed(config?.managedPolicy, provider.driver)) &&
    (config?.settings
      ? resolveReportedProviderEnabled(config.settings, projectId, provider)
      : provider.enabled) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    !(provider.driver === "antigravity" && provider.availability === "unavailable")
  );
}

function computeModelOptions(
  config: ServerConfig | null,
  current: ModelSelection | null,
  projectId: ProjectId | null,
): ReadonlyArray<ModelOption> {
  const options = new Map<string, ModelOption>();
  const providerBadgeFor = createProviderInstanceBadgeResolver(config);
  for (const provider of config?.providers ?? []) {
    if (!isProviderUsable(config, provider, projectId)) continue;
    const providerLabel = resolveProviderInstanceDisplayName({
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName: provider.displayName,
    });
    const providerBadge = providerBadgeFor(provider.instanceId);
    const preferences = config?.settings?.providerModelPreferences?.[provider.instanceId];
    const hidden = new Set(preferences?.hiddenModels ?? []);
    const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
    const selectedSlug =
      current?.instanceId === provider.instanceId
        ? findSelectedModel(provider, current.model)?.slug
        : undefined;
    const models = provider.models.filter(
      (model) => model.isCustom || !hidden.has(model.slug) || model.slug === selectedSlug,
    );
    if (order.size > 0) {
      models.sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity));
    }
    for (const model of models) {
      const key = `${provider.instanceId}:${model.slug}`;
      options.set(key, {
        key,
        label: model.name,
        shortName:
          resolveModelShortName(
            model,
            isProviderDriverKind(provider.driver) ? provider.driver : null,
          ) ?? model.name,
        providerKey: provider.instanceId,
        providerLabel,
        providerIconUrl: provider.iconUrl ?? null,
        providerBadge,
        driver: provider.driver,
        isDefault: model.isDefault === true,
        isLegacy: model.isLegacy === true,
        ...(model.notice ? { notice: model.notice } : {}),
        supportsAudioInput: model.supportsAudioInput === true,
        capabilities: model.capabilities,
        supportedRuntimeModes: provider.supportedRuntimeModes,
        selection: { instanceId: provider.instanceId, model: model.slug },
      });
    }
  }
  return [...options.values()];
}

export function groupByProvider(
  options: ReadonlyArray<ModelOption>,
  config: ServerConfig | null = null,
  projectId: ProjectId | null = null,
): ReadonlyArray<ProviderGroup> {
  const groups = new Map<string, ProviderGroup & { models: ModelOption[] }>();
  for (const option of options) {
    const group = groups.get(option.providerKey);
    if (group) group.models.push(option);
    else
      groups.set(option.providerKey, {
        providerKey: option.providerKey,
        providerLabel: option.providerLabel,
        providerIconUrl: option.providerIconUrl,
        providerBadge: option.providerBadge,
        driver: option.driver,
        models: [option],
      });
  }
  if (!config) return [...groups.values()];
  const providerBadgeFor = createProviderInstanceBadgeResolver(config);
  return config.providers.flatMap((provider) => {
    const existing = groups.get(provider.instanceId);
    if (existing) return existing;
    if (!isProviderUsable(config, provider, projectId) || !provider.updateRequiredModels?.length) {
      return [];
    }
    return {
      providerKey: provider.instanceId,
      providerLabel: resolveProviderInstanceDisplayName(provider),
      providerIconUrl: provider.iconUrl ?? null,
      providerBadge: providerBadgeFor(provider.instanceId),
      driver: provider.driver,
      models: [],
    };
  });
}

export type ModelPickerRail = "favorites" | string;

function favoritedUpdateRequiredModels(provider: Provider, favoriteKeys: ReadonlySet<string>) {
  return (provider.updateRequiredModels ?? []).filter((model) =>
    favoriteKeys.has(`${provider.instanceId}:${model.slug}`),
  );
}

export function resolveModelPickerRail(params: {
  readonly railChoice: ModelPickerRail | null;
  readonly config: ServerConfig | null;
  readonly projectId: ProjectId | null;
  readonly groups: ReadonlyArray<ProviderGroup>;
  readonly options: ReadonlyArray<ModelOption>;
  readonly favoriteKeys: ReadonlySet<string>;
  readonly current: ModelOption | null;
  readonly selection: ModelSelection | null;
}): ModelPickerRail {
  const { railChoice, config, projectId, groups, options, favoriteKeys, current, selection } =
    params;
  if (
    railChoice !== null &&
    (railChoice === "favorites" || groups.some((group) => group.providerKey === railChoice))
  ) {
    return railChoice;
  }
  if (
    favoriteKeys.size > 0 &&
    (options.some((option) => favoriteKeys.has(option.key)) ||
      (config?.providers ?? []).some(
        (provider) =>
          isProviderUsable(config, provider, projectId) &&
          favoritedUpdateRequiredModels(provider, favoriteKeys).length > 0,
      ))
  ) {
    return "favorites";
  }
  return (
    current?.providerKey ??
    groups.find((group) => group.providerKey === selection?.instanceId)?.providerKey ??
    groups.find((group) => group.models.length > 0)?.providerKey ??
    groups[0]?.providerKey ??
    "favorites"
  );
}

export function buildProviderUpdateNotices(params: {
  readonly config: ServerConfig | null;
  readonly projectId: ProjectId | null;
  readonly rail: ModelPickerRail;
  readonly query: string;
  readonly favoriteKeys: ReadonlySet<string>;
  readonly resolve?: M;
  readonly locale?: string;
}): ReadonlyArray<{ readonly instanceId: string; readonly text: string }> {
  const { config, projectId, rail, query, favoriteKeys, resolve, locale } = params;
  const searching = query.trim().length > 0;
  return (config?.providers ?? []).flatMap((provider) => {
    if (!provider.updateRequiredModels?.length || !isProviderUsable(config, provider, projectId)) {
      return [];
    }
    if (!searching && rail !== "favorites" && provider.instanceId !== rail) return [];
    const target =
      !searching && rail === "favorites"
        ? {
            ...provider,
            updateRequiredModels: favoritedUpdateRequiredModels(provider, favoriteKeys),
          }
        : provider;
    const text = formatProviderUpdateRequiredNotice(target, query, resolve, locale);
    return text ? { instanceId: provider.instanceId, text } : [];
  });
}

/** The model's option descriptors (effort, fast mode, ultracode…) with the selection's values. */
export function optionDescriptors(option: ModelOption | null, selection: ModelSelection | null) {
  return option?.capabilities
    ? getProviderOptionDescriptors({ caps: option.capabilities, selections: selection?.options })
    : [];
}

/** `selection` with option `id` set to `value`, replacing any earlier value. */
export function withOption(
  selection: ModelSelection,
  id: string,
  value: ProviderOptionSelection["value"],
): ModelSelection {
  return {
    ...selection,
    options: [...(selection.options ?? []).filter((option) => option.id !== id), { id, value }],
  };
}

/**
 * apps/mobile's isModelSelectionUnavailable: the selection's provider is off for the project,
 * barred by policy, or an Antigravity model it can no longer run.
 */
export function isModelSelectionUnavailable(
  config: ServerConfig | null,
  selection: ModelSelection | null,
  projectId: ProjectId | null,
): boolean {
  if (!config || !selection) return false;
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const projectOverride =
    projectId && config.settings
      ? config.settings.projectSettingsOverrides[projectId]?.providerInstances?.[
          selection.instanceId
        ]?.enabled
      : undefined;
  if (projectOverride === false) return true;
  if (
    provider !== undefined &&
    !(config.settings
      ? resolveReportedProviderEnabled(config.settings, projectId, provider)
      : provider.enabled)
  ) {
    return true;
  }
  const driver =
    provider?.driver ?? config.settings?.providerInstances[selection.instanceId]?.driver;
  if (
    driver !== undefined &&
    isProviderDriverKind(driver) &&
    !isManagedDriverAllowed(config.managedPolicy, driver)
  ) {
    return true;
  }
  return (
    driver === "antigravity" &&
    (!provider ||
      !provider.installed ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable" ||
      !findSelectedModel(provider, selection.model))
  );
}
