import { isWindowsAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";

// The file host can use a different path style from the client.
export function formatFilePathForClipboard(path: string, hostPath = path): string {
  return isWindowsAbsolutePath(hostPath) ? path.replaceAll("/", "\\") : path;
}

/** Relative to the thread's folder, else to its project's: a worktree thread can name both. */
export function relativeFilePathForCopy(
  path: string,
  workspaceRoot: string | null | undefined,
  projectRoot: string | null | undefined,
): string | null {
  return (
    workspaceRelativeFilePath(path, workspaceRoot) ?? workspaceRelativeFilePath(path, projectRoot)
  );
}

export type MediaActionId =
  | "copy-full-path"
  | "copy-relative-path"
  | "copy-url"
  | "open-file"
  | "save"
  | "save-to-library"
  | "copy-image"
  | "copy-file";
