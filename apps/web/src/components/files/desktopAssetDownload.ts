import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

// Asset URLs are reminted per request, so repeat saves are joined by the resource instead.
export function desktopAssetDownloadDedupeKey(
  environmentId: EnvironmentId,
  resource: AssetResource,
): string {
  return `${environmentId}:${JSON.stringify(resource)}`;
}
