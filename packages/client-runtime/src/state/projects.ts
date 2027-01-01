import {
  isExplicitRelativePath,
  isUncPath,
  isWindowsAbsolutePath,
  isWindowsDrivePath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
  trimTrailingPathSeparators,
} from "@t3tools/shared/path";

export { normalizeProjectPathForComparison };

export const isWindowsPlatform = (platform: string): boolean => {
  return /^win(dows)?/i.test(platform);
};

export const collapsePosixRoot = (value: string, platform: string): string =>
  isWindowsPlatform(platform) ? value : value.replace(/^\/{2,}/, "/");

function getAbsolutePathKind(value: string): "unix" | "windows" | null {
  if (isWindowsDrivePath(value) || isUncPath(value)) {
    return "windows";
  }
  if (value.startsWith("/")) {
    return "unix";
  }
  return null;
}

export function preferredPathSeparator(value: string): "/" | "\\" {
  const absolutePathKind = getAbsolutePathKind(value);
  if (absolutePathKind === "windows") return "\\";
  if (absolutePathKind === "unix") return "/";
  return value.includes("\\") ? "\\" : "/";
}

export function hasTrailingPathSeparator(value: string): boolean {
  return (getAbsolutePathKind(value) === "unix" ? /\/$/ : /[\\/]$/).test(value);
}

export { isExplicitRelativePath as isExplicitRelativeProjectPath };

function splitPathSegments(value: string, separator: "/" | "\\"): string[] {
  return value.split(separator === "/" ? /\/+/ : /[\\/]+/).filter(Boolean);
}

function getLastPathSeparatorIndex(value: string): number {
  if (getAbsolutePathKind(value) === "unix") {
    return value.lastIndexOf("/");
  }
  return Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
}

function splitAbsolutePath(value: string): {
  root: string;
  separator: "/" | "\\";
  segments: string[];
} | null {
  if (isWindowsDrivePath(value)) {
    const root = `${value.slice(0, 2)}\\`;
    const segments = splitPathSegments(value.slice(root.length), "\\");
    return { root, separator: "\\", segments };
  }
  if (isUncPath(value) || /^\/\/(?!\/)/.test(value)) {
    const separator = isUncPath(value) ? "\\" : "/";
    const [server, share, ...segments] = splitPathSegments(value, separator);
    if (!server || !share) return null;
    return {
      root: `${separator}${separator}${server}${separator}${share}${separator}`,
      separator,
      segments,
    };
  }
  if (value.startsWith("/")) {
    return {
      root: "/",
      separator: "/",
      segments: splitPathSegments(value.slice(1), "/"),
    };
  }
  return null;
}

export function isFilesystemBrowseQuery(value: string, platform = ""): boolean {
  const allowWindowsPaths = isWindowsPlatform(platform);
  return (
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    value.startsWith("/") ||
    value.startsWith("~/") ||
    (allowWindowsPaths && isWindowsAbsolutePath(value))
  );
}

export function isUnsupportedWindowsProjectPath(value: string, platform: string): boolean {
  return isWindowsAbsolutePath(value) && !isWindowsPlatform(platform);
}

/**
 * Adapts the current filesystem browse query when switching target environments so cross-OS
 * paths, untouched source defaults, and relative paths without a target cwd fall back cleanly.
 */
export function adaptBrowseQueryForEnvironment(input: {
  readonly query: string;
  readonly sourcePlatform: string;
  readonly targetPlatform: string;
  readonly sourceInitialQuery?: string | undefined;
  readonly targetInitialQuery: string;
  readonly targetCwd: string | null;
}): string {
  const sourceIsWindows = isWindowsPlatform(input.sourcePlatform);
  const targetIsWindows = isWindowsPlatform(input.targetPlatform);
  const trimmedInitial = input.targetInitialQuery.trim();
  const fallback =
    trimmedInitial.length > 0 &&
    isFilesystemBrowseQuery(trimmedInitial, input.targetPlatform) &&
    !isUnsupportedWindowsProjectPath(trimmedInitial, input.targetPlatform) &&
    !(isExplicitRelativePath(trimmedInitial) && input.targetCwd === null)
      ? input.targetInitialQuery
      : "~/";
  const trimmed = input.query.trim();
  if (trimmed.length === 0) {
    return fallback;
  }
  if (
    input.sourceInitialQuery !== undefined &&
    input.sourceInitialQuery.length > 0 &&
    input.query === input.sourceInitialQuery
  ) {
    return fallback;
  }

  let result: string;
  if (isExplicitRelativePath(trimmed)) {
    if (input.targetCwd === null) {
      result = fallback;
    } else if (sourceIsWindows && !targetIsWindows && trimmed.includes("\\")) {
      result = input.query.replaceAll("\\", "/");
    } else {
      result = input.query;
    }
  } else if (trimmed.startsWith("~/")) {
    result =
      sourceIsWindows && !targetIsWindows && trimmed.includes("\\")
        ? input.query.replaceAll("\\", "/")
        : input.query;
  } else if (/^\/\/(?!\/)/.test(trimmed)) {
    result = sourceIsWindows && !targetIsWindows ? fallback : input.query;
  } else if (isWindowsAbsolutePath(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    result = targetIsWindows ? input.query : fallback;
  } else if (trimmed.startsWith("/")) {
    result = targetIsWindows ? fallback : input.query;
  } else {
    result = fallback;
  }

  return isFilesystemBrowseQuery(result.trim(), input.targetPlatform) ? result : fallback;
}

/** Unlike a project root, the folder a native picker opens in keeps whitespace at the end of its name. */
export function resolveFolderPickerInitialPath(input: {
  readonly browseDirectoryPath: string;
  readonly browseParentPath: string | undefined;
  readonly currentProjectCwd: string | null;
  readonly platform: string;
}): string {
  return trimTrailingPathSeparators(
    input.browseParentPath ??
      resolveProjectPath(input.browseDirectoryPath, input.currentProjectCwd, input.platform),
  );
}

export function resolveProjectPathForDispatch(
  value: string,
  cwd: string | null | undefined,
  platform: string,
): string {
  return normalizeProjectPathForDispatch(resolveProjectPath(value, cwd, platform));
}

function resolveProjectPath(
  value: string,
  cwd: string | null | undefined,
  platform: string,
): string {
  const trimmedValue = collapsePosixRoot(value.trim(), platform);
  const relativeTo = isExplicitRelativePath(trimmedValue) ? cwd : null;
  // The destination server expands `~/`, so it is a root of its own, and `..` cannot leave it here.
  const base =
    !relativeTo && trimmedValue.startsWith("~/")
      ? {
          root: "~/",
          separator: "/" as const,
          segments: splitPathSegments(trimmedValue.slice(2), "/"),
        }
      : splitAbsolutePath(normalizeProjectPathForDispatch(relativeTo || trimmedValue));
  if (!base) {
    return trimmedValue;
  }
  const segments = relativeTo
    ? [...base.segments, ...splitPathSegments(trimmedValue, base.separator)]
    : base.segments;
  if (!relativeTo && !segments.some((segment) => segment === "." || segment === "..")) {
    return trimmedValue;
  }

  const nextSegments: string[] = [];
  for (const segment of segments) {
    if (segment === ".") continue;
    if (segment === "..") {
      // `~/..` is the home folder's parent, which the server resolves; keep it.
      const last = nextSegments.at(-1);
      if (base.root === "~/" && (last === undefined || last === "..")) nextSegments.push(segment);
      else nextSegments.pop();
      continue;
    }
    nextSegments.push(segment);
  }

  return `${base.root}${nextSegments.join(base.separator)}`;
}

/**
 * Project roots are stored trimmed, and trimming a path can name its sibling, on Windows too:
 * Explorer drops a trailing space, but Node and other programs keep it, and all keep U+3000.
 * Trim typed text first: a space after the whole path is a typing slip, while in a picked path it
 * belongs to the folder's name.
 */
export function hasUnrepresentableProjectPathWhitespace(
  value: string,
  platform: string,
  cwd?: string | null,
): boolean {
  const isWindows = isWindowsPlatform(platform);
  // A separator or a dot segment can follow the whitespace in the final folder name.
  const endsInWhitespace = (path: string) => (isWindows ? /\s[\\/]*$/ : /\s\/*$/).test(path);
  // The server resolves `demo` like `./demo`; without a cwd any base shows the last name.
  const resolved =
    /^~?\//.test(value) || (isWindows && isWindowsAbsolutePath(value))
      ? resolveProjectPath(value, null, platform)
      : resolveProjectPath(`./${value}`, cwd || (isWindows ? "C:\\" : "/"), platform);
  return endsInWhitespace(value) || endsInWhitespace(resolved);
}

export function findProjectByPath<T extends { workspaceRoot?: string; cwd?: string }>(
  projects: ReadonlyArray<T>,
  candidatePath: string,
): T | undefined {
  const normalizedCandidate = normalizeProjectPathForComparison(candidatePath);
  if (normalizedCandidate.length === 0) {
    return undefined;
  }
  return projects.find((project) => {
    const cwd = project.workspaceRoot ?? project.cwd;
    return cwd ? normalizeProjectPathForComparison(cwd) === normalizedCandidate : false;
  });
}

export function isScratchProject(
  project: { readonly workspaceRoot: string; readonly isScratch?: true },
  scratchWorkspaceRoot: string | null | undefined,
): boolean {
  return (
    project.isScratch === true ||
    (scratchWorkspaceRoot != null &&
      findProjectByPath([project], scratchWorkspaceRoot) !== undefined)
  );
}

export function inferProjectTitleFromPath(value: string): string {
  const normalized = normalizeProjectPathForDispatch(value);
  const absolutePath = splitAbsolutePath(normalized);
  if (absolutePath) {
    // A `//server/share` or `\\server\share` root has no segments of its own but is still named after its share.
    const rootName =
      absolutePath.separator === "/" || isUncPath(normalized)
        ? splitPathSegments(absolutePath.root, absolutePath.separator).findLast(Boolean)
        : undefined;
    return absolutePath.segments.findLast(Boolean) ?? rootName ?? normalized;
  }
  const segments = normalized.split(/[/\\]/);
  return segments.findLast(Boolean) ?? normalized;
}

export function appendBrowsePathSegment(currentPath: string, segment: string): string {
  const separator = preferredPathSeparator(currentPath);
  return `${getBrowseDirectoryPath(currentPath)}${segment}${separator}`;
}

export function getBrowseLeafPathSegment(currentPath: string): string {
  const lastSeparatorIndex = getLastPathSeparatorIndex(currentPath);
  return currentPath.slice(lastSeparatorIndex + 1);
}

export function getBrowseDirectoryPath(currentPath: string): string {
  if (hasTrailingPathSeparator(currentPath)) {
    return currentPath;
  }
  const lastSeparatorIndex = getLastPathSeparatorIndex(currentPath);
  return lastSeparatorIndex < 0 ? currentPath : currentPath.slice(0, lastSeparatorIndex + 1);
}

export function ensureBrowseDirectoryPath(currentPath: string): string {
  const trimmed = currentPath.trim();
  if (trimmed.length === 0 || hasTrailingPathSeparator(trimmed)) {
    return trimmed;
  }
  return `${trimmed}${preferredPathSeparator(trimmed)}`;
}

export function getBrowseParentPath(currentPath: string): string | null {
  const trimmed = normalizeProjectPathForDispatch(currentPath);
  const absolutePath = splitAbsolutePath(trimmed);
  if (absolutePath) {
    if (absolutePath.segments.length === 0) return null;
    if (absolutePath.segments.length === 1) return absolutePath.root;
    const parentSegments = absolutePath.segments.slice(0, -1).join(absolutePath.separator);
    return `${absolutePath.root}${parentSegments}${absolutePath.separator}`;
  }

  const separator = preferredPathSeparator(currentPath);
  const lastSeparatorIndex = getLastPathSeparatorIndex(trimmed);
  if (lastSeparatorIndex < 0) return null;
  if (lastSeparatorIndex === 2 && /^[a-zA-Z]:/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}${separator}`;
  }
  return trimmed.slice(0, lastSeparatorIndex + 1);
}

export function canNavigateUp(currentPath: string): boolean {
  return hasTrailingPathSeparator(currentPath) && getBrowseParentPath(currentPath) !== null;
}

export * from "./projectCommands.ts";
export * from "./projectEntities.ts";
export * from "./projectRemoval.ts";
export * from "./projectTrackedFolders.ts";
