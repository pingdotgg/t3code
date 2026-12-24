import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import { normalizeSelectionOptions } from "@t3tools/shared/model";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";

import { modelNeedsProviderUpdate } from "./providerUpdateRequiredModels.ts";

export type ScheduledTaskModelSource = {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
};

/** A saved selection can name a model by an alias, such as Antigravity's default. */
function findModel(provider: ServerProvider, model: string) {
  return (
    provider.models.find((candidate) => candidate.slug === model) ??
    provider.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

/**
 * The model a new scheduled task starts on: the project's default, then the environment's, then
 * the first model the picker lists (its default first). Each must be one the task can run and
 * the picker lists; a default that is hidden or needs a provider update falls back within its own
 * provider first.
 */
export function scheduledTaskDefaultModel(
  source: ScheduledTaskModelSource | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
): ModelSelection | null {
  if (!source) return null;
  const { settings, providers, managedPolicy } = source;
  const projectId = project?.id ?? null;
  const runnable = (provider: ServerProvider) =>
    (!isProviderDriverKind(provider.driver) ||
      isManagedDriverAllowed(managedPolicy, provider.driver)) &&
    resolveReportedProviderEnabled(settings, projectId, provider) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable";
  const hiddenModels = (provider: ServerProvider) =>
    new Set(settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels ?? []);

  const configured = resolveProjectSettings(settings, projectId, project).settings
    .defaultModelSelection;
  let unlistedDefaultInstanceId: ModelSelection["instanceId"] | null = null;
  for (const selection of [configured, settings.defaultModelSelection]) {
    if (!selection) continue;
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    if (!provider || !runnable(provider)) continue;
    const model = findModel(provider, selection.model);
    if (model?.isLegacy || (!model && provider.driver === "antigravity")) continue;
    const outdated = modelNeedsProviderUpdate(provider, selection.model);
    if (
      !model?.isCustom &&
      (outdated || hiddenModels(provider).has(model?.slug ?? selection.model))
    ) {
      unlistedDefaultInstanceId ??= provider.instanceId;
      // An update brings this model back, so a default of another provider must not replace it.
      if (outdated && settings.defaultModelSelection?.instanceId !== provider.instanceId) break;
      continue;
    }
    return normalizeSelectionOptions(selection, provider.driver, model?.capabilities);
  }

  const listed = providers.filter(runnable).flatMap((provider) => {
    const preferences = settings.providerModelPreferences?.[provider.instanceId];
    const hidden = hiddenModels(provider);
    const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
    return provider.models
      .filter((model) => !model.isLegacy && (model.isCustom || !hidden.has(model.slug)))
      .sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity))
      .map((model) => ({ instanceId: provider.instanceId, model }));
  });
  const sameProvider = listed.filter(({ instanceId }) => instanceId === unlistedDefaultInstanceId);
  const candidates = sameProvider.length > 0 ? sameProvider : listed;
  const fallback = candidates.find(({ model }) => model.isDefault) ?? candidates[0];
  return fallback ? { instanceId: fallback.instanceId, model: fallback.model.slug } : null;
}
