import type { ServerProviderSubProvider } from "@t3tools/contracts";

// Words that mark a serving tier, mode, fine-tune or release label of a model rather than another
// model, such as "-TEE", "-fast", "-it", "-a3b", "-thinking", "-uncensored" or "-preview". Each
// provider choice still names its exact model.
const JCODE_VARIANT_TAG =
  /(?:^|-)(?:tee|fast|ultrafast|turbo|slow|flex|highspeed|ultraspeed|free|instruct|it|a\d+(?:\.\d+)?b|thinking|uncensored|abliterated|abliteration|heretic|latest|preview|exp|beta|expires-on)(?=-|$)/gi;
// A snapshot or release tag of the model: "-20251001", "-2025-08-07", "-0731". Sizes carry a unit ("-30b").
const JCODE_SNAPSHOT_DATE = /-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{4})(?=-|$)/g;

/** One key for a model however providers spell it: "zai-org/GLM-5.2-TEE", "glm5.2" and "glm-5.2-fast" are all "glm5.2". */
export function jcodeModelFamily(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/^.*\//, "")
      .replace(/\[[^\]]*\]$/, "")
      .replace(/[:_ ]/g, "-")
      // Brand and vendor prefixes some providers keep and others drop, as in "opus-4.6".
      .replace(/^(?:anthropic|claude|google|nvidia|openai)-/, "")
      .replace(JCODE_SNAPSHOT_DATE, "")
      .replace(JCODE_VARIANT_TAG, "")
      .replace(/^-/, "")
      .replace(/(?<=[a-z])-(?=\d)/g, "")
      .replace(/(?<=\d)-(?=\d(?!\d))/g, ".")
  );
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
  const isPlain = (name: string) =>
    !/[/:[]/.test(name) &&
    name.search(JCODE_VARIANT_TAG) === -1 &&
    name.search(JCODE_SNAPSHOT_DATE) === -1;
  for (const group of routes.values()) {
    const counts = new Map<string, number>();
    for (const model of group) counts.set(nameOf(model), (counts.get(nameOf(model)) ?? 0) + 1);
    group.sort((a, b) => {
      const [nameA, nameB] = [nameOf(a), nameOf(b)];
      return (
        Number(isPlain(nameB)) - Number(isPlain(nameA)) ||
        counts.get(nameB)! - counts.get(nameA)! ||
        nameA.length - nameB.length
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
