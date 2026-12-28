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
 * Finds the names that several sub-providers in a catalog share. Reads each catalog array once,
 * so pass the whole stable array, and only ask for a model that has a sub-provider.
 */
export function createSharedNameLookup<Model extends { readonly subProvider?: string | undefined }>(
  nameOf: (model: Model) => string,
) {
  const sharedByCatalog = new WeakMap<ReadonlyArray<Model>, ReadonlySet<string>>();
  return (models: ReadonlyArray<Model>): ReadonlySet<string> => {
    const known = sharedByCatalog.get(models);
    if (known) return known;
    const shared = new Set<string>();
    const subProviderByName = new Map<string, string | undefined>();
    for (const model of models) {
      const name = nameOf(model);
      if (!subProviderByName.has(name)) subProviderByName.set(name, model.subProvider);
      else if (subProviderByName.get(name) !== model.subProvider) shared.add(name);
    }
    sharedByCatalog.set(models, shared);
    return shared;
  };
}
