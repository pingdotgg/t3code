import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { isHostPath } from "@t3tools/shared/path";

import { joinHostPath } from "./filePath";

// Asset URLs are reminted per request, so repeat saves are joined by what they name instead.
// Entry points mint different resource kinds for one host file, so files key by host path.
export function desktopAssetDownloadDedupeKey(
  environmentId: EnvironmentId,
  resource: AssetResource,
): string {
  switch (resource._tag) {
    case "workspace-file":
    case "media-file":
      return `${environmentId}:file:${resource.path}`;
    case "draft-workspace-file":
      return `${environmentId}:file:${isHostPath(resource.path) ? resource.path : joinHostPath(resource.cwd, resource.path)}`;
    default:
      return `${environmentId}:${JSON.stringify(resource)}`;
  }
}
