import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";

/** Whether an environment with `providers` has the model, for one saved to several at once. */
export const offersModel = (
  providers: ReadonlyArray<ServerProvider> | undefined,
  { instanceId, model }: Pick<ModelSelection, "instanceId" | "model">,
): boolean =>
  providers?.some(
    (provider) =>
      provider.instanceId === instanceId &&
      provider.enabled &&
      provider.models.some(
        ({ slug, aliases }) => slug === model || aliases?.includes(model) === true,
      ),
  ) === true;
