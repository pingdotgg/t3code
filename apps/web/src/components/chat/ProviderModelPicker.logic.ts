import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

import type { ModelEsque } from "./providerIconUtils";

/** Keeps a hidden model visible while its provider is locked or turned off. */
export function retainedModelWhileProviderLocked(
  entry: {
    readonly driverKind: ProviderDriverKind;
    readonly enabled: boolean;
    readonly isAvailable: boolean;
    readonly models: ReadonlyArray<Pick<ModelEsque, "slug" | "name" | "shortName" | "subProvider">>;
  } | null,
  model: string,
): ModelEsque | undefined {
  if (!entry || (entry.enabled && entry.isAvailable) || !model) return undefined;
  if (entry.driverKind === "opencode" || entry.driverKind === "antigravity") return undefined;
  return entry.models.find((candidate) => candidate.slug === model) ?? { slug: model, name: model };
}

/**
 * What the trigger shows for `model`: what this environment resolved for it, else the name another
 * environment has for it, and only then `substitute`, a model this environment can run instead.
 */
export function nameUnlistedModel(
  resolved: ModelEsque | undefined,
  model: string,
  name: string | undefined,
  substitute?: ModelEsque,
): ModelEsque | undefined {
  if (name === undefined || !model) return resolved ?? substitute;
  if (resolved === undefined) return { slug: model, name };
  return resolved.slug === model ? { ...resolved, name } : resolved;
}
