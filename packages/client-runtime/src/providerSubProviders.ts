import type { ServerProviderSubProvider } from "@t3tools/contracts/server";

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
 * The names that do not identify a model, because more than one sub-provider
 * offers a model with that name. `nameOf` tells provider instances apart when
 * `models` spans several. Pass the whole catalog, so the answer for a model
 * does not change while the user filters the list.
 */
export function namesSharedBySubProviders<
  Model extends { readonly subProvider?: string | undefined },
>(models: ReadonlyArray<Model>, nameOf: (model: Model) => string): ReadonlySet<string> {
  const shared = new Set<string>();
  if (!models.some((model) => model.subProvider)) return shared;
  const subProviderByName = new Map<string, string | undefined>();
  for (const model of models) {
    const name = nameOf(model);
    if (!subProviderByName.has(name)) subProviderByName.set(name, model.subProvider);
    else if (subProviderByName.get(name) !== model.subProvider) shared.add(name);
  }
  return shared;
}
