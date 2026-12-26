import type { FilesystemEntryMetadata } from "@t3tools/contracts";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { joinPath, resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceVideoPreviewPath,
} from "@t3tools/shared/filePreview";

function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || isWindowsAbsolutePath(value);
}

export function fileRoutePathSegments(path: string): string[] {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  return path.startsWith("/") ? ["", ...segments] : segments;
}

function isWindowsPathStyle(value: string): boolean {
  return isWindowsAbsolutePath(value) || /^[A-Za-z]:\\/.test(value);
}

export function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

export function resolveWorkspaceFilePath(cwd: string, relativePath: string): string {
  if (isAbsolutePath(relativePath)) {
    return relativePath;
  }

  const separator: "/" | "\\" = isWindowsPathStyle(cwd) ? "\\" : "/";
  return joinPath(cwd, relativePath, separator);
}

function normalizeRelativePath(value: string): string | null {
  const segments: string[] = [];
  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join("/") : null;
}

function resolveParentRelativePath(targetPath: string, workspaceRoot: string): string | null {
  const isWindows = isWindowsPathStyle(workspaceRoot);
  const normalizedRoot = workspaceRoot.replaceAll("\\", "/");
  let prefix = "";
  let rootRest = normalizedRoot;
  if (/^[A-Za-z]:\//.test(normalizedRoot)) {
    prefix = normalizedRoot.slice(0, 3);
    rootRest = normalizedRoot.slice(3);
  } else if (normalizedRoot.startsWith("//")) {
    const shareParts = normalizedRoot.slice(2).split("/");
    if (shareParts.length < 2) return null;
    prefix = `//${shareParts[0]}/${shareParts[1]}/`;
    rootRest = shareParts.slice(2).join("/");
  } else if (normalizedRoot.startsWith("/")) {
    prefix = "/";
    rootRest = normalizedRoot.slice(1);
  }
  const segments = rootRest.split("/").filter((segment) => segment.length > 0);
  for (const segment of targetPath.replaceAll("\\", "/").split("/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  const joined = `${prefix}${segments.join("/")}`;
  return joined.length > 0 ? (isWindows ? joined.replaceAll("/", "\\") : joined) : null;
}

export function resolveFileLinkPath(
  workspaceRoot: string | null | undefined,
  targetPath: string,
  homeDirectory?: string,
): string | null {
  if (targetPath.startsWith("~/") || targetPath.startsWith("~\\")) {
    if (!workspaceRoot) return null;
    const expanded = resolvePathLinkTarget(targetPath, workspaceRoot, homeDirectory);
    return isAbsolutePath(expanded) ? expanded : null;
  }
  if (isAbsolutePath(targetPath)) return targetPath;
  const relativePath = normalizeRelativePath(targetPath);
  if (relativePath !== null || !workspaceRoot || !targetPath.split(/[\\/]/).includes("..")) {
    return relativePath;
  }
  // Above `/` there is nothing to collapse, so reject links that escape the root.
  return resolveParentRelativePath(targetPath, workspaceRoot);
}

export function resolveMarkdownFileLinkPath(
  workspaceRoot: string,
  markdownDirectory: string,
  targetPath: string,
  homeDirectory?: string,
): string | null {
  if (targetPath.startsWith("~/") || targetPath.startsWith("~\\")) {
    return resolveFileLinkPath(workspaceRoot, targetPath, homeDirectory);
  }
  return resolveWorkspaceFilePath(markdownDirectory, targetPath);
}

export function resolveWorkspaceRelativeFilePath(
  workspaceRoot: string | null | undefined,
  targetPath: string,
): string | null {
  const resolved = resolveFileLinkPath(workspaceRoot, targetPath);
  if (resolved === null) return null;
  targetPath = resolved;
  if (!isAbsolutePath(targetPath)) return targetPath;
  if (!workspaceRoot) {
    return null;
  }

  const normalizedTarget = targetPath.replaceAll("\\", "/");
  const normalizedRoot = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const caseInsensitive = isWindowsAbsolutePath(targetPath) || isWindowsAbsolutePath(workspaceRoot);
  const comparableTarget = caseInsensitive ? normalizedTarget.toLowerCase() : normalizedTarget;
  const comparableRoot = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
  if (!comparableTarget.startsWith(`${comparableRoot}/`)) {
    return null;
  }

  const relativePath = normalizedTarget.slice(normalizedRoot.length + 1);
  if (relativePath.split("/").includes("..")) {
    return null;
  }
  return normalizeRelativePath(relativePath);
}

export function isVideoPreviewFile(path: string): boolean {
  return isWorkspaceVideoPreviewPath(path);
}

export function isAudioPreviewFile(path: string): boolean {
  return isWorkspaceAudioPreviewPath(path);
}

export function isSvgImagePreviewFile(path: string): boolean {
  return /\.svg$/i.test(path);
}

export function isMarkdownPreviewFile(path: string): boolean {
  return /\.(?:md|mdx|markdown|mdown|mkd)$/i.test(path);
}

export function needsWorkspaceFileContents(input: {
  readonly relativePath: string | null;
  readonly metadataKind: FilesystemEntryMetadata["kind"] | undefined;
  readonly activeMode: "preview" | "source";
}): boolean {
  const path = input.relativePath;
  return (
    input.metadataKind !== "directory" &&
    path !== null &&
    !isVideoPreviewFile(path) &&
    !isAudioPreviewFile(path) &&
    (input.activeMode === "source" ||
      isMarkdownPreviewFile(path) ||
      filePreviewDelimiter({ name: path }) !== null)
  );
}

export function fileHeaderSubtitle(projectName: string, relativePath: string): string {
  const parentDir = relativePath.slice(
    0,
    Math.max(relativePath.lastIndexOf("/"), relativePath.lastIndexOf("\\"), 0),
  );
  return isAbsolutePath(relativePath)
    ? parentDir
    : [projectName, parentDir].filter(Boolean).join(" · ");
}
