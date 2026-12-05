import {
  fileBasename,
  isAbsolutePath,
  isNetworkPath,
  isPosixAbsolutePath,
  isWindowsAbsolutePath,
  stripSlashPrefixedWindowsDrive,
} from "./path.ts";

const POSITION_SUFFIX_CAPTURE_PATTERN = /:(\d+)(?::(\d+)|-(\d+))?$/;

const POSITION_HASH_PATTERN = /^#L(\d+)(?:C(\d+)|-L?(\d+))?$/i;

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
    return { path: stripSlashPrefixedWindowsDrive(quoteStrayPercents(path)), hash: parsed.hash };
  } catch {
    return null;
  }
}

// URL parsing keeps a literal `%` (`100%/`), which would stop the escapes beside it decoding.
// A path that still cannot decode (`%FF`) keeps its original spelling for callers' fallback.
function quoteStrayPercents(path: string): string {
  const quoted = path.replace(/%(?![0-9A-Fa-f]{2})/g, "%25");
  try {
    decodeURIComponent(quoted);
    return quoted;
  } catch {
    return path;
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

const WINDOWS_ROOT_PATTERN =
  /^(?:\\\\(?:[?.][\\/]UNC[\\/])?[^\\/]+(?:[\\/](?!\.{1,2}(?:[\\/]|$))[^\\/]+)?|[A-Za-z]:[\\/])/i;
// Treat `//host/share/` (excluding `.`/`..`) as a root so forward-slash UNC paths clamp at the
// share rather than escaping into `//host/`; POSIX `//a/b/..` shares that root trade-off.
const POSIX_ROOT_PATTERN = /^(?:\/\/(?!\.{1,2}(?:\/|$))[^/]+\/(?!\.{1,2}(?:\/|$))[^/]+)?\//;

function collapsePathDotSegments(path: string, separator: "/" | "\\"): string {
  const isWindows = separator === "\\";
  if (!(isWindows ? /(?:^|[\\/])\.\.?(?:[\\/]|$)/ : /(?:^|\/)\.\.?(?:\/|$)/).test(path)) {
    return path;
  }

  const rootMatch = (isWindows ? WINDOWS_ROOT_PATTERN : POSIX_ROOT_PATTERN).exec(path)?.[0];
  let root = "";
  let rest = path;
  if (rootMatch && !isWindows) {
    root = rootMatch;
    rest = path.slice(rootMatch.length);
  } else if (rootMatch?.startsWith("\\\\")) {
    root = `${rootMatch.replaceAll("/", "\\")}\\`;
    rest = path.slice(rootMatch.length);
  } else if (rootMatch) {
    root = `${rootMatch.slice(0, 2)}\\`;
    rest = path.slice(rootMatch.length);
  }
  const trailing = path.endsWith(separator);
  const segments: string[] = [];

  for (const segment of rest.split(isWindows ? /[\\/]/ : "/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") segments.pop();
      else if (!rootMatch) segments.push("..");
      continue;
    }
    segments.push(segment);
  }

  const collapsed =
    segments.length === 0
      ? root || (trailing ? `.${separator}` : ".")
      : `${root}${segments.join(separator)}${trailing ? separator : ""}`;
  // Preserve `isNetworkPath` classification both ways so collapse neither promotes non-network
  // input into a UNC path nor strips network status from malformed `//` paths.
  return isNetworkPath(collapsed) !== isNetworkPath(path) ? path : collapsed;
}

export function joinPath(base: string, next: string, separator: "/" | "\\"): string {
  if (separator === "\\") {
    const cleanBase = base.replace(/[\\/]+$/, "");
    return collapsePathDotSegments(`${cleanBase}\\${next.replaceAll("/", "\\")}`, "\\");
  }
  const cleanBase = base.replace(/\/+$/, "");
  return collapsePathDotSegments(`${cleanBase}/${next.replace(/^\/+/, "")}`, "/");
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

  const windowsUser = cwd.match(/^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/i);
  if (windowsUser?.[1]) {
    return windowsUser[1];
  }

  return undefined;
}

export function resolvePathLinkTarget(rawPath: string, cwd: string): string {
  const position = splitFilePathPosition(rawPath);
  const { path } = position;

  let resolvedPath = path;
  if (path.startsWith("~/") || (isWindowsAbsolutePath(cwd) && path.startsWith("~\\"))) {
    const home = inferHomeFromCwd(cwd);
    if (home) {
      const separator: "/" | "\\" = isWindowsAbsolutePath(home) ? "\\" : "/";
      resolvedPath = joinPath(home, path.slice(2), separator);
    }
  } else if (!isAbsolutePath(path)) {
    const separator: "/" | "\\" = isWindowsAbsolutePath(cwd) ? "\\" : "/";
    resolvedPath = joinPath(cwd, path, separator);
  }

  return formatFilePathPosition({ ...position, path: resolvedPath });
}

function fileLinkPathKey(path: string): string {
  return isPosixAbsolutePath(path) ? path : path.replaceAll("\\", "/");
}

function pathParentSegments(pathKey: string): string[] {
  const segments = pathKey.split("/").filter((segment) => segment.length > 0);
  return segments.slice(0, -1);
}

export function buildFileLinkParentSuffixByPath(
  filePaths: ReadonlyArray<string>,
): Map<string, string> {
  const groups = new Map<string, Set<string>>();
  for (const filePath of filePaths) {
    const pathKey = fileLinkPathKey(filePath);
    const pathSegments = pathKey.split("/").filter((segment) => segment.length > 0);
    // Group by the composed name the label shows, so NFC and NFD spellings get suffixes.
    const basename = pathSegments[pathSegments.length - 1]?.normalize("NFC");
    if (!basename) continue;
    const group = groups.get(basename) ?? new Set<string>();
    group.add(pathKey);
    groups.set(basename, group);
  }

  const suffixByPath = new Map<string, string>();
  for (const group of groups.values()) {
    const uniquePaths = [...group];
    if (uniquePaths.length < 2) continue;

    // Compare folders as displayed so canonically equivalent names reach a deeper suffix.
    const parentSegmentsByPath = new Map(
      uniquePaths.map((filePath) => [filePath, pathParentSegments(filePath.normalize("NFC"))]),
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
  const suffix = parentSuffixByPath.get(fileLinkPathKey(file.path));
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
