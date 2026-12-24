import type { ProjectReadFileError } from "@t3tools/contracts/project";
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
