import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  findProviderModel,
  firstListedModel,
  isModelHidden,
  isProviderRunnable,
  modelNeedsProviderUpdate,
  type ModelListSource,
} from "@t3tools/shared/listedModels";
import { normalizeSelectionOptions } from "@t3tools/shared/model";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";

export type ScheduledTaskModelSource = ModelListSource;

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
  const { settings, providers } = source;
  const projectId = project?.id ?? null;

  const configured = resolveProjectSettings(settings, projectId, project).settings
    .defaultModelSelection;
  let unlistedDefaultInstanceId: ModelSelection["instanceId"] | null = null;
  for (const selection of [configured, settings.defaultModelSelection]) {
    if (!selection) continue;
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    if (!provider || !isProviderRunnable(source, projectId, provider)) continue;
    const model = findProviderModel(provider, selection.model);
    if (model?.isLegacy || (!model && provider.driver === "antigravity")) continue;
    if (isModelHidden(settings, provider, selection.model)) {
      unlistedDefaultInstanceId ??= provider.instanceId;
      // An update brings this model back, so a default of another provider must not replace it.
      if (
        modelNeedsProviderUpdate(provider, selection.model) &&
        settings.defaultModelSelection?.instanceId !== provider.instanceId
      ) {
        break;
      }
      continue;
    }
    return normalizeSelectionOptions(selection, provider.driver, model?.capabilities);
  }
  return firstListedModel(source, projectId, unlistedDefaultInstanceId);
}
