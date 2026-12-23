import {
  AuthFilesystemReadScope,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts/auth";
import type { FilesystemBrowseEntry, FilesystemBrowseResult } from "@t3tools/contracts/filesystem";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { request } from "../rpc/client.ts";
import { detectComposerTrigger } from "@t3tools/shared/composerTrigger";
import { foldSearchText } from "@t3tools/shared/path";
import { scoreQueryMatch } from "@t3tools/shared/searchRanking";
import { graphemeCutIndex } from "@t3tools/shared/String";
import * as Atom from "effect/reactivity/Atom";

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
  isExplicitRelativeProjectPath,
  isFilesystemBrowseQuery,
  isWindowsPlatform,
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
  // `~/` names no OS. Where it is known to be POSIX, a backslash is part of a name, as in `/a\b`.
  const home =
    browseQuery.startsWith("~/") && platform !== "" && !isWindowsPlatform(platform) ? "~" : "";
  const splitQuery = browseQuery.slice(home.length);
  const directoryPath = isBrowsing ? `${home}${getBrowseDirectoryPath(splitQuery)}` : "";
  const filterQuery =
    isBrowsing && !hasTrailingPathSeparator(splitQuery) ? getBrowseLeafPathSegment(splitQuery) : "";
  const parentPath = isBrowsing ? getBrowseParentPath(directoryPath) : null;

  return {
    isBrowsing,
    directoryPath,
    filterQuery,
    parentPath,
    canBrowseUp: isBrowsing && canNavigateUp(directoryPath),
  };
}

/** Whether an `@` query names a host path (`/etc`, `~/Work`) instead of searching the workspace. */
export function isComposerBrowseQuery(query: string, platform = ""): boolean {
  return (
    /[\\/]/.test(query) &&
    isFilesystemBrowseQuery(query, platform) &&
    !isExplicitRelativeProjectPath(query)
  );
}

export interface ComposerBrowseEntry {
  /** `.` for the open folder itself. */
  readonly name: string;
  readonly path: string;
  readonly kind: "file" | "directory";
  /** The `@` query that lists this folder, or null when picking the entry inserts its path. */
  readonly openQuery: string | null;
}

/** The `@` menu's rows for `query`, from a listing of the folder it names. */
export function composerBrowseEntries(
  query: string,
  platform: string,
  listing: FilesystemBrowseResult,
): ReadonlyArray<ComposerBrowseEntry> {
  const { directoryPath, filterQuery } = getFilesystemBrowsePath(query, platform);
  const lowerPrefix = filterQuery.normalize("NFC").toLowerCase();
  const separator = directoryPath.slice(-1);
  // An open folder leads with itself, so it can be inserted. A root has no name to link.
  const openFolder: ReadonlyArray<ComposerBrowseEntry> =
    filterQuery === "" && !hasTrailingPathSeparator(listing.parentPath)
      ? [{ name: ".", path: listing.parentPath, kind: "directory", openQuery: null }]
      : [];
  return [
    ...openFolder,
    ...listing.entries
      .filter(
        (entry) =>
          entry.name.normalize("NFC").toLowerCase().startsWith(lowerPrefix) &&
          (lowerPrefix.startsWith(".") || !entry.name.startsWith(".")),
      )
      .map((entry): ComposerBrowseEntry => {
        const kind = entry.kind ?? "directory";
        const openQuery = `${directoryPath}${entry.name}${separator}`;
        // A space ends an `@` query, so a folder it could not list is inserted instead.
        const opens =
          kind === "directory" &&
          detectComposerTrigger(`@${openQuery}`, openQuery.length + 1)?.query === openQuery;
        return {
          name: entry.name,
          path: entry.fullPath,
          kind,
          openQuery: opens ? openQuery : null,
        };
      }),
  ];
}

const BROWSE_BOUNDARY_MARKERS = [" ", "-", "_", "."];

export function filterFilesystemBrowseEntries(
  entries: ReadonlyArray<FilesystemBrowseEntry>,
  query: string,
) {
  // macOS Finder stores names decomposed (NFD), while typed text is composed (NFC).
  const normalizedQuery = query.normalize("NFC");
  const lowerQuery = query.toLowerCase();
  const foldedQuery = foldSearchText(query);
  const showHidden = query.startsWith(".");
  const candidates = entries.filter((entry) => showHidden || !entry.name.startsWith("."));
  // A literal object per call: spreading shared options here dominated filtering large folders.
  const score = (value: string, scoreQuery: string) =>
    scoreQueryMatch({
      value,
      query: scoreQuery,
      // Position penalties stay under 1000 for 255-character names, so tiers never overlap.
      exactBase: 0,
      prefixBase: 1000,
      boundaryBase: 2000,
      includesBase: 3000,
      fuzzyBase: 4000,
      boundaryMarkers: BROWSE_BOUNDARY_MARKERS,
    });
  const matches: Array<{ entry: FilesystemBrowseEntry; score: number }> = [];
  if (lowerQuery.length > 0) {
    for (const entry of candidates) {
      const lowerName = entry.name.toLowerCase();
      const rawScore = score(lowerName, lowerQuery);
      const foldedName = foldSearchText(entry.name);
      const foldedScore =
        foldedName === lowerName && foldedQuery === lowerQuery
          ? rawScore
          : score(foldedName, foldedQuery);
      const best =
        rawScore === null
          ? foldedScore
          : foldedScore === null
            ? rawScore
            : Math.min(rawScore, foldedScore);
      if (best !== null) matches.push({ entry, score: best });
    }
  }
  const visibleEntries =
    lowerQuery.length === 0
      ? candidates
      : matches.sort((left, right) => left.score - right.score).map((match) => match.entry);
  const normalizedMatches = visibleEntries.filter(
    (entry) => entry.name.normalize("NFC") === normalizedQuery,
  );
  const exactEntry =
    query.length > 0
      ? (visibleEntries.find((entry) => entry.name === query) ??
        (normalizedMatches.length === 1 ? normalizedMatches[0] : null))
      : null;

  return { visibleEntries, exactEntry };
}

/** Shell-style Tab: a single match enters the directory, several extend to their common prefix. */
export function getFilesystemBrowseTabCompletion(
  visibleEntries: ReadonlyArray<FilesystemBrowseEntry>,
  filterQuery: string,
): { readonly name: string; readonly isComplete: boolean } | null {
  const lowerQuery = filterQuery.toLowerCase();
  const lowerNormalizedQuery = filterQuery.normalize("NFC").toLowerCase();
  const foldedQuery = foldSearchText(filterQuery);
  const startsAsTyped = (entry: FilesystemBrowseEntry) =>
    entry.name.normalize("NFC").toLowerCase().startsWith(lowerNormalizedQuery);
  // Names spelled as typed win. Compared in NFC, so a decomposed "é" does not count as a typed "e".
  const foldAccents = !visibleEntries.some(startsAsTyped);
  const prefixEntries = visibleEntries.filter(
    (entry) =>
      startsAsTyped(entry) ||
      entry.name.toLowerCase().startsWith(lowerQuery) ||
      (foldAccents && foldSearchText(entry.name).startsWith(foldedQuery)),
  );
  const [first, ...rest] = prefixEntries;
  if (first === undefined) return null;
  if (rest.length === 0) return { name: first.name, isComplete: true };
  const extendsFolded = (name: string) => {
    const foldedName = foldSearchText(name);
    return (
      foldAccents && foldedName.length > foldedQuery.length && foldedName.startsWith(foldedQuery)
    );
  };
  const rawName = sharedNamePrefix(prefixEntries, lowerQuery, (entryName) => entryName);
  if (rawName !== null) {
    const lowerNormalizedRawName = rawName.normalize("NFC").toLowerCase();
    if (
      rawName.toLowerCase().startsWith(lowerQuery) ||
      (lowerNormalizedRawName.length > lowerNormalizedQuery.length &&
        lowerNormalizedRawName.startsWith(lowerNormalizedQuery)) ||
      extendsFolded(rawName)
    )
      return { name: rawName, isComplete: false };
  }
  // A shared accented prefix spelled decomposed (macOS) and composed has no raw match;
  // compare composed forms, which must still extend the composed query.
  const composedName = sharedNamePrefix(prefixEntries, lowerNormalizedQuery, (entryName) =>
    entryName.normalize("NFC"),
  );
  return composedName !== null &&
    (composedName.toLowerCase().startsWith(lowerNormalizedQuery) || extendsFolded(composedName))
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
