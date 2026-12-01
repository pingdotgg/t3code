import type { ServerProviderSubProvider } from "@t3tools/contracts";

// Serving variants of one model, such as Chutes' "-TEE" or a "-fast" tier.
const JCODE_VARIANT_SUFFIX = /(?:[-_ ](?:tee|fast|ultrafast|slow|flex))+$/i;

/** One key for a model however providers spell it: "zai-org/GLM-5.2-TEE", "glm5.2" and "glm-5.2-fast" are all "glm5.2". */
export function jcodeModelFamily(name: string) {
  return name
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(JCODE_VARIANT_SUFFIX, "")
    .replace(/(?<=[a-z])-(?=\d)/g, "")
    .replace(/(?<=\d)-(?=\d(?!\d))/g, ".");
}

export function getJcodeModelRoute(model: { readonly slug: string; readonly name: string }) {
  if (!model.slug.startsWith("jcode-route:")) return null;
  // JCode's opaque route IDs carry their model, provider and API method in the display name.
  const match = /^(.+?) \((.+), ([^,()]+)\)$/.exec(model.name);
  return match
    ? {
        name: match[1]!,
        provider: match[2]!,
        apiMethod: match[3]!,
        family: jcodeModelFamily(match[1]!),
      }
    : null;
}

/** A provider choice's detail, naming its exact model when it is a variant of the chosen one. */
export function jcodeRouteDetail(
  route: { readonly name: string; readonly apiMethod: string },
  chosenName: string,
) {
  return route.name === chosenName ? route.apiMethod : `${route.name} · ${route.apiMethod}`;
}

export function groupJcodeModelRoutes<Model>(
  models: ReadonlyArray<Model>,
  modelOf: (model: Model) => {
    readonly slug: string;
    readonly name: string;
    readonly instanceId: string;
  },
): ReadonlyArray<ReadonlyArray<Model>> {
  const groups: Model[][] = [];
  const routes = new Map<string, Model[]>();
  for (const model of models) {
    const info = modelOf(model);
    const route = getJcodeModelRoute(info);
    const key = route ? JSON.stringify([info.instanceId, route.family]) : null;
    const group = key === null ? undefined : routes.get(key);
    if (group) {
      group.push(model);
    } else {
      const next = [model];
      groups.push(next);
      if (key !== null) routes.set(key, next);
    }
  }
  // The first route names the group, so put the plainest, most common spelling there.
  const nameOf = (model: Model) => getJcodeModelRoute(modelOf(model))?.name ?? "";
  const isPlain = (name: string) => !name.includes("/") && !JCODE_VARIANT_SUFFIX.test(name);
  for (const group of routes.values()) {
    const counts = new Map<string, number>();
    for (const model of group) counts.set(nameOf(model), (counts.get(nameOf(model)) ?? 0) + 1);
    group.sort((a, b) => {
      const [nameA, nameB] = [nameOf(a), nameOf(b)];
      return (
        Number(isPlain(nameB)) - Number(isPlain(nameA)) || counts.get(nameB)! - counts.get(nameA)!
      );
    });
  }
  return groups;
}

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
