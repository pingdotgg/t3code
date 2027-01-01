import {
  fileBasename,
  isAbsolutePath,
  isHostPath,
  isNetworkPath,
  isPosixAbsolutePath,
  isWindowsAbsolutePath,
} from "./path.ts";

// Agents also write a range with an en dash (`:42–64`), the way `fileLinkLabel` shows it.
const POSITION_SUFFIX_CAPTURE_PATTERN = /:(\d+)(?::(\d+)|[-\u2013](\d+))?$/;

// GitHub's selection anchors may carry columns on both ends: `#L12C5-L14C2`.
const POSITION_HASH_PATTERN = /^#L(\d+)(?:C(\d+))?(?:[-\u2013]L?(\d+)(?:C\d+)?)?$/i;

// The slash URL parsing puts before a drive. VS Code URIs encode the colon: `file:///c%3A/x`.
const URL_WINDOWS_DRIVE_SLASH_PATTERN = /^\/(?=[a-z](?::|%3A)(?:[\\/]|%2F|%5C))/i;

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
    return {
      path: quoteStrayPercents(path).replace(URL_WINDOWS_DRIVE_SLASH_PATTERN, ""),
      hash: parsed.hash,
    };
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

const LEADING_POSIX_CURRENT_DIR_PATTERN = /^(?:\.\/+)+/;
const LEADING_WINDOWS_CURRENT_DIR_PATTERN = /^(?:\.[\\/]+)+/;

function stripLeadingCurrentDir(path: string, isWindows: boolean): string {
  return path.replace(
    isWindows ? LEADING_WINDOWS_CURRENT_DIR_PATTERN : LEADING_POSIX_CURRENT_DIR_PATTERN,
    "",
  );
}

/** A file selected by name can end in a literal `:12-15` or `:05:00`. */
export function resolveLiteralFilePath(path: string, cwd: string, homeDirectory?: string): string {
  if (isAbsolutePath(path)) return path;
  const isWindows = isWindowsAbsolutePath(cwd);
  if (path.startsWith("~/") || (isWindows && path.startsWith("~\\"))) {
    return expandHomePath(path, cwd, homeDirectory) ?? path;
  }
  return joinPath(cwd, stripLeadingCurrentDir(path, isWindows), isWindows ? "\\" : "/");
}

export function resolvePathLinkTarget(
  rawPath: string,
  cwd: string,
  homeDirectory?: string,
): string {
  const position = splitFilePathPosition(rawPath);
  return formatFilePathPosition({
    ...position,
    path: resolveLiteralFilePath(position.path, cwd, homeDirectory),
  });
}

// A UNC or device share, a drive, or `/`: the part of a folder `..` cannot climb out of.
const LINK_BASE_ROOT_PATTERN =
  /^(?:[\\/]{2}(?:[?.][\\/](?:UNC[\\/])?)?[^\\/]+[\\/][^\\/]+(?:[\\/]+|$)|[A-Za-z]:[\\/]+|\/)/i;

/**
 * Resolves a Markdown link's path against the folder it is read from. Links resolve like URLs, so
 * a relative target's `.` and `..` collapse textually. Absolute and `~` targets are returned as
 * written, and terminal paths use `resolvePathLinkTarget`: there a symlinked `link/..` must reach
 * the filesystem to name the file the author meant.
 */
export function resolveMarkdownLinkPath(path: string, baseDir: string): string {
  if (isHostPath(path)) return path;
  const isWindows = isWindowsAbsolutePath(baseDir);
  const separator = isWindows ? "\\" : "/";
  const joined = joinPath(baseDir, stripLeadingCurrentDir(path, isWindows), separator);
  const root = LINK_BASE_ROOT_PATTERN.exec(baseDir)?.[0];
  if (root === undefined) return joined;

  const separators = isWindows ? /[\\/]+/ : /\/+/;
  const targetSegments = path.split(separators);
  if (!targetSegments.some((segment) => segment === "." || segment === "..")) return joined;

  const segments = baseDir
    .slice(root.length)
    .split(separators)
    .filter((segment) => segment !== "" && segment !== ".");
  for (const segment of targetSegments) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    // Above the root, or past a `..` the folder itself carries, there is nothing to collapse.
    else if (segments.length === 0 || segments.at(-1) === "..") return joined;
    else segments.pop();
  }
  const trailing = segments.length > 0 && targetSegments.at(-1) === "" ? separator : "";
  const resolved = `${root.replace(/[\\/]+$/, "")}${separator}${segments.join(separator)}${trailing}`;
  // On POSIX `\` is a file name character, so `../\host\share` at `/` would read as a network path.
  return isNetworkPath(resolved) === isNetworkPath(baseDir) ? resolved : joined;
}

function fileLinkPathKey(path: string): string {
  return isPosixAbsolutePath(path) ? path : path.replaceAll("\\", "/");
}

// Up to the last `<branch>-<16 hex digits>` folder, as the server names worktrees, plus `-2`, `-3`
// when that is taken.
const THROUGH_GENERATED_WORKTREE_PATTERN = /^.*[^/]-[0-9a-f]{16}(?:-\d+)?(?:\/|$)/s;

export function buildFileLinkParentSuffixByPath(
  filePaths: ReadonlyArray<string>,
): Map<string, string> {
  const groups = new Map<string, Map<string, string>>();
  for (const filePath of filePaths) {
    const pathKey = fileLinkPathKey(filePath);
    // Compare names and folders as displayed, but keep distinct spellings as lookup keys.
    const path = pathKey.includes("//") ? pathKey.replace(/\/+/g, "/") : pathKey;
    const display = path.slice(path.startsWith("/") ? 1 : 0, path.endsWith("/") ? -1 : undefined);
    const separator = display.lastIndexOf("/");
    const basename = display.slice(separator + 1).normalize("NFC");
    if (!basename) continue;
    let group = groups.get(basename);
    if (!group) {
      group = new Map();
      groups.set(basename, group);
    }
    group.set(pathKey, separator < 0 ? "" : display.slice(0, separator));
  }

  const suffixByPath = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.size < 2) continue;

    // Labels show at least two folders when available. Only ties need another folder.
    let pending: { path: string; parent: string; start: number; suffix: string }[] = [];
    for (const [path, folders] of group) {
      if (!folders) continue;
      const parent = folders.normalize("NFC");
      const start = parent.lastIndexOf("/", parent.lastIndexOf("/") - 1) + 1;
      pending.push({ path, parent, start, suffix: parent.slice(start) });
    }

    let hasWorktree = false;
    while (pending.length > 0) {
      const counts = new Map<string, number>();
      for (const { path, suffix } of pending) {
        suffixByPath.set(path, suffix);
        counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      }
      pending = pending.filter((entry) => {
        if (entry.start === 0 || counts.get(entry.suffix) === 1) {
          hasWorktree ||=
            entry.suffix.includes("-") && THROUGH_GENERATED_WORKTREE_PATTERN.test(entry.suffix);
          return false;
        }
        entry.start = entry.parent.lastIndexOf("/", entry.start - 2) + 1;
        entry.suffix = entry.parent.slice(entry.start);
        return true;
      });
    }
    if (!hasWorktree) continue;

    const labels = Array.from(group.keys(), (path) => {
      const suffix = suffixByPath.get(path) ?? "";
      return { path, suffix, short: suffix.replace(THROUGH_GENERATED_WORKTREE_PATTERN, "") };
    });
    const shortCounts = new Map<string, number>();
    for (const { short } of labels) shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1);
    for (const { path, suffix, short } of labels) {
      // The same file in two worktrees differs only by the worktree folder, so it stays.
      if (suffix === short || shortCounts.get(short) !== 1) continue;
      if (short) suffixByPath.set(path, short);
      else suffixByPath.delete(path);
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

/**
 * Where a label made by `fileLinkLabel` holds the file's name and line numbers, in order. The
 * rest is the chip's own: the folder, the `L` before a line, and the column.
 */
export function fileLinkLabelParts(label: string): Array<{ start: number; end: number }> {
  const lines = / · L(\d+)(?:–(\d+)|:C\d+)?$/.exec(label);
  const head = lines ? label.slice(0, lines.index) : label;
  const folder = head.indexOf(" · ");
  const parts = [{ start: 0, end: folder === -1 ? head.length : folder }];
  let at = (lines?.index ?? 0) + " · L".length;
  for (const line of lines?.slice(1) ?? []) {
    if (!line) continue;
    parts.push({ start: at, end: at + line.length });
    at += line.length + "–".length;
  }
  return parts;
}
