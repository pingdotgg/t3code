import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import { normalizeSelectionOptions } from "./model.ts";
import { resolveProjectSettings, type LegacyProjectSettingsFields } from "./projectSettings.ts";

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

/** The picker lists custom models even when their slug is marked hidden. */
function isHiddenSelection(
  settings: ServerSettings,
  provider: ServerProvider,
  selection: ModelSelection,
): boolean {
  const model = findModel(provider, selection.model);
  return (
    !model?.isCustom &&
    settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels.includes(
      model?.slug ?? selection.model,
    ) === true
  );
}

/**
 * The saved default for a thread started without a model, passing over one the user hid.
 * Expects settings already resolved for the project.
 */
export function visibleDefaultModel(
  source: ScheduledTaskModelSource,
  projectId: ProjectId,
): ModelSelection | null {
  const selection = source.settings.defaultModelSelection;
  const provider = source.providers.find(({ instanceId }) => instanceId === selection?.instanceId);
  if (!selection || !provider || !isHiddenSelection(source.settings, provider, selection)) {
    return selection;
  }
  return scheduledTaskDefaultModel(source, { id: projectId }) ?? selection;
}

/**
 * The model a new scheduled task starts on: the project's default, then the environment's, then
 * the first model the picker lists (its default first). Each must be one the task can run and
 * the picker lists; a hidden default falls back within its own provider first.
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

  const configured = resolveProjectSettings(settings, projectId, project).settings
    .defaultModelSelection;
  let hiddenDefaultInstanceId: ModelSelection["instanceId"] | null = null;
  for (const selection of [configured, settings.defaultModelSelection]) {
    if (!selection) continue;
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    if (!provider || !runnable(provider)) continue;
    const model = findModel(provider, selection.model);
    if (isHiddenSelection(settings, provider, selection)) {
      hiddenDefaultInstanceId ??= provider.instanceId;
      continue;
    }
    if (model?.isLegacy || (!model && provider.driver === "antigravity")) continue;
    return normalizeSelectionOptions(selection, provider.driver, model?.capabilities);
  }

  const listed = providers.filter(runnable).flatMap((provider) => {
    const preferences = settings.providerModelPreferences?.[provider.instanceId];
    const hidden = new Set(preferences?.hiddenModels ?? []);
    const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
    return provider.models
      .filter((model) => !model.isLegacy && (model.isCustom || !hidden.has(model.slug)))
      .sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity))
      .map((model) => ({ instanceId: provider.instanceId, model }));
  });
  const sameProvider = listed.filter(({ instanceId }) => instanceId === hiddenDefaultInstanceId);
  const candidates = sameProvider.length > 0 ? sameProvider : listed;
  const fallback = candidates.find(({ model }) => model.isDefault) ?? candidates[0];
  return fallback ? { instanceId: fallback.instanceId, model: fallback.model.slug } : null;
}
