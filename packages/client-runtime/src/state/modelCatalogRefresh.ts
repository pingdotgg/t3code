import type { EnvironmentId } from "@t3tools/contracts";

export const MODEL_CATALOG_REFRESH_COOLDOWN_MS = 60_000;

const modelCatalogRefreshAfter = new Map<EnvironmentId, number>();
const modelCatalogRefreshes = new Map<EnvironmentId, Promise<unknown>>();

export async function refreshModelCatalogWithCooldown<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
): Promise<A | undefined> {
  if (modelCatalogRefreshes.has(environmentId)) return undefined;
  const refreshAfter = modelCatalogRefreshAfter.get(environmentId) ?? 0;
  // oxlint-disable-next-line effecttsgo/global-date -- plain async function that throttles automatic catalog refreshes against a wall-clock cooldown
  if (Date.now() < refreshAfter) return undefined;
  const pending = Promise.resolve().then(refresh);
  modelCatalogRefreshes.set(environmentId, pending);
  try {
    return await pending;
  } finally {
    if (modelCatalogRefreshes.get(environmentId) === pending) {
      modelCatalogRefreshes.delete(environmentId);
    }
    // oxlint-disable-next-line effecttsgo/global-date -- plain async function that stamps the next allowed automatic catalog refresh
    modelCatalogRefreshAfter.set(environmentId, Date.now() + MODEL_CATALOG_REFRESH_COOLDOWN_MS);
  }
}

export function __resetModelCatalogRefreshCooldownForTests(): void {
  modelCatalogRefreshAfter.clear();
  modelCatalogRefreshes.clear();
}
