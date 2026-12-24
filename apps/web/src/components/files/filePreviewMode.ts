import type { AssetResource } from "@t3tools/contracts/assets";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectReadFileError } from "@t3tools/contracts/project";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import { isHostPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export function resolveFilePreviewPath(path: string | null, cwd: string): string | null {
  if (path === null) return null;
  return path === "." || workspaceRelativeFilePath(path, cwd) === "." ? null : path;
}

export const RENDER_MARKDOWN_STORAGE_KEY = "t3code.renderMarkdown";
export const RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY = "t3code.renderMarkdownInDialog";

export const isMarkdownPreviewFile = (path: string): boolean =>
  /\.(?:md|mdx|markdown|mdown|mkd)$/i.test(path);

export function filePreviewReadErrorMessage(
  error: ProjectReadFileError,
  resolve: MessageResolver = mSource,
): string {
  switch (error.failure) {
    case "path_not_file":
      return resolve(msg("The path is a directory or special file, not a regular file."));
    case "binary_file":
      return resolve(msg("The file is binary and cannot be displayed as text."));
    case "workspace_path_outside_root":
      return resolve(msg("The requested path is outside the workspace."));
    case "resolved_path_outside_root":
      return resolve(msg("The path resolves to a location outside the workspace."));
    case "operation_failed":
      return error.operation === "realpath-workspace-root"
        ? resolve(msg("The workspace folder could not be accessed."))
        : resolve(
            msg("The file could not be accessed or read. It may be missing or inaccessible."),
          );
    default:
      return error.message;
  }
}

export function shouldShowFileExplorer(input: {
  readonly relativePath: string | null;
  readonly explorerOpen: boolean;
  readonly attachmentOpen: boolean;
}): boolean {
  if (input.attachmentOpen || (input.relativePath && isHostPath(input.relativePath))) {
    return false;
  }
  return input.explorerOpen || input.relativePath === null;
}

/**
 * The server only signs `workspace-file` assets below the workspace root, so a
 * file opened from outside it, such as an absolute link in the thread, goes
 * through the host `media-file` resource the direct media viewer uses.
 */
export function workspaceAssetResource(input: {
  readonly kind: "workspace-file" | "media-file";
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly workspaceRoot: string;
  readonly absolutePath: string;
}): AssetResource {
  const relativePath = mediaFileReference(input.absolutePath, input.workspaceRoot).relativePath;
  if (input.draft) {
    return {
      _tag: "draft-workspace-file",
      cwd: input.workspaceRoot,
      path: relativePath ?? input.absolutePath,
    };
  }
  const insideWorkspace = relativePath !== undefined;
  return {
    _tag: insideWorkspace ? input.kind : "media-file",
    threadId: input.threadRef.threadId,
    path: input.absolutePath,
  };
}
