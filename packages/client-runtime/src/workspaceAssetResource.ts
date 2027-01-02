import type { AssetResource } from "@t3tools/contracts/assets";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceVideoPreviewPath,
} from "@t3tools/shared/filePreview";
import { isAbsolutePath, resolveWorkspaceFilePath } from "@t3tools/shared/path";

import { mediaFileReference } from "./mediaReference.ts";

interface WorkspaceAssetInput {
  /** Defaults to media access for audio, video and absolute paths. */
  readonly kind?: "workspace-file" | "media-file";
  readonly threadId: ThreadId | null;
  readonly workspaceRoot: string;
  readonly path: string;
}

/**
 * The server only signs `workspace-file` assets below the workspace root, so a file opened from
 * outside it goes through the host `media-file` resource. A draft has no thread the server could
 * resolve the workspace from, so `threadId: null` names the workspace instead.
 * While the workspace is unknown, only a thread's absolute path can be served.
 */
export function workspaceAssetResource(input: WorkspaceAssetInput): AssetResource;
export function workspaceAssetResource(
  input: Omit<WorkspaceAssetInput, "workspaceRoot"> & { readonly workspaceRoot: string | null },
): AssetResource | null;
export function workspaceAssetResource(
  input: Omit<WorkspaceAssetInput, "workspaceRoot"> & { readonly workspaceRoot: string | null },
): AssetResource | null {
  const { threadId, workspaceRoot, path } = input;
  if (workspaceRoot === null) {
    return threadId !== null && isAbsolutePath(path)
      ? { _tag: "media-file", threadId, path }
      : null;
  }
  if (threadId === null) return { _tag: "draft-workspace-file", cwd: workspaceRoot, path };
  const absolutePath = resolveWorkspaceFilePath(path, workspaceRoot);
  const kind =
    input.kind ??
    (isWorkspaceVideoPreviewPath(path) || isWorkspaceAudioPreviewPath(path) || isAbsolutePath(path)
      ? "media-file"
      : "workspace-file");
  const insideWorkspace =
    mediaFileReference(absolutePath, workspaceRoot).relativePath !== undefined;
  return { _tag: insideWorkspace ? kind : "media-file", threadId, path: absolutePath };
}
