import {
  AuthFilesystemReadScope,
  type FilesystemBrowseEntry,
  WS_METHODS,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts";
import { request } from "../rpc/client.ts";
import { scoreQueryMatch } from "@t3tools/shared/searchRanking";
import { graphemeCutIndex } from "@t3tools/shared/String";
import { Atom } from "effect/reactivity";

import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  connectionErrorText,
  type EnvironmentConnectionPhase,
  type EnvironmentConnectionPresentation,
} from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  canNavigateUp,
  collapsePosixRoot,
  getBrowseDirectoryPath,
  getBrowseLeafPathSegment,
  getBrowseParentPath,
  hasTrailingPathSeparator,
  isFilesystemBrowseQuery,
} from "./projects.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

const BROWSE_IDLE_TTL_MS = 5_000;

export function resolveFilesystemReadAccess(
  input: {
    readonly isCatalogReady: boolean;
    readonly connection: Pick<
      EnvironmentConnectionPresentation,
      "phase" | "error" | "i18nError"
    > | null;
    readonly session: SessionGrantInput | null;
    readonly sessionError: string | null;
  },
  resolve: M = mSource,
) {
  if (input.sessionError !== null) {
    return { canReadFiles: false, isPending: false, error: input.sessionError };
  }
  if (input.session === null) {
    // Wait for the catalog before interpreting a missing presentation as offline.
    // Once ready, an offline environment cannot finish its session check.
    const isPending =
      !input.isCatalogReady ||
      input.connection?.phase === "connected" ||
      input.connection?.phase === "connecting" ||
      input.connection?.phase === "reconnecting";
    return {
      canReadFiles: false,
      isPending,
      error: isPending
        ? null
        : ((input.connection === null ? null : connectionErrorText(input.connection, resolve)) ??
          resolve(msg("This environment is not connected."))),
    };
  }
  return {
    canReadFiles: sessionGrantsScope(input.session, AuthFilesystemReadScope),
    isPending: false,
    error: null,
  };
}

export function getFilesystemBrowsePath(query: string, platform = "", enabled = true) {
  const isBrowsing = enabled && isFilesystemBrowseQuery(query, platform);
  // A bare drive has no separator, so it would otherwise filter its own listing by "D:".
  const browseQuery = /^[a-zA-Z]:$/.test(query) ? `${query}\\` : collapsePosixRoot(query, platform);
  const directoryPath = isBrowsing ? getBrowseDirectoryPath(browseQuery) : "";
  const filterQuery =
    isBrowsing && !hasTrailingPathSeparator(browseQuery)
      ? getBrowseLeafPathSegment(browseQuery)
      : "";
  const parentPath = isBrowsing ? getBrowseParentPath(directoryPath) : null;

  return {
    isBrowsing,
    directoryPath,
    filterQuery,
    parentPath,
    canBrowseUp: isBrowsing && canNavigateUp(directoryPath),
  };
}

const BROWSE_BOUNDARY_MARKERS = [" ", "-", "_", "."] as const;

function isAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) {
      return false;
    }
  }
  return true;
}

export function filterFilesystemBrowseEntries(
  entries: ReadonlyArray<FilesystemBrowseEntry>,
  query: string,
) {
  // macOS Finder stores names decomposed (NFD), while typed text is composed (NFC).
  const queryIsAscii = isAscii(query);
  const normalizedQuery = queryIsAscii ? query : query.normalize("NFC");
  const lowerQuery = query.toLowerCase();
  const lowerNormalizedQuery = queryIsAscii ? lowerQuery : normalizedQuery.toLowerCase();
  const showHidden = query.startsWith(".");

  let visibleEntries: FilesystemBrowseEntry[];
  if (lowerQuery.length === 0) {
    visibleEntries = entries.filter((entry) => showHidden || !entry.name.startsWith("."));
  } else {
    const matches: Array<{ entry: FilesystemBrowseEntry; score: number }> = [];
    for (const entry of entries) {
      if (!showHidden && entry.name.startsWith(".")) {
        continue;
      }
      const lowerName = entry.name.toLowerCase();
      // Position penalties stay under 1000 for 255-character names, so tiers never overlap.
      const rawScore = scoreQueryMatch({
        value: lowerName,
        query: lowerQuery,
        exactBase: 0,
        prefixBase: 1000,
        boundaryBase: 2000,
        includesBase: 3000,
        fuzzyBase: 4000,
        boundaryMarkers: BROWSE_BOUNDARY_MARKERS,
      });
      let score = rawScore;
      const nameIsAscii = isAscii(entry.name);
      if (!queryIsAscii || !nameIsAscii) {
        const lowerNormalizedName = nameIsAscii
          ? lowerName
          : entry.name.normalize("NFC").toLowerCase();
        if (lowerNormalizedName !== lowerName || lowerNormalizedQuery !== lowerQuery) {
          const normalizedScore = scoreQueryMatch({
            value: lowerNormalizedName,
            query: lowerNormalizedQuery,
            exactBase: 0,
            prefixBase: 1000,
            boundaryBase: 2000,
            includesBase: 3000,
            fuzzyBase: 4000,
            boundaryMarkers: BROWSE_BOUNDARY_MARKERS,
          });
          score =
            rawScore === null
              ? normalizedScore
              : normalizedScore === null
                ? rawScore
                : Math.min(rawScore, normalizedScore);
        }
      }
      if (score !== null) {
        matches.push({ entry, score });
      }
    }
    matches.sort((left, right) => left.score - right.score);
    visibleEntries = matches.map((match) => match.entry);
  }

  let exactEntry: FilesystemBrowseEntry | null = null;
  if (query.length > 0) {
    exactEntry = visibleEntries.find((entry) => entry.name === query) ?? null;
    if (exactEntry === null) {
      let normalizedMatch: FilesystemBrowseEntry | null = null;
      let normalizedMatchCount = 0;
      for (const entry of visibleEntries) {
        const nameIsAscii = isAscii(entry.name);
        if (queryIsAscii && nameIsAscii) {
          continue;
        }
        const normalizedName = nameIsAscii ? entry.name : entry.name.normalize("NFC");
        if (normalizedName === normalizedQuery) {
          normalizedMatchCount += 1;
          if (normalizedMatchCount > 1) {
            normalizedMatch = null;
            break;
          }
          normalizedMatch = entry;
        }
      }
      exactEntry = normalizedMatch;
    }
  }

  return { visibleEntries, exactEntry };
}

/** Shell-style Tab: a single match enters the directory, several extend to their common prefix. */
export function getFilesystemBrowseTabCompletion(
  visibleEntries: ReadonlyArray<FilesystemBrowseEntry>,
  filterQuery: string,
): { readonly name: string; readonly isComplete: boolean } | null {
  const queryIsAscii = isAscii(filterQuery);
  const lowerQuery = filterQuery.toLowerCase();
  const lowerNormalizedQuery = queryIsAscii
    ? lowerQuery
    : filterQuery.normalize("NFC").toLowerCase();
  const prefixEntries = visibleEntries.filter((entry) => {
    const lowerName = entry.name.toLowerCase();
    if (lowerName.startsWith(lowerQuery)) return true;
    const nameIsAscii = isAscii(entry.name);
    if (queryIsAscii && nameIsAscii) return false;
    const lowerNormalizedName = nameIsAscii ? lowerName : entry.name.normalize("NFC").toLowerCase();
    return lowerNormalizedName.startsWith(lowerNormalizedQuery);
  });
  const [first, ...rest] = prefixEntries;
  if (first === undefined) return null;
  if (rest.length === 0) return { name: first.name, isComplete: true };
  const rawName = sharedNamePrefix(prefixEntries, lowerQuery, (entryName) => entryName);
  if (rawName !== null) {
    const lowerNormalizedRawName = rawName.normalize("NFC").toLowerCase();
    if (
      rawName.toLowerCase().startsWith(lowerQuery) ||
      (lowerNormalizedRawName.length > lowerNormalizedQuery.length &&
        lowerNormalizedRawName.startsWith(lowerNormalizedQuery))
    )
      return { name: rawName, isComplete: false };
  }
  // A shared accented prefix spelled decomposed (macOS) and composed has no raw match;
  // compare composed forms, which must still extend the composed query.
  const composedName = sharedNamePrefix(prefixEntries, lowerNormalizedQuery, (entryName) =>
    entryName.normalize("NFC"),
  );
  return composedName?.toLowerCase().startsWith(lowerNormalizedQuery)
    ? { name: composedName, isComplete: false }
    : null;
}

function sharedNamePrefix(
  entries: ReadonlyArray<FilesystemBrowseEntry>,
  lowerQuery: string,
  spell: (name: string) => string,
): string | null {
  const [first, ...rest] = entries;
  if (first === undefined) return null;
  const firstCharacters = Array.from(spell(first.name));
  const allCharacters = [firstCharacters];
  let length = firstCharacters.length;
  for (const entry of rest) {
    const characters = Array.from(spell(entry.name));
    allCharacters.push(characters);
    let common = 0;
    while (
      common < length &&
      firstCharacters[common]?.toLowerCase() === characters[common]?.toLowerCase()
    )
      common += 1;
    length = common;
    if (length === 0) return null;
  }
  let settled = false;
  while (!settled && length > 0) {
    settled = true;
    for (const characters of allCharacters) {
      const cut = graphemeCutIndex(characters, length);
      if (cut < length) {
        length = cut;
        if (length === 0) return null;
        settled = false;
      }
    }
  }
  const name = firstCharacters.slice(0, length).join("");
  const lowerName = name.toLowerCase();
  return lowerName.length > lowerQuery.length &&
    entries.every((entry) => spell(entry.name).toLowerCase().startsWith(lowerName))
    ? name
    : null;
}

export function createBrowseNavigationCoordinator() {
  let generation = 0;

  return {
    invalidate: () => {
      generation += 1;
    },
    run: async (load: () => Promise<void>, commit: () => void) => {
      const navigationGeneration = ++generation;
      await load();
      if (navigationGeneration !== generation) {
        return false;
      }
      commit();
      return true;
    },
  };
}

export function canPreloadBrowsePath(
  connectionPhase: EnvironmentConnectionPhase | null | undefined,
): boolean {
  return connectionPhase === "connected";
}

export function createFilesystemEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    getMetadata: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:filesystem:get-metadata",
      tag: WS_METHODS.filesystemGetMetadata,
    }),
    workspaceRecovery: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:filesystem:workspace-recovery",
      execute: ({ path }: { readonly path: string; readonly failureKey: string }) =>
        request(WS_METHODS.filesystemGetMetadata, { paths: [path] }),
    }),
    browse: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:filesystem:browse",
      tag: WS_METHODS.filesystemBrowse,
      // A listing mirrors a directory that can change outside the app, so reopening a picker
      // lists it again. The short TTL only keeps the old listing on screen while it refreshes.
      idleTtlMs: BROWSE_IDLE_TTL_MS,
      staleTimeMs: 0,
    }),
    /** Repositories under a folder and in its `.code-workspace` file, read from disk each time. */
    scanFolders: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:workspace:scan-folders",
      tag: WS_METHODS.workspaceScanFolders,
      staleTimeMs: 0,
    }),
    /** A project's tracked folders with what is on disk now: a repository, plain files, or gone. */
    listFolders: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:workspace:list-folders",
      tag: WS_METHODS.workspaceListFolders,
      staleTimeMs: 0,
    }),
    /** The task folder a thread's `worktreePath` belongs to, with each repository's worktree. */
    taskFolder: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:workspace:task-folder",
      tag: WS_METHODS.workspaceTaskFolder,
      staleTimeMs: 0,
    }),
    addTaskFolderRepository: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workspace:add-task-folder-repository",
      tag: WS_METHODS.workspaceAddTaskFolderRepository,
    }),
    /** A project's `worktreeLayout` commands as its `t3.json` holds them now, and whether each is approved. */
    layoutCommands: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:workspace:layout-commands",
      tag: WS_METHODS.workspaceLayoutCommands,
      staleTimeMs: 0,
    }),
    /** The same read as a one-off, for a check made as a worktree thread is about to start. */
    readLayoutCommands: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workspace:read-layout-commands",
      tag: WS_METHODS.workspaceLayoutCommands,
    }),
    approveLayoutCommands: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workspace:approve-layout-commands",
      tag: WS_METHODS.workspaceApproveLayoutCommands,
    }),
  };
}
