import {
  fileBasename,
  isAbsolutePath,
  isWindowsAbsolutePath,
  stripSlashPrefixedWindowsDrive,
} from "./path.ts";

const POSITION_SUFFIX_CAPTURE_PATTERN = /:(\d+)(?::(\d+)|-(\d+))?$/;

// GitHub's selection anchors may carry columns on both ends: `#L12C5-L14C2`.
const POSITION_HASH_PATTERN = /^#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i;

/**
 * Keeps paths percent-encoded to avoid double decoding. `localhost` and `localHostname` (the
 * machine the path lives on) are local authorities; any other becomes a UNC share.
 */
export function parseFileUrlHref(
  href: string,
  localHostname?: string,
): { readonly path: string; readonly hash: string } | null {
  // Chromium on Windows parses any one-letter scheme as a drive letter
  // (`new URL("d:x")` is `file:///D:/x`), so the protocol check alone would turn
  // such links into file links only on Windows.
  if (!href.trim().toLowerCase().startsWith("file:")) return null;
  try {
    const parsed = new URL(href);
    if (parsed.protocol.toLowerCase() !== "file:") return null;

    const host = parsed.hostname.toLowerCase();
    let localHost = "";
    if (host && localHostname) {
      try {
        localHost = new URL(`file://${encodeURIComponent(localHostname)}/`).hostname;
      } catch {
        // System hostnames need not be valid URL authorities; they cannot match a file URI.
      }
    }
    const uncHostname = host === "localhost" || host === localHost ? "" : parsed.hostname;
    const path = uncHostname
      ? `\\\\${uncHostname}${parsed.pathname.replaceAll("/", "\\")}`
      : parsed.pathname;
    if (path.length === 0) return null;
    return { path: stripSlashPrefixedWindowsDrive(path), hash: parsed.hash };
  } catch {
    return null;
  }
}

export interface FilePathPosition {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  /** The last line of a range such as `:42-64`. Editors open at `line`. */
  readonly endLine?: number;
}

export function splitFilePathPosition(path: string, hash = ""): FilePathPosition {
  const suffixMatch = path.match(POSITION_SUFFIX_CAPTURE_PATTERN);
  const match = suffixMatch ?? hash.match(POSITION_HASH_PATTERN);
  if (!match?.[1]) return { path };

  const line = Number.parseInt(match[1], 10);
  const column = match[2] === undefined ? undefined : Number.parseInt(match[2], 10);
  const endLine = match[3] === undefined ? undefined : Number.parseInt(match[3], 10);
  return {
    path: suffixMatch ? path.slice(0, -suffixMatch[0].length) : path,
    ...(line > 0 ? { line } : {}),
    ...(column !== undefined && column > 0 ? { column } : {}),
    ...(line > 0 && endLine !== undefined && endLine > line ? { endLine } : {}),
  };
}

export function formatFilePathPosition(position: FilePathPosition): string {
  if (!position.line) return position.path;
  return `${position.path}:${position.line}${position.column ? `:${position.column}` : ""}`;
}

export function joinPath(base: string, next: string, separator: "/" | "\\"): string {
  if (separator === "\\") {
    const cleanBase = base.replace(/[\\/]+$/, "");
    return `${cleanBase}\\${next.replaceAll("/", "\\")}`;
  }
  const cleanBase = base.replace(/\/+$/, "");
  return `${cleanBase}/${next.replace(/^\/+/, "")}`;
}

function inferHomeFromCwd(cwd: string): string | undefined {
  const posixUser = cwd.match(/^\/Users\/([^/]+)/);
  if (posixUser?.[1]) {
    return `/Users/${posixUser[1]}`;
  }

  const posixHome = cwd.match(/^\/home\/([^/]+)/);
  if (posixHome?.[1]) {
    return `/home/${posixHome[1]}`;
  }

  if (cwd === "/root" || cwd.startsWith("/root/")) {
    return "/root";
  }

  const windowsUser = cwd.match(/^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/i);
  if (windowsUser?.[1]) {
    return windowsUser[1];
  }

  return undefined;
}

/**
 * `~/rest` under the host's `homeDirectory`, or else under the home folder `cwd` sits in, which
 * only a home one level below `/home` or `/Users` names. Undefined when neither gives a home.
 */
export function expandHomePath(
  path: string,
  cwd: string,
  homeDirectory?: string,
): string | undefined {
  const home = homeDirectory || inferHomeFromCwd(cwd);
  if (!home) return undefined;
  return joinPath(home, path.slice(2), isWindowsAbsolutePath(home) ? "\\" : "/");
}

export function resolvePathLinkTarget(
  rawPath: string,
  cwd: string,
  homeDirectory?: string,
): string {
  const position = splitFilePathPosition(rawPath);
  const { path } = position;

  let resolvedPath = path;
  if (path.startsWith("~/") || (isWindowsAbsolutePath(cwd) && path.startsWith("~\\"))) {
    resolvedPath = expandHomePath(path, cwd, homeDirectory) ?? path;
  } else if (!isAbsolutePath(path)) {
    const separator: "/" | "\\" = isWindowsAbsolutePath(cwd) ? "\\" : "/";
    resolvedPath = joinPath(cwd, path.replace(/^(?:\.\/)+/, ""), separator);
  }

  return formatFilePathPosition({ ...position, path: resolvedPath });
}

function pathParentSegments(path: string): string[] {
  const normalized = path.replaceAll("\\", "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  return segments.slice(0, -1);
}

export function buildFileLinkParentSuffixByPath(
  filePaths: ReadonlyArray<string>,
): Map<string, string> {
  const groups = new Map<string, Set<string>>();
  for (const filePath of filePaths) {
    const normalizedPath = filePath.replaceAll("\\", "/");
    const pathSegments = normalizedPath.split("/").filter((segment) => segment.length > 0);
    const basename = pathSegments[pathSegments.length - 1];
    if (!basename) continue;
    const group = groups.get(basename) ?? new Set<string>();
    group.add(normalizedPath);
    groups.set(basename, group);
  }

  const suffixByPath = new Map<string, string>();
  for (const group of groups.values()) {
    const uniquePaths = [...group];
    if (uniquePaths.length < 2) continue;

    const parentSegmentsByPath = new Map(
      uniquePaths.map((filePath) => [filePath, pathParentSegments(filePath)]),
    );
    const suffixCounts = new Map<string, number>();
    for (const segments of parentSegmentsByPath.values()) {
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const suffix = segments.slice(-depth).join("/");
        suffixCounts.set(suffix, (suffixCounts.get(suffix) ?? 0) + 1);
      }
    }

    for (const filePath of uniquePaths) {
      const segments = parentSegmentsByPath.get(filePath) ?? [];
      let resolvedDepth = segments.length;
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const candidate = segments.slice(-depth).join("/");
        if (suffixCounts.get(candidate) === 1) {
          resolvedDepth = depth;
          break;
        }
      }
      if (segments.length === 0) continue;
      const suffixDepth = Math.min(segments.length, Math.max(resolvedDepth, 2));
      suffixByPath.set(filePath, segments.slice(-suffixDepth).join("/"));
    }
  }

  return suffixByPath;
}

export function fileLinkLabel(
  file: FilePathPosition,
  parentSuffixByPath: ReadonlyMap<string, string>,
): string {
  const suffix = parentSuffixByPath.get(file.path.replaceAll("\\", "/"));
  return (
    [
      fileBasename(file.path),
      suffix,
      file.line
        ? `L${file.line}${file.endLine ? `–${file.endLine}` : file.column ? `:C${file.column}` : ""}`
        : undefined,
    ]
      .filter(Boolean)
      .join(" · ")
      // macOS stores many names in NFD; compose them for display only.
      .normalize("NFC")
  );
}
