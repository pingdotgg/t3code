import {
  fileBasename,
  stripSlashPrefixedWindowsDrive,
  isHostPath,
  isWindowsAbsolutePath,
} from "@t3tools/shared/path";
import { formatFilePathPosition, splitFilePathPosition } from "@t3tools/shared/fileLinks";

function normalizePathSeparators(path: string): string {
  return path.replaceAll("\\", "/");
}

function trimTrailingPathSeparators(path: string): string {
  return path.replace(/[\\/]+$/, "");
}

function stripRelativePrefixes(path: string): string {
  return path.replace(/^\.\/+/, "").replace(/^\/+/, "");
}

export function formatWorkspaceRelativeDetail(
  detail: string | undefined,
  workspaceRoot: string | undefined,
): string | undefined {
  if (!detail || !workspaceRoot) return detail;
  const root = trimTrailingPathSeparators(workspaceRoot);
  const label = fileBasename(normalizePathSeparators(root));
  for (const prefix of new Set([root, normalizePathSeparators(root)])) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    detail = detail.replace(
      new RegExp(`(^|[\\s"'\\x60(])${escaped}([/\\\\])`, "g"),
      (_match, boundary: string, separator: string) => `${boundary}${label}${separator}`,
    );
  }
  return detail;
}

export function formatWorkspaceRelativePath(
  pathWithPosition: string,
  workspaceRoot: string | undefined,
): string {
  const position = splitFilePathPosition(pathWithPosition);
  // A POSIX file name may contain `\`, so only Windows roots fold it into a separator.
  const windows =
    !workspaceRoot ||
    isWindowsAbsolutePath(stripSlashPrefixedWindowsDrive(workspaceRoot)) ||
    workspaceRoot.startsWith("//");
  const normalize = (path: string) =>
    windows ? stripSlashPrefixedWindowsDrive(normalizePathSeparators(path)) : path;
  const normalizedPath = normalize(position.path);

  let displayPath = normalizedPath;
  if (workspaceRoot) {
    const normalizedWorkspaceRoot = normalize(workspaceRoot).replace(/\/+$/, "");
    const workspaceLabel = normalizedWorkspaceRoot.split("/").pop() ?? "";
    const pathForCompare = windows ? normalizedPath.toLowerCase() : normalizedPath;
    const workspaceForCompare = windows
      ? normalizedWorkspaceRoot.toLowerCase()
      : normalizedWorkspaceRoot;
    const workspaceWithSeparator = `${workspaceForCompare}/`;
    const workspaceLabelWithSeparator = `${windows ? workspaceLabel.toLowerCase() : workspaceLabel}/`;

    if (pathForCompare === workspaceForCompare) {
      displayPath = workspaceLabel;
    } else if (pathForCompare.startsWith(workspaceWithSeparator)) {
      const relativeSuffix = normalizedPath.slice(normalizedWorkspaceRoot.length + 1);
      displayPath = `${workspaceLabel}/${relativeSuffix}`;
    } else if (!isHostPath(normalizedPath)) {
      const relativePath = stripRelativePrefixes(normalizedPath);
      displayPath = pathForCompare.startsWith(workspaceLabelWithSeparator)
        ? normalizedPath
        : `${workspaceLabel}/${relativePath}`;
    }
  }

  return formatFilePathPosition({ ...position, path: displayPath });
}
