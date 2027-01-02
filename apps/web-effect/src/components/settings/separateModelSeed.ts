import { chooseSeparateModel } from "@t3tools/client-runtime/provider-instance-settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";

import type { DataModelOption } from "../../services/SettingsDataApi.ts";

/** This environment, as `separateModelSeed`'s `lacking` names it. */
export const SHOWN_ENVIRONMENT = "";

/**
 * apps/web's separateModelSeed: the model a "use a separate model" switch starts from, `preferred`
 * then its provider's first listed model, then each other provider's, the first no environment in scope lacks. `lacking`
 * names the environments a selection is missing from, `SHOWN_ENVIRONMENT` for this one.
 */
export function separateModelSeed(input: {
  readonly preferred: ModelSelection;
  readonly models: ReadonlyArray<Pick<DataModelOption, "provider" | "model">>;
  readonly lacking?: (selection: ModelSelection) => ReadonlyArray<string>;
}): ModelSelection {
  const { preferred, models } = input;
  const listed = (selection: ModelSelection) =>
    models.some(
      (option) => option.provider === selection.instanceId && option.model === selection.model,
    );
  const firstOf = (instanceId: string) => models.find((option) => option.provider === instanceId);
  // apps/web resolves the preferred model to one its provider lists before trying the others.
  const providers = [
    preferred.instanceId,
    ...models.map((option) => option.provider).filter((id) => id !== preferred.instanceId),
  ];
  return chooseSeparateModel({
    candidates: [
      preferred,
      ...[...new Set(providers)].flatMap((instanceId): ModelSelection[] => {
        const option = firstOf(instanceId);
        return option === undefined ? [] : [{ instanceId: option.provider, model: option.model }];
      }),
    ],
    shownTarget: SHOWN_ENVIRONMENT,
    targetsLacking: (selection) => [
      ...(listed(selection) ? [] : [SHOWN_ENVIRONMENT]),
      ...(input.lacking?.(selection) ?? []),
    ],
  });
}
