import { ORCHESTRATION_CACHE_SCHEMA_VERSION } from "@t3tools/client-runtime/platform";
import type { SQLiteDatabase } from "expo-sqlite";

import {
  flushThreadRowHeightPersistence,
  type ThreadRowHeightSnapshot,
} from "../features/threads/thread-row-height-cache";
import type { MobileFontId, MobileMonoFontId } from "../lib/fontFamilies";
import type { MobileThemeId, MobileThemeMode } from "../lib/mobileTheme";
import { resolveComposerDraftEnvironment } from "../state/new-task-draft-key";

// Tied to the orchestration cache schema so nested shell shape changes discard old snapshots.
export const BOOT_SNAPSHOT_SCHEMA_VERSION = ORCHESTRATION_CACHE_SCHEMA_VERSION * 100 + 1;

const WRITE_DEBOUNCE_MS = 1_500;
const MAX_HOME_PREVIEW_ROWS = 20;
const MAX_FAVICON_DATA_URI_CHARS = 4_096;
const MAX_THREAD_ROW_HEIGHT_BUCKETS = 8;
const MAX_THREAD_ROW_HEIGHTS_PER_BUCKET = 30;

export interface BootSnapshotShelfPreferences {
  readonly workingShelfEnabled?: boolean;
  readonly threadListSettledShelfExpanded?: boolean;
  readonly threadListSnoozedShelfExpanded?: boolean;
  readonly threadListWorkingShelfExpanded?: boolean;
  readonly projectGroupingEnabled?: boolean;
  readonly projectGroupingMode?: string;
  readonly collapsedProjectGroups?: ReadonlyArray<string>;
}

export interface BootSnapshotWorkspaceSelections {
  readonly threads?:
    | {
        readonly environmentId: string;
        readonly threadId: string;
        readonly key?: string | undefined;
      }
    | undefined;
  readonly pullRequests?:
    | {
        readonly environmentId: string;
        readonly projectId: string;
        readonly repository: string;
        readonly number: number;
        readonly host?: string | undefined;
        readonly key?: string | undefined;
      }
    | undefined;
  readonly issues?:
    | {
        readonly environmentId: string;
        readonly projectId: string;
        readonly tracker: string;
        readonly host?: string | undefined;
        readonly scope: string;
        readonly issueKey: string;
        readonly key?: string | undefined;
      }
    | undefined;
  readonly settings?: string | undefined;
  readonly settingsKey?: string | undefined;
  readonly threadsDraft?: { readonly key: string; readonly params: unknown } | undefined;
}

export interface BootSnapshotPreferences {
  readonly themeMode?: MobileThemeMode;
  readonly themeId?: MobileThemeId;
  readonly lightThemeId?: MobileThemeId;
  readonly darkThemeId?: MobileThemeId;
  readonly themeIds?: {
    readonly light?: MobileThemeId;
    readonly dark?: MobileThemeId;
  };
  readonly fontId?: MobileFontId;
  readonly monoFontId?: MobileMonoFontId;
  readonly baseFontSize?: number;
  readonly language?: string;
  readonly shelfPreferences?: BootSnapshotShelfPreferences;
  readonly threadRowLayout?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly workspaceSelections?: BootSnapshotWorkspaceSelections;
}

export interface BootSnapshotSyncCursor {
  readonly shellSequence?: number;
  readonly origin?: unknown;
  readonly knownProjectIdentities?: string;
  readonly knownConfigDigest?: string;
  readonly activeThreadId?: string;
  readonly threadSequence?: number;
  readonly threadSequences?: Readonly<Record<string, number>>;
}

export interface BootSnapshotHomeRowPreview {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectId?: string;
  readonly projectLabel?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly updatedAt?: string;
  readonly status?: string;
  readonly shelf?: string;
  readonly unread?: boolean;
  readonly pinned?: boolean;
  readonly branch?: string;
  readonly model?: string;
  readonly faviconDataUri?: string;
}

export interface BootSnapshotHomeFirstScreen {
  readonly filterKey?: string;
  readonly rows: ReadonlyArray<BootSnapshotHomeRowPreview>;
  /** Compact top-20 EnvironmentThreadShells for Frame-1 Home rendering before shell caches load. */
  readonly shells?: ReadonlyArray<unknown>;
  /** Referenced EnvironmentProjects for `shells` so favicons and project names render on Frame 1. */
  readonly projects?: ReadonlyArray<unknown>;
  /** Environments with settlement/snooze enabled when captured, for consistent Frame-1 shelves. */
  readonly settlementEnvironmentIds?: ReadonlyArray<string>;
  readonly shelfCounts?: Readonly<Record<string, number>>;
  readonly projectLabels?: Readonly<Record<string, string>>;
  readonly favicons?: Readonly<Record<string, string>>;
}

export interface BootSnapshotActiveThreadTailItem {
  readonly id: string;
  readonly kind: string;
  readonly text?: string;
  readonly createdAt?: string;
}

export interface BootSnapshotActiveThreadTail {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title?: string;
  readonly items?: ReadonlyArray<BootSnapshotActiveThreadTailItem>;
  /** Measured row heights keyed by `${threadId}@${Math.round(contentWidth)}`. */
  readonly measuredRowHeights?: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

export interface BootSnapshot {
  readonly preferences?: BootSnapshotPreferences;
  readonly syncCursors?: Readonly<Record<string, BootSnapshotSyncCursor>>;
  readonly lastConnectedRoutes?: Readonly<Record<string, string>>;
  readonly homeFirstScreen?: BootSnapshotHomeFirstScreen;
  readonly activeThreadTail?: BootSnapshotActiveThreadTail;
  readonly threadRowHeights?: ThreadRowHeightSnapshot;
  readonly hasQueuedOutbox?: boolean;
  readonly hasRelayEnvironments?: boolean;
}

/** Canonical height-cache key for `BootSnapshotActiveThreadTail.measuredRowHeights`. */
export function measuredRowHeightsKey(threadId: string, contentWidth: number): string {
  return `${threadId}@${Math.round(contentWidth)}`;
}

type BootSnapshotDatabaseProvider = () => SQLiteDatabase | null;

let databaseProvider: BootSnapshotDatabaseProvider | null = null;
let cacheLoaded = false;
let cachedSnapshot: BootSnapshot | null = null;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let appStateSubscription: { readonly remove: () => void } | null = null;

/** Registers the shared SQLite handle provider (called automatically by mobile-database.ts). */
export function setBootSnapshotDatabaseProvider(
  provider: BootSnapshotDatabaseProvider | null,
): void {
  databaseProvider = provider;
}

function getDatabaseSync(): SQLiteDatabase | null {
  if (databaseProvider !== null) return databaseProvider();
  // In React Native (Metro), require("./mobile-database") is synchronous and opens SQLite even
  // when boot-snapshot is read before persistence/layer initializes. Skip in Vitest unless a
  // test loads mobile-database (which registers its provider explicitly).
  const isVitest = typeof process !== "undefined" && Boolean(process.env?.VITEST);
  if (!isVitest) {
    try {
      const db = require("./mobile-database") as typeof import("./mobile-database");
      databaseProvider = db.getSharedMobileDatabaseSync;
      return databaseProvider();
    } catch {
      return null;
    }
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSnapshotPayload(raw: string): BootSnapshot | null {
  if (!raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? (parsed as BootSnapshot) : null;
  } catch {
    return null;
  }
}

function boundHomeFirstScreen(screen: BootSnapshotHomeFirstScreen): BootSnapshotHomeFirstScreen {
  const rows = screen.rows.slice(0, MAX_HOME_PREVIEW_ROWS).map((row) => {
    if (
      row.faviconDataUri !== undefined &&
      row.faviconDataUri.length > MAX_FAVICON_DATA_URI_CHARS
    ) {
      const { faviconDataUri: _omitted, ...rest } = row;
      return rest;
    }
    return row;
  });
  let favicons = screen.favicons;
  if (favicons) {
    const bounded: Record<string, string> = {};
    for (const [key, uri] of Object.entries(favicons)) {
      if (typeof uri === "string" && uri.length <= MAX_FAVICON_DATA_URI_CHARS) {
        bounded[key] = uri;
      }
    }
    favicons = bounded;
  }
  return {
    ...screen,
    rows,
    ...(screen.shells !== undefined
      ? { shells: screen.shells.slice(0, MAX_HOME_PREVIEW_ROWS) }
      : {}),
    ...(screen.projects !== undefined
      ? { projects: screen.projects.slice(0, MAX_HOME_PREVIEW_ROWS) }
      : {}),
    ...(favicons !== undefined ? { favicons } : {}),
  };
}

function boundThreadRowHeights(snapshot: ThreadRowHeightSnapshot): ThreadRowHeightSnapshot {
  return {
    version: 1,
    buckets: snapshot.buckets.slice(-MAX_THREAD_ROW_HEIGHT_BUCKETS).map((bucket) => ({
      key: bucket.key,
      heights: bucket.heights.slice(-MAX_THREAD_ROW_HEIGHTS_PER_BUCKET),
    })),
  };
}

function mergeSnapshots(current: BootSnapshot | null, patch: Partial<BootSnapshot>): BootSnapshot {
  const base = current ?? {};
  const nextPreferences =
    patch.preferences !== undefined
      ? {
          ...base.preferences,
          ...patch.preferences,
          ...(patch.preferences.shelfPreferences !== undefined
            ? {
                shelfPreferences: {
                  ...base.preferences?.shelfPreferences,
                  ...patch.preferences.shelfPreferences,
                },
              }
            : {}),
          ...(patch.preferences.themeIds !== undefined
            ? {
                themeIds: {
                  ...base.preferences?.themeIds,
                  ...patch.preferences.themeIds,
                },
              }
            : {}),
        }
      : base.preferences;
  const nextSyncCursors =
    patch.syncCursors !== undefined
      ? { ...base.syncCursors, ...patch.syncCursors }
      : base.syncCursors;
  const nextLastConnectedRoutes =
    patch.lastConnectedRoutes !== undefined
      ? { ...base.lastConnectedRoutes, ...patch.lastConnectedRoutes }
      : base.lastConnectedRoutes;
  const nextHomeFirstScreen =
    patch.homeFirstScreen !== undefined
      ? boundHomeFirstScreen(patch.homeFirstScreen)
      : base.homeFirstScreen;
  const nextActiveThreadTail =
    patch.activeThreadTail !== undefined
      ? patch.activeThreadTail.measuredRowHeights === undefined &&
        base.activeThreadTail?.threadId === patch.activeThreadTail.threadId &&
        base.activeThreadTail?.environmentId === patch.activeThreadTail.environmentId &&
        base.activeThreadTail?.measuredRowHeights !== undefined
        ? {
            ...patch.activeThreadTail,
            measuredRowHeights: base.activeThreadTail.measuredRowHeights,
          }
        : patch.activeThreadTail
      : base.activeThreadTail;
  const nextThreadRowHeights =
    patch.threadRowHeights !== undefined
      ? boundThreadRowHeights(patch.threadRowHeights)
      : base.threadRowHeights;

  return {
    ...base,
    ...patch,
    ...(nextPreferences !== undefined ? { preferences: nextPreferences } : {}),
    ...(nextSyncCursors !== undefined ? { syncCursors: nextSyncCursors } : {}),
    ...(nextLastConnectedRoutes !== undefined
      ? { lastConnectedRoutes: nextLastConnectedRoutes }
      : {}),
    ...(nextHomeFirstScreen !== undefined ? { homeFirstScreen: nextHomeFirstScreen } : {}),
    ...(nextActiveThreadTail !== undefined ? { activeThreadTail: nextActiveThreadTail } : {}),
    ...(nextThreadRowHeights !== undefined ? { threadRowHeights: nextThreadRowHeights } : {}),
  };
}

export interface BootSnapshotAppStateLike {
  readonly addEventListener: (
    type: "change",
    listener: (state: string) => void,
  ) => { readonly remove: () => void };
}

/** Attaches a synchronous background flush listener to an AppState-like event emitter. */
export function installBootSnapshotAppStateFlush(appState: BootSnapshotAppStateLike): () => void {
  appStateSubscription?.remove();
  const subscription = appState.addEventListener("change", (state) => {
    if (state === "background" || state === "inactive") {
      flushThreadRowHeightPersistence();
      flushBootSnapshotSync();
    }
  });
  appStateSubscription = subscription;
  return () => {
    subscription.remove();
    if (appStateSubscription === subscription) {
      appStateSubscription = null;
    }
  };
}

function writeSnapshotSync(snapshot: BootSnapshot): boolean {
  const database = getDatabaseSync();
  if (!database || typeof database.runSync !== "function") return false;
  try {
    database.runSync(
      `INSERT INTO client_boot_snapshot (singleton, schema_version, payload, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT (singleton) DO UPDATE SET
         schema_version = excluded.schema_version,
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
      BOOT_SNAPSHOT_SCHEMA_VERSION,
      JSON.stringify(snapshot),
      Date.now(),
    );
    return true;
  } catch {
    // Boot snapshot persistence is best-effort; caller keeps `dirty` true for retry.
    return false;
  }
}

/**
 * Reads the persisted boot snapshot synchronously on first call, parses JSON without Effect
 * Schema overhead, and caches it in memory for the lifetime of the process. Fails safe to null
 * on schema mismatch, corrupt JSON, or unavailable SQLite.
 */
export function readBootSnapshotSync(): BootSnapshot | null {
  if (cacheLoaded) return cachedSnapshot;
  const database = getDatabaseSync();
  if (!database || typeof database.getFirstSync !== "function") {
    return null;
  }
  cacheLoaded = true;
  try {
    const row = database.getFirstSync<{
      readonly schema_version: number;
      readonly payload: string;
    }>(
      `SELECT schema_version, payload
       FROM client_boot_snapshot
       WHERE singleton = 1`,
    );
    if (!row || row.schema_version !== BOOT_SNAPSHOT_SCHEMA_VERSION) {
      cachedSnapshot = null;
      return null;
    }
    cachedSnapshot = parseSnapshotPayload(row.payload);
    return cachedSnapshot;
  } catch {
    cachedSnapshot = null;
    return null;
  }
}

/**
 * Flushes any pending boot-snapshot writes synchronously to SQLite. Called automatically when
 * AppState transitions to background/inactive.
 */
export function flushBootSnapshotSync(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!dirty) return;
  if (cachedSnapshot === null) {
    dirty = false;
    return;
  }
  if (writeSnapshotSync(cachedSnapshot)) {
    dirty = false;
  }
}

/**
 * Merges a partial patch into the in-memory boot snapshot, schedules a debounced write, and
 * ensures a synchronous flush runs if the app backgrounds before the debounce fires.
 */
export function updateBootSnapshot(patch: Partial<BootSnapshot>): void {
  const current = cacheLoaded ? cachedSnapshot : readBootSnapshotSync();
  cacheLoaded = true;
  cachedSnapshot = mergeSnapshots(current, patch);
  dirty = true;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushBootSnapshotSync();
  }, WRITE_DEBOUNCE_MS);
}

function hasEnvironmentIdField(value: unknown, environmentId: string): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "environmentId" in value &&
    (value as { readonly environmentId?: unknown }).environmentId === environmentId
  );
}

function scrubHomeFirstScreenForEnvironment(
  homeFirstScreen: BootSnapshotHomeFirstScreen,
  environmentId: string,
): { readonly changed: boolean; readonly next: BootSnapshotHomeFirstScreen | undefined } {
  const nextRows = homeFirstScreen.rows.filter((row) => row.environmentId !== environmentId);
  const nextShells = homeFirstScreen.shells?.filter(
    (shell) => !hasEnvironmentIdField(shell, environmentId),
  );
  const nextProjects = homeFirstScreen.projects?.filter(
    (project) => !hasEnvironmentIdField(project, environmentId),
  );
  const nextSettlementEnvironmentIds = homeFirstScreen.settlementEnvironmentIds?.filter(
    (id) => id !== environmentId,
  );
  const changed =
    nextRows.length !== homeFirstScreen.rows.length ||
    (nextShells !== undefined && nextShells.length !== (homeFirstScreen.shells?.length ?? 0)) ||
    (nextProjects !== undefined &&
      nextProjects.length !== (homeFirstScreen.projects?.length ?? 0)) ||
    (nextSettlementEnvironmentIds !== undefined &&
      nextSettlementEnvironmentIds.length !==
        (homeFirstScreen.settlementEnvironmentIds?.length ?? 0));
  if (!changed) return { changed: false, next: homeFirstScreen };
  if (nextRows.length === 0 && (nextShells === undefined || nextShells.length === 0)) {
    return { changed: true, next: undefined };
  }
  const { shelfCounts: _staleShelfCounts, ...rest } = homeFirstScreen;
  return {
    changed: true,
    next: {
      ...rest,
      rows: nextRows,
      ...(nextShells !== undefined ? { shells: nextShells } : {}),
      ...(nextProjects !== undefined ? { projects: nextProjects } : {}),
      ...(nextSettlementEnvironmentIds !== undefined
        ? { settlementEnvironmentIds: nextSettlementEnvironmentIds }
        : {}),
    },
  };
}

function scrubWorkspaceSelectionsForEnvironment(
  selections: BootSnapshotWorkspaceSelections,
  environmentId: string,
): { readonly changed: boolean; readonly next: BootSnapshotWorkspaceSelections | undefined } {
  let changed = false;
  const next: {
    threads?: BootSnapshotWorkspaceSelections["threads"];
    pullRequests?: BootSnapshotWorkspaceSelections["pullRequests"];
    issues?: BootSnapshotWorkspaceSelections["issues"];
    settings?: BootSnapshotWorkspaceSelections["settings"];
    settingsKey?: BootSnapshotWorkspaceSelections["settingsKey"];
    threadsDraft?: BootSnapshotWorkspaceSelections["threadsDraft"];
  } = { ...selections };
  if (next.threads?.environmentId === environmentId) {
    delete next.threads;
    changed = true;
  }
  if (next.pullRequests?.environmentId === environmentId) {
    delete next.pullRequests;
    changed = true;
  }
  if (next.issues?.environmentId === environmentId) {
    delete next.issues;
    changed = true;
  }
  const draftParams = next.threadsDraft?.params;
  if (draftParams !== null && typeof draftParams === "object") {
    const firstString = (value: unknown): string | undefined =>
      typeof value === "string"
        ? value
        : Array.isArray(value) && typeof value[0] === "string"
          ? value[0]
          : undefined;
    const record = draftParams as {
      readonly environmentId?: unknown;
      readonly draft?: { readonly draftId?: unknown; readonly environmentId?: unknown } | null;
    };
    const draftEnvId =
      record.draft !== null && typeof record.draft === "object"
        ? ((firstString(record.draft.draftId) !== undefined
            ? resolveComposerDraftEnvironment(firstString(record.draft.draftId)!)
            : undefined) ??
          firstString(record.draft.environmentId) ??
          firstString(record.environmentId))
        : firstString(record.environmentId);
    if (draftEnvId === environmentId) {
      delete next.threadsDraft;
      changed = true;
    }
  }
  return { changed, next: Object.keys(next).length > 0 ? next : undefined };
}

/**
 * Removes all persisted boot-snapshot data (sync cursors, route memory, Home preview rows,
 * active thread tail, and workspace selections) owned by one environment and flushes to SQLite.
 */
export function clearBootSnapshotEnvironment(environmentId: string): void {
  const current = cacheLoaded ? cachedSnapshot : readBootSnapshotSync();
  if (current === null) return;
  const hasCursor = current.syncCursors !== undefined && environmentId in current.syncCursors;
  const hasRoute =
    current.lastConnectedRoutes !== undefined && environmentId in current.lastConnectedRoutes;
  const homeScrub =
    current.homeFirstScreen !== undefined
      ? scrubHomeFirstScreenForEnvironment(current.homeFirstScreen, environmentId)
      : { changed: false, next: undefined };
  const hasActiveTail = current.activeThreadTail?.environmentId === environmentId;
  const selectionScrub =
    current.preferences?.workspaceSelections !== undefined
      ? scrubWorkspaceSelectionsForEnvironment(
          current.preferences.workspaceSelections,
          environmentId,
        )
      : { changed: false, next: undefined };
  if (!hasCursor && !hasRoute && !homeScrub.changed && !hasActiveTail && !selectionScrub.changed) {
    return;
  }
  const nextSyncCursors = hasCursor ? { ...current.syncCursors } : undefined;
  if (nextSyncCursors) delete nextSyncCursors[environmentId];
  const nextRoutes = hasRoute ? { ...current.lastConnectedRoutes } : undefined;
  if (nextRoutes) delete nextRoutes[environmentId];
  const {
    homeFirstScreen: _prevHome,
    activeThreadTail: _prevTail,
    preferences: prevPrefs,
    ...restCurrent
  } = current;
  const nextPreferences =
    selectionScrub.changed && prevPrefs !== undefined
      ? (() => {
          const { workspaceSelections: _prevSelections, ...restPrefs } = prevPrefs;
          const merged = {
            ...restPrefs,
            ...(selectionScrub.next !== undefined
              ? { workspaceSelections: selectionScrub.next }
              : {}),
          };
          return Object.keys(merged).length > 0 ? merged : undefined;
        })()
      : prevPrefs;
  cacheLoaded = true;
  cachedSnapshot = {
    ...restCurrent,
    ...(nextPreferences !== undefined ? { preferences: nextPreferences } : {}),
    ...(nextSyncCursors !== undefined ? { syncCursors: nextSyncCursors } : {}),
    ...(nextRoutes !== undefined ? { lastConnectedRoutes: nextRoutes } : {}),
    ...(homeScrub.next !== undefined ? { homeFirstScreen: homeScrub.next } : {}),
    ...(!hasActiveTail && current.activeThreadTail !== undefined
      ? { activeThreadTail: current.activeThreadTail }
      : {}),
  };
  dirty = true;
  // Flush synchronously so killing the app right after removing an environment leaves no stale rows.
  flushBootSnapshotSync();
}

/** Clears the boot snapshot both in memory and in SQLite. */
export function clearBootSnapshot(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  cacheLoaded = true;
  cachedSnapshot = null;
  dirty = false;
  const database = getDatabaseSync();
  if (!database) return;
  try {
    if (typeof database.runSync === "function") {
      database.runSync("DELETE FROM client_boot_snapshot WHERE singleton = 1");
    } else if (typeof database.runAsync === "function") {
      void database
        .runAsync("DELETE FROM client_boot_snapshot WHERE singleton = 1")
        .catch(() => {});
    }
  } catch {
    // Best-effort clear.
  }
}

/** Resets in-memory boot snapshot cache and timers for isolated unit tests. */
export function resetBootSnapshotMemoryCacheForTests(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  appStateSubscription?.remove();
  appStateSubscription = null;
  cacheLoaded = false;
  cachedSnapshot = null;
  dirty = false;
}
