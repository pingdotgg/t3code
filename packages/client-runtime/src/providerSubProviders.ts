import type { ServerProviderSubProvider } from "@t3tools/contracts/server";
import * as Arr from "effect/Array";

export interface SubProviderGroup<Model> {
  readonly subProvider: ServerProviderSubProvider;
  readonly models: ReadonlyArray<Model>;
}

/**
 * Splits a provider's models into the ones outside any sub-provider, such as
 * "Default", and one group per sub-provider in the provider's order. A
 * signed-out sub-provider keeps its group, with no models.
 */
export function groupModelsBySubProvider<Model>(
  models: ReadonlyArray<Model>,
  subProviders: ReadonlyArray<ServerProviderSubProvider>,
  subProviderOf: (model: Model) => string | undefined,
): {
  readonly ungrouped: ReadonlyArray<Model>;
  readonly groups: ReadonlyArray<SubProviderGroup<Model>>;
} {
  const names = new Set(subProviders.map((subProvider) => subProvider.name));
  return {
    ungrouped: models.filter((model) => !names.has(subProviderOf(model) ?? "")),
    groups: subProviders.map((subProvider) => ({
      subProvider,
      models: models.filter((model) => subProviderOf(model) === subProvider.name),
    })),
  };
}

/**
 * The models a name alone does not identify, because another sub-provider of
 * the same instance offers one with that name. Pass the whole catalog, so the
 * answer for a model does not change while the user filters the list.
 */
export function modelsNeedingSubProvider<
  Model extends { readonly instanceId: string; readonly subProvider?: string | undefined },
>(models: ReadonlyArray<Model>, nameOf: (model: Model) => string): ReadonlySet<Model> {
  const byName = Arr.groupBy(models, (model) => `${model.instanceId}:${nameOf(model)}`);
  return new Set(
    Object.values(byName)
      .filter((sameName) => new Set(sameName.map((model) => model.subProvider)).size > 1)
      .flat(),
  );
}
