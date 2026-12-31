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

/** Gives a selection this environment does not list the name another environment has for it. */
export function nameUnlistedModel(
  shown: ModelEsque | undefined,
  model: string,
  name: string | undefined,
): ModelEsque | undefined {
  if (name === undefined || !model) return shown;
  if (shown === undefined) return { slug: model, name };
  return shown.slug === model ? { ...shown, name } : shown;
}
