import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { isHostPath } from "@t3tools/shared/path";
import { getMessages, msg } from "gt-react";

import { joinHostPath } from "./filePath";

// Entry points mint different resource kinds for one host file, so files are named by host path.
function assetSaveKey(environmentId: EnvironmentId, resource: AssetResource): string {
  switch (resource._tag) {
    case "workspace-file":
    case "media-file":
      return `${environmentId}:file:${resource.path}`;
    case "draft-workspace-file":
      return `${environmentId}:file:${isHostPath(resource.path) ? resource.path : joinHostPath(resource.cwd, resource.path)}`;
    case "attachment":
      return `${environmentId}:attachment:${resource.attachmentId}`;
    default:
      return `${environmentId}:${JSON.stringify(resource)}`;
  }
}

/**
 * Saves through the desktop app, which streams the file to disk without holding it in memory.
 * Resolves false in a browser, where the caller saves the bytes itself.
 */
export async function saveAssetOnDesktop(input: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly url: string;
  readonly fileName: string;
}): Promise<boolean> {
  const saveAsset = typeof window === "undefined" ? undefined : window.desktopBridge?.saveAsset;
  if (!saveAsset) return false;
  const result = await saveAsset({
    url: input.url,
    fileName: input.fileName,
    key: assetSaveKey(input.environmentId, input.resource),
  });
  if (result === "failed") {
    const m = await getMessages();
    throw new Error(m(msg("The file could not be fetched. Check the connection and try again.")));
  }
  return true;
}
