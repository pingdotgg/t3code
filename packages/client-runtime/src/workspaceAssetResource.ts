import type { AssetResource } from "@t3tools/contracts/assets";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import { mediaFileReference } from "./mediaReference.ts";
import { projectPanelPath } from "./projectEntryPath.ts";

/**
 * The server only signs `workspace-file` assets below the workspace root, so a
 * file opened from outside it, such as an absolute link in the thread, goes
 * through the host `media-file` resource the direct media viewer uses.
 */
export function workspaceAssetResource(input: {
  readonly kind: "workspace-file" | "media-file";
  readonly threadId: ThreadId | null;
  readonly workspaceRoot: string;
  readonly absolutePath: string;
}): AssetResource {
  const relativePath = mediaFileReference(input.absolutePath, input.workspaceRoot).relativePath;
  if (input.threadId === null) {
    return {
      _tag: "draft-workspace-file",
      cwd: input.workspaceRoot,
      path: relativePath === undefined ? input.absolutePath : projectPanelPath(relativePath),
    };
  }
  return {
    _tag: relativePath === undefined ? "media-file" : input.kind,
    threadId: input.threadId,
    path: input.absolutePath,
  };
}
