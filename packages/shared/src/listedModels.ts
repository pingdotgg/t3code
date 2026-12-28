import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import { readCustomModelEntries } from "./model.ts";

export type ModelListSource = {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
};

/** A saved selection can name a model by an alias, such as Antigravity's default. */
export function findProviderModel(provider: ServerProvider, model: string) {
  return (
    provider.models.find((candidate) => candidate.slug === model) ??
    provider.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

/** A remembered, default or seeded model that needs an update gives way; a pick or custom model stays. */
export const modelNeedsProviderUpdate = (
  provider: Pick<ServerProvider, "models" | "updateRequiredModels"> | undefined,
  slug: string,
) =>
  provider?.updateRequiredModels?.some((model) => model.slug === slug) === true &&
  !provider.models.some((model) => model.slug === slug);

/**
 * Hidden by the user or in need of a provider update. Custom models stay visible either way.
 * Settings reach clients before the refreshed provider list, so a model not reported yet counts as
 * custom once it is saved as one.
 */
export function isModelHidden(
  settings: Pick<ServerSettings, "providerModelPreferences" | "providerInstances">,
  provider: ServerProvider,
  model: string,
): boolean {
  const known = findProviderModel(provider, model);
  const slug = known?.slug ?? model;
  const needsProviderUpdate = modelNeedsProviderUpdate(provider, model);
  const hidden =
    settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels?.includes(slug) ?? false;
  if (!hidden && !needsProviderUpdate) {
    return false;
  }
  if (known) return !known.isCustom;
  const config = settings.providerInstances?.[provider.instanceId]?.config as
    | { customModels?: unknown }
    | undefined;
  return !readCustomModelEntries(config?.customModels).some((entry) => entry.slug === slug);
}

export function isProviderRunnable(
  { settings, managedPolicy }: Omit<ModelListSource, "providers">,
  projectId: ProjectId | null,
  provider: ServerProvider,
): boolean {
  return (
    (!isProviderDriverKind(provider.driver) ||
      isManagedDriverAllowed(managedPolicy, provider.driver)) &&
    resolveReportedProviderEnabled(settings, projectId, provider) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable"
  );
}

/** The first model the picker lists, a provider's default first; `preferred` is tried before the rest. */
export function firstListedModel(
  source: ModelListSource,
  projectId: ProjectId | null,
  preferred: ModelSelection["instanceId"] | null,
): ModelSelection | null {
  const { settings, providers } = source;
  const listed = providers
    .filter((provider) => isProviderRunnable(source, projectId, provider))
    .flatMap((provider) => {
      const preferences = settings.providerModelPreferences?.[provider.instanceId];
      const hidden = new Set(preferences?.hiddenModels ?? []);
      const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
      return provider.models
        .filter((model) => !model.isLegacy && (model.isCustom || !hidden.has(model.slug)))
        .sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity))
        .map((model) => ({ instanceId: provider.instanceId, model }));
    });
  const samePreferred = listed.filter(({ instanceId }) => instanceId === preferred);
  const candidates = samePreferred.length > 0 ? samePreferred : listed;
  const first = candidates.find(({ model }) => model.isDefault) ?? candidates[0];
  return first ? { instanceId: first.instanceId, model: first.model.slug } : null;
}

/** A saved default as it stands, or a model the picker lists when it is hidden or needs an update. */
export function replaceHiddenModel(
  source: ModelListSource,
  projectId: ProjectId | null,
  selection: ModelSelection | null,
): ModelSelection | null {
  const provider = source.providers.find(
    (candidate) => candidate.instanceId === selection?.instanceId,
  );
  if (!selection || !provider || !isModelHidden(source.settings, provider, selection.model)) {
    return selection;
  }
  const listed = firstListedModel(source, projectId, provider.instanceId);
  // An update brings the model back, so another provider must not replace it.
  return modelNeedsProviderUpdate(provider, selection.model) &&
    listed?.instanceId !== provider.instanceId
    ? selection
    : listed;
}
