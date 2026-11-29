import type { FilesystemPlace, FilesystemSearchDirectoryEntry } from "@t3tools/contracts";
import { normalizeProjectPathForDispatch } from "@t3tools/shared/path";

/** Below this the browser only filters the open folder; deeper search would match too much. */
export const FOLDER_SEARCH_MIN_LENGTH = 2;
// filesystem.searchDirectories rejects longer queries.
const FOLDER_SEARCH_MAX_LENGTH = 128;
const RECENT_FOLDER_LIMIT = 5;
const VISITED_FOLDER_LIMIT = 8;

interface HostPath {
  /** `/`, `~/`, `C:\`, or `\\server\share\`. */
  readonly root: string;
  readonly separator: "/" | "\\";
  readonly segments: ReadonlyArray<string>;
  readonly caseInsensitive: boolean;
}

const posixSegments = (value: string) => value.split("/").filter((segment) => segment.length > 0);
const windowsSegments = (value: string) =>
  value.split(/[\\/]+/).filter((segment) => segment.length > 0);

/** Splits a whole host path; anything relative is not browsable and gives null. */
function splitHostPath(path: string): HostPath | null {
  const trimmed = path.trim();
  if (/^~(?:\/|$)/.test(trimmed)) {
    return {
      root: "~/",
      separator: "/",
      segments: posixSegments(trimmed.slice(1)),
      caseInsensitive: false,
    };
  }
  const drive = /^([a-zA-Z]:)(?:[\\/]|$)/.exec(trimmed);
  if (drive?.[1]) {
    return {
      root: `${drive[1]}\\`,
      separator: "\\",
      segments: windowsSegments(trimmed.slice(drive[1].length)),
      caseInsensitive: true,
    };
  }
  const unc = /^\\\\([^\\/]+)[\\/]([^\\/]+)/.exec(trimmed);
  if (unc) {
    return {
      root: `\\\\${unc[1]}\\${unc[2]}\\`,
      separator: "\\",
      segments: windowsSegments(trimmed.slice(unc[0].length)),
      caseInsensitive: true,
    };
  }
  if (trimmed.startsWith("/")) {
    return { root: "/", separator: "/", segments: posixSegments(trimmed), caseInsensitive: false };
  }
  return null;
}

/** The first `depth` segments of `path` as a browsable directory, trailing separator included. */
function directoryAt(path: HostPath, depth = path.segments.length): string {
  const segments = path.segments.slice(0, depth);
  return segments.length === 0
    ? path.root
    : `${path.root}${segments.join(path.separator)}${path.separator}`;
}

// macOS stores names decomposed (NFD) while typed text is composed (NFC).
const comparable = (path: HostPath, value: string) =>
  path.caseInsensitive ? value.normalize("NFC").toLowerCase() : value.normalize("NFC");

function comparisonKey(path: HostPath): string {
  return comparable(path, `${path.root}${path.segments.join(path.separator)}`);
}

function isSameOrInside(path: HostPath, ancestor: HostPath): boolean {
  return (
    comparable(path, path.root) === comparable(path, ancestor.root) &&
    ancestor.segments.length <= path.segments.length &&
    ancestor.segments.every(
      (segment, index) => comparable(path, segment) === comparable(path, path.segments[index]!),
    )
  );
}

/** `~/` paths only compare with absolute ones once the host's home is known. */
function expandHome(path: string, homePath: string | null): string {
  const trimmed = path.trim();
  if (homePath === null || !/^~(?:\/|$)/.test(trimmed)) return trimmed;
  return `${normalizeProjectPathForDispatch(homePath)}${trimmed.slice(1)}`;
}

/** A drive or volume root, such as `/` or `C:\`, as opposed to a folder on it. */
export function isFilesystemRootPath(path: string): boolean {
  const parts = splitHostPath(path);
  return parts !== null && parts.root !== "~/" && parts.segments.length === 0;
}

export interface FolderCrumb {
  /** `home` is labeled by the screen, so the host's English folder name never shows. */
  readonly kind: "home" | "volume" | "folder";
  readonly label: string;
  /** Directory path with a trailing separator, ready to browse. */
  readonly path: string;
}

function rootLabel(root: string): string {
  return root.endsWith(":\\") ? root.slice(0, -1) : root;
}

/**
 * The trail from the nearest place that holds `directoryPath`: the host's home becomes one
 * `Home` crumb and a mounted volume such as `/Volumes/Secret` becomes `Secret`, so the trail
 * reads as Finder's does rather than as the raw path.
 */
export function deriveFolderBreadcrumbs(input: {
  readonly directoryPath: string;
  readonly homePath: string | null;
  readonly places: ReadonlyArray<Pick<FilesystemPlace, "label" | "path" | "kind">>;
}): ReadonlyArray<FolderCrumb> {
  const path = splitHostPath(input.directoryPath);
  if (path === null) return [];
  const anchors: Array<{
    readonly kind: FolderCrumb["kind"];
    readonly label: string;
    depth: number;
  }> = [];
  if (path.root === "~/") {
    anchors.push({ kind: "home", label: "~", depth: 0 });
  } else {
    const volumes = input.places.flatMap((place) => {
      const parts = place.kind === "volume" ? splitHostPath(place.path) : null;
      return parts === null ? [] : [{ label: place.label, parts }];
    });
    const rootVolume = volumes.find(
      (volume) => volume.parts.segments.length === 0 && isSameOrInside(path, volume.parts),
    );
    anchors.push({ kind: "volume", label: rootVolume?.label ?? rootLabel(path.root), depth: 0 });
    for (const volume of volumes) {
      if (volume.parts.segments.length > 0 && isSameOrInside(path, volume.parts)) {
        anchors.push({ kind: "volume", label: volume.label, depth: volume.parts.segments.length });
      }
    }
    // Without a places list, a macOS mount still reads as its volume's name.
    if (path.root === "/" && path.segments[0] === "Volumes" && path.segments[1] !== undefined) {
      anchors.push({ kind: "volume", label: path.segments[1], depth: 2 });
    }
    const home = input.homePath === null ? null : splitHostPath(input.homePath);
    if (home !== null && home.segments.length > 0 && isSameOrInside(path, home)) {
      anchors.push({ kind: "home", label: home.segments.at(-1)!, depth: home.segments.length });
    }
  }
  const anchor = anchors.reduce((deepest, candidate) =>
    candidate.depth > deepest.depth ? candidate : deepest,
  );
  return [
    { kind: anchor.kind, label: anchor.label, path: directoryAt(path, anchor.depth) },
    ...path.segments.slice(anchor.depth).map((segment, index) => ({
      kind: "folder" as const,
      label: segment,
      path: directoryAt(path, anchor.depth + index + 1),
    })),
  ];
}

/**
 * The place the browsed folder is in: the deepest one holding it, so `~/Documents/app` lights
 * up Documents and `/Volumes/Secret/Apps` lights up Secret, as a Finder sidebar would.
 */
export function resolveActivePlaceId(input: {
  readonly directoryPath: string;
  readonly homePath: string | null;
  readonly places: ReadonlyArray<{ readonly id: string; readonly path: string }>;
}): string | null {
  const path = splitHostPath(expandHome(input.directoryPath, input.homePath));
  if (path === null) return null;
  let active: { readonly id: string; readonly depth: number } | null = null;
  for (const place of input.places) {
    const parts = splitHostPath(expandHome(place.path, input.homePath));
    if (parts === null || !isSameOrInside(path, parts)) continue;
    if (active === null || parts.segments.length > active.depth) {
      active = { id: place.id, depth: parts.segments.length };
    }
  }
  return active?.id ?? null;
}

export interface RecentFolder {
  readonly id: string;
  readonly label: string;
  readonly path: string;
}

/** The host's project folders, most recently active first; scratch and archived ones lead nowhere. */
export function projectRootsByRecency(
  projects: ReadonlyArray<{
    readonly environmentId: string;
    readonly workspaceRoot: string;
    readonly updatedAt: string;
    readonly archivedAt?: string | null;
    readonly isScratch?: true;
  }>,
  environmentId: string,
): ReadonlyArray<string> {
  return projects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        project.isScratch !== true &&
        project.archivedAt == null,
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .map((project) => project.workspaceRoot);
}

/**
 * Folders worth one tap: those visited this session, newest first, then the folders the host's
 * projects live in. A folder already shown as a place is left to that place.
 */
export function deriveRecentFolders(input: {
  readonly visitedPaths: ReadonlyArray<string>;
  /** Project roots, most recently active first. */
  readonly projectRoots: ReadonlyArray<string>;
  readonly homePath: string | null;
  readonly placePaths: ReadonlyArray<string>;
  readonly limit?: number;
}): ReadonlyArray<RecentFolder> {
  const limit = input.limit ?? RECENT_FOLDER_LIMIT;
  const resolve = (path: string) => splitHostPath(expandHome(path, input.homePath));
  const seen = new Set(
    input.placePaths.flatMap((path) => {
      const parts = resolve(path);
      return parts === null ? [] : [comparisonKey(parts)];
    }),
  );
  const candidates = [
    ...input.visitedPaths.map(resolve),
    ...input.projectRoots.map((root) => {
      const parts = resolve(root);
      return parts === null || parts.segments.length === 0
        ? null
        : { ...parts, segments: parts.segments.slice(0, -1) };
    }),
  ];
  const recent: RecentFolder[] = [];
  for (const parts of candidates) {
    if (recent.length >= limit) break;
    if (parts === null) continue;
    const key = comparisonKey(parts);
    if (seen.has(key)) continue;
    seen.add(key);
    recent.push({
      id: `recent:${key}`,
      label: parts.segments.at(-1) ?? rootLabel(parts.root),
      path: directoryAt(parts),
    });
  }
  return recent;
}

/**
 * Adds a browsed folder to the session's history, newest first. Folders it is inside drop out:
 * walking `~/code` then `~/code/app` leaves the one destination, not each step to it.
 */
export function rememberVisitedFolder(
  visitedPaths: ReadonlyArray<string>,
  path: string,
): ReadonlyArray<string> {
  const parts = splitHostPath(path);
  if (parts === null) return visitedPaths;
  return [
    directoryAt(parts),
    ...visitedPaths.filter((visited) => {
      const visitedParts = splitHostPath(visited);
      return visitedParts !== null && !isSameOrInside(parts, visitedParts);
    }),
  ].slice(0, VISITED_FOLDER_LIMIT);
}

/** The text sent to the host's folder search, or null when only the open folder is filtered. */
export function folderSearchRequestQuery(query: string): string | null {
  const trimmed = query.trim();
  return trimmed.length >= FOLDER_SEARCH_MIN_LENGTH
    ? trimmed.slice(0, FOLDER_SEARCH_MAX_LENGTH)
    : null;
}

/** A deep search: the folder it searches below and the text it looks for. */
export interface FolderSearchRequest {
  readonly rootPath: string;
  readonly query: string;
}

/** The deep search the typed text asks for in `rootPath`, or null when only the folder is filtered. */
export function folderSearchRequest(rootPath: string, query: string): FolderSearchRequest | null {
  const requestQuery = folderSearchRequestQuery(query);
  return requestQuery === null || rootPath.length === 0 ? null : { rootPath, query: requestQuery };
}

/** One string per request, so a debounce compares requests by value. */
export function folderSearchRequestKey(request: FolderSearchRequest | null): string | null {
  return request === null ? null : JSON.stringify([request.rootPath, request.query]);
}

export function parseFolderSearchRequestKey(key: string | null): FolderSearchRequest | null {
  if (key === null) return null;
  const [rootPath, query] = JSON.parse(key) as [string, string];
  return { rootPath, query };
}

/**
 * What the search card shows. Folders the open folder already lists are not repeated from the
 * deep search, and results only show for the search the typed text and open folder ask for:
 * while typing settles, an earlier query's matches are not offered as taps.
 */
export function describeFolderSearch(input: {
  /** The search the typed text asks for, or null when deep search is off or the text is short. */
  readonly requested: FolderSearchRequest | null;
  /** The search actually sent, which trails typing by the debounce. */
  readonly settled: FolderSearchRequest | null;
  readonly isPending: boolean;
  readonly result: {
    readonly entries: ReadonlyArray<FilesystemSearchDirectoryEntry>;
    readonly truncated: boolean;
  } | null;
  readonly error?: string | null;
  readonly localPaths: ReadonlyArray<string>;
}): {
  readonly isSearching: boolean;
  readonly entries: ReadonlyArray<FilesystemSearchDirectoryEntry>;
  readonly truncated: boolean;
  readonly noMatches: boolean;
  /** Nothing found, but the host stopped early, so a match may sit deeper or further on. */
  readonly incomplete: boolean;
  readonly error: string | null;
} {
  const keyOf = (path: string) => {
    const parts = splitHostPath(path);
    return parts === null ? path : comparisonKey(parts);
  };
  const isCurrent =
    input.requested !== null &&
    input.settled !== null &&
    input.settled.query === input.requested.query &&
    keyOf(input.settled.rootPath) === keyOf(input.requested.rootPath);
  const isSearching = input.requested !== null && (!isCurrent || input.isPending);
  const result = isCurrent ? input.result : null;
  const listed = new Set(input.localPaths.map(keyOf));
  const entries = (result?.entries ?? []).filter((entry) => !listed.has(keyOf(entry.fullPath)));
  const noMatches = !isSearching && input.localPaths.length === 0 && entries.length === 0;
  const cutShort = !isSearching && result?.truncated === true;
  return {
    isSearching,
    entries,
    truncated: cutShort && !noMatches,
    noMatches,
    incomplete: cutShort && noMatches,
    error: isCurrent && !input.isPending ? (input.error ?? null) : null,
  };
}

/**
 * Where a horizontal rail should scroll so an item is in view with `margin` to spare, or null
 * when it already is; an item wider than the rail lines up at its start.
 */
export function revealScrollOffset(input: {
  readonly itemX: number;
  readonly itemWidth: number;
  readonly scrollX: number;
  readonly viewportWidth: number;
  readonly contentWidth: number;
  readonly margin: number;
}): number | null {
  const { itemX, itemWidth, scrollX, viewportWidth, contentWidth, margin } = input;
  if (viewportWidth <= 0) return null;
  const maxScroll = Math.max(0, contentWidth - viewportWidth);
  const start = itemX - margin;
  const end = itemX + itemWidth + margin;
  const target =
    start < scrollX || end - start > viewportWidth
      ? start
      : end > scrollX + viewportWidth
        ? end - viewportWidth
        : null;
  if (target === null) return null;
  const clamped = Math.min(maxScroll, Math.max(0, target));
  return Math.abs(clamped - scrollX) < 1 ? null : clamped;
}
