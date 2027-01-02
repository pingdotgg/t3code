import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  findProviderModel,
  isProviderRunnable,
  type ModelListSource,
} from "@t3tools/shared/listedModels";

/**
 * Whether a model picked in a draft can go along when the draft changes project: the project's
 * machine has the provider, able to start a thread there, and it still reports the model. A
 * machine whose config is not read yet offers nothing, so its project's default applies.
 */
export function projectOffersModel(
  source: ModelListSource | null | undefined,
  projectId: ProjectId | null,
  selection: ModelSelection,
): boolean {
  if (!source) return false;
  const provider = source.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  return (
    provider !== undefined &&
    isProviderRunnable(source, projectId, provider) &&
    findProviderModel(provider, selection.model) !== undefined
  );
}
