import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

export function desktopAssetDownloadDedupeKey(
  environmentId: EnvironmentId,
  resource: AssetResource | { readonly attachmentId: string },
): string {
  if (!("_tag" in resource)) {
    return `${environmentId}:attachment:${resource.attachmentId}`;
  }
  switch (resource._tag) {
    case "attachment":
      return `${environmentId}:attachment:${resource.attachmentId}`;
    case "draft-workspace-file":
      return `${environmentId}:draft-workspace-file:${resource.cwd}:${resource.path}`;
    case "media-file":
    case "workspace-file":
      return `${environmentId}:${resource._tag}:${resource.threadId}:${resource.path}`;
    default:
      return `${environmentId}:${JSON.stringify(resource)}`;
  }
}
