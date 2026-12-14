import type { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";

import type { ModelEsque } from "./providerIconUtils";

export const MODEL_CATALOG_REFRESH_COOLDOWN_MS = 60_000;

const modelCatalogRefreshAfter = new Map<EnvironmentId, number>();
const modelCatalogRefreshes = new Map<EnvironmentId, Promise<unknown>>();

export async function refreshModelCatalogWithCooldown<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
): Promise<A | undefined> {
  if (modelCatalogRefreshes.has(environmentId)) return undefined;
  const refreshAfter = modelCatalogRefreshAfter.get(environmentId) ?? 0;
  if (Date.now() < refreshAfter) return undefined;
  const pending = Promise.resolve().then(refresh);
  modelCatalogRefreshes.set(environmentId, pending);
  try {
    return await pending;
  } finally {
    if (modelCatalogRefreshes.get(environmentId) === pending) {
      modelCatalogRefreshes.delete(environmentId);
    }
    modelCatalogRefreshAfter.set(environmentId, Date.now() + MODEL_CATALOG_REFRESH_COOLDOWN_MS);
  }
}

export function __resetModelCatalogRefreshCooldownForTests(): void {
  modelCatalogRefreshAfter.clear();
  modelCatalogRefreshes.clear();
}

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
