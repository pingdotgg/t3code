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

type BootSnapshotLoadState = "unloaded" | "read-failed" | "loaded";
type PendingBootSnapshotOp =
  | { readonly kind: "patch"; readonly patch: Partial<BootSnapshot> }
  | { readonly kind: "clearEnv"; readonly environmentId: string };

let databaseProvider: BootSnapshotDatabaseProvider | null = null;
let loadState: BootSnapshotLoadState = "unloaded";
let cachedSnapshot: BootSnapshot | null = null;
let pendingOps: PendingBootSnapshotOp[] = [];
let pendingClear = false;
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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function sanitizeStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const out: Record<string, string> = {};
  let hasAny = false;
  for (const [key, entry] of Object.entries(value)) {
    if (key.length > 0 && typeof entry === "string") {
      out[key] = entry;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function sanitizeNumberRecord(value: unknown): Record<string, number> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const out: Record<string, number> = {};
  let hasAny = false;
  for (const [key, entry] of Object.entries(value)) {
    if (key.length > 0 && typeof entry === "number" && Number.isFinite(entry)) {
      out[key] = entry;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function sanitizeWorkspaceSelections(value: unknown): BootSnapshotWorkspaceSelections | undefined {
  if (!isPlainRecord(value)) return undefined;
  const out: {
    threads?: BootSnapshotWorkspaceSelections["threads"];
    pullRequests?: BootSnapshotWorkspaceSelections["pullRequests"];
    issues?: BootSnapshotWorkspaceSelections["issues"];
    settings?: string;
    settingsKey?: string;
    threadsDraft?: { readonly key: string; readonly params: unknown };
  } = {};
  if (
    isPlainRecord(value.threads) &&
    isNonEmptyString(value.threads.environmentId) &&
    isNonEmptyString(value.threads.threadId)
  ) {
    out.threads = {
      environmentId: value.threads.environmentId,
      threadId: value.threads.threadId,
      ...(typeof value.threads.key === "string" ? { key: value.threads.key } : {}),
    };
  }
  if (
    isPlainRecord(value.pullRequests) &&
    isNonEmptyString(value.pullRequests.environmentId) &&
    isNonEmptyString(value.pullRequests.projectId) &&
    isNonEmptyString(value.pullRequests.repository) &&
    typeof value.pullRequests.number === "number" &&
    Number.isFinite(value.pullRequests.number)
  ) {
    out.pullRequests = {
      environmentId: value.pullRequests.environmentId,
      projectId: value.pullRequests.projectId,
      repository: value.pullRequests.repository,
      number: value.pullRequests.number,
      ...(typeof value.pullRequests.host === "string" ? { host: value.pullRequests.host } : {}),
      ...(typeof value.pullRequests.key === "string" ? { key: value.pullRequests.key } : {}),
    };
  }
  if (
    isPlainRecord(value.issues) &&
    isNonEmptyString(value.issues.environmentId) &&
    isNonEmptyString(value.issues.projectId) &&
    isNonEmptyString(value.issues.tracker) &&
    isNonEmptyString(value.issues.scope) &&
    isNonEmptyString(value.issues.issueKey)
  ) {
    out.issues = {
      environmentId: value.issues.environmentId,
      projectId: value.issues.projectId,
      tracker: value.issues.tracker,
      scope: value.issues.scope,
      issueKey: value.issues.issueKey,
      ...(typeof value.issues.host === "string" ? { host: value.issues.host } : {}),
      ...(typeof value.issues.key === "string" ? { key: value.issues.key } : {}),
    };
  }
  if (typeof value.settings === "string") {
    out.settings = value.settings;
  }
  if (typeof value.settingsKey === "string") {
    out.settingsKey = value.settingsKey;
  }
  if (isPlainRecord(value.threadsDraft) && isNonEmptyString(value.threadsDraft.key)) {
    out.threadsDraft = {
      key: value.threadsDraft.key,
      params: value.threadsDraft.params,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizePreferences(value: unknown): BootSnapshotPreferences | undefined {
  if (!isPlainRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of [
    "themeMode",
    "themeId",
    "lightThemeId",
    "darkThemeId",
    "fontId",
    "monoFontId",
    "language",
  ] as const) {
    if (typeof value[key] === "string") out[key] = value[key];
  }
  if (typeof value.baseFontSize === "number" && Number.isFinite(value.baseFontSize)) {
    out.baseFontSize = value.baseFontSize;
  }
  if (isPlainRecord(value.themeIds)) {
    const themeIds: Record<string, string> = {};
    if (typeof value.themeIds.light === "string") themeIds.light = value.themeIds.light;
    if (typeof value.themeIds.dark === "string") themeIds.dark = value.themeIds.dark;
    if (Object.keys(themeIds).length > 0) out.themeIds = themeIds;
  }
  if (isPlainRecord(value.shelfPreferences)) {
    const sp: Record<string, unknown> = {};
    for (const key of [
      "workingShelfEnabled",
      "threadListSettledShelfExpanded",
      "threadListSnoozedShelfExpanded",
      "threadListWorkingShelfExpanded",
      "projectGroupingEnabled",
    ] as const) {
      if (typeof value.shelfPreferences[key] === "boolean") sp[key] = value.shelfPreferences[key];
    }
    if (typeof value.shelfPreferences.projectGroupingMode === "string") {
      sp.projectGroupingMode = value.shelfPreferences.projectGroupingMode;
    }
    if (Array.isArray(value.shelfPreferences.collapsedProjectGroups)) {
      sp.collapsedProjectGroups = value.shelfPreferences.collapsedProjectGroups.filter(
        (entry): entry is string => typeof entry === "string",
      );
    }
    if (Object.keys(sp).length > 0) out.shelfPreferences = sp;
  }
  if (isPlainRecord(value.threadRowLayout)) {
    const layout: Record<string, string[]> = {};
    let hasAny = false;
    for (const [key, entry] of Object.entries(value.threadRowLayout)) {
      if (Array.isArray(entry)) {
        layout[key] = entry.filter((item): item is string => typeof item === "string");
        hasAny = true;
      }
    }
    if (hasAny) out.threadRowLayout = layout;
  }
  const workspaceSelections = sanitizeWorkspaceSelections(value.workspaceSelections);
  if (workspaceSelections !== undefined) out.workspaceSelections = workspaceSelections;
  return Object.keys(out).length > 0 ? (out as BootSnapshotPreferences) : undefined;
}

function sanitizeSyncCursors(
  value: unknown,
): Readonly<Record<string, BootSnapshotSyncCursor>> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const out: Record<string, BootSnapshotSyncCursor> = {};
  let hasAny = false;
  for (const [envId, rawCursor] of Object.entries(value)) {
    if (!envId || !isPlainRecord(rawCursor)) continue;
    const cursor: Record<string, unknown> = {};
    if (typeof rawCursor.shellSequence === "number" && Number.isInteger(rawCursor.shellSequence)) {
      cursor.shellSequence = rawCursor.shellSequence;
    }
    if (rawCursor.origin !== undefined && isPlainRecord(rawCursor.origin)) {
      cursor.origin = rawCursor.origin;
    }
    if (typeof rawCursor.knownProjectIdentities === "string") {
      cursor.knownProjectIdentities = rawCursor.knownProjectIdentities;
    }
    if (isNonEmptyString(rawCursor.knownConfigDigest)) {
      cursor.knownConfigDigest = rawCursor.knownConfigDigest;
    }
    if (isNonEmptyString(rawCursor.activeThreadId)) {
      cursor.activeThreadId = rawCursor.activeThreadId;
    }
    if (
      typeof rawCursor.threadSequence === "number" &&
      Number.isInteger(rawCursor.threadSequence)
    ) {
      cursor.threadSequence = rawCursor.threadSequence;
    }
    if (isPlainRecord(rawCursor.threadSequences)) {
      const seqs: Record<string, number> = {};
      let hasSeq = false;
      for (const [threadId, seq] of Object.entries(rawCursor.threadSequences)) {
        if (threadId.length > 0 && typeof seq === "number" && Number.isInteger(seq)) {
          seqs[threadId] = seq;
          hasSeq = true;
        }
      }
      if (hasSeq) cursor.threadSequences = seqs;
    }
    if (Object.keys(cursor).length > 0) {
      out[envId] = cursor as BootSnapshotSyncCursor;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function sanitizeHomeFirstScreen(value: unknown): BootSnapshotHomeFirstScreen | undefined {
  if (!isPlainRecord(value) || !Array.isArray(value.rows)) return undefined;
  const rows: BootSnapshotHomeRowPreview[] = [];
  for (const rawRow of value.rows) {
    if (
      !isPlainRecord(rawRow) ||
      !isNonEmptyString(rawRow.environmentId) ||
      !isNonEmptyString(rawRow.threadId) ||
      typeof rawRow.title !== "string"
    ) {
      continue;
    }
    rows.push(rawRow as unknown as BootSnapshotHomeRowPreview);
  }
  const shelfCounts = sanitizeNumberRecord(value.shelfCounts);
  const projectLabels = sanitizeStringRecord(value.projectLabels);
  const favicons = sanitizeStringRecord(value.favicons);
  const settlementEnvironmentIds = Array.isArray(value.settlementEnvironmentIds)
    ? value.settlementEnvironmentIds.filter((entry): entry is string => isNonEmptyString(entry))
    : undefined;
  return {
    rows,
    ...(typeof value.filterKey === "string" ? { filterKey: value.filterKey } : {}),
    ...(Array.isArray(value.shells) ? { shells: value.shells } : {}),
    ...(Array.isArray(value.projects) ? { projects: value.projects } : {}),
    ...(settlementEnvironmentIds !== undefined ? { settlementEnvironmentIds } : {}),
    ...(shelfCounts !== undefined ? { shelfCounts } : {}),
    ...(projectLabels !== undefined ? { projectLabels } : {}),
    ...(favicons !== undefined ? { favicons } : {}),
  };
}

function sanitizeActiveThreadTail(value: unknown): BootSnapshotActiveThreadTail | undefined {
  if (
    !isPlainRecord(value) ||
    !isNonEmptyString(value.environmentId) ||
    !isNonEmptyString(value.threadId)
  ) {
    return undefined;
  }
  const out: Record<string, unknown> = {
    environmentId: value.environmentId,
    threadId: value.threadId,
  };
  if (typeof value.title === "string") out.title = value.title;
  if (Array.isArray(value.items)) {
    out.items = value.items.filter(
      (item): item is BootSnapshotActiveThreadTailItem =>
        isPlainRecord(item) && isNonEmptyString(item.id) && isNonEmptyString(item.kind),
    );
  }
  if (isPlainRecord(value.measuredRowHeights)) {
    const measured: Record<string, Record<string, number>> = {};
    let hasAny = false;
    for (const [bucketKey, bucketValue] of Object.entries(value.measuredRowHeights)) {
      const sanitizedBucket = sanitizeNumberRecord(bucketValue);
      if (bucketKey.length > 0 && sanitizedBucket !== undefined) {
        measured[bucketKey] = sanitizedBucket;
        hasAny = true;
      }
    }
    if (hasAny) out.measuredRowHeights = measured;
  }
  return out as unknown as BootSnapshotActiveThreadTail;
}

function sanitizeThreadRowHeights(value: unknown): ThreadRowHeightSnapshot | undefined {
  if (!isPlainRecord(value) || value.version !== 1 || !Array.isArray(value.buckets)) {
    return undefined;
  }
  const buckets: Array<{
    readonly key: string;
    readonly heights: ReadonlyArray<readonly [string, number]>;
  }> = [];
  for (const bucket of value.buckets) {
    if (!isPlainRecord(bucket) || !isNonEmptyString(bucket.key) || !Array.isArray(bucket.heights)) {
      continue;
    }
    const heights = bucket.heights.filter(
      (entry): entry is readonly [string, number] =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "number" &&
        Number.isFinite(entry[1]),
    );
    buckets.push({ key: bucket.key, heights });
  }
  return { version: 1, buckets };
}

function sanitizeBootSnapshot(raw: Record<string, unknown>): BootSnapshot {
  const preferences = sanitizePreferences(raw.preferences);
  const syncCursors = sanitizeSyncCursors(raw.syncCursors);
  const lastConnectedRoutes = sanitizeStringRecord(raw.lastConnectedRoutes);
  const homeFirstScreen = sanitizeHomeFirstScreen(raw.homeFirstScreen);
  const activeThreadTail = sanitizeActiveThreadTail(raw.activeThreadTail);
  const threadRowHeights = sanitizeThreadRowHeights(raw.threadRowHeights);
  return {
    ...(preferences !== undefined ? { preferences } : {}),
    ...(syncCursors !== undefined ? { syncCursors } : {}),
    ...(lastConnectedRoutes !== undefined ? { lastConnectedRoutes } : {}),
    ...(homeFirstScreen !== undefined ? { homeFirstScreen } : {}),
    ...(activeThreadTail !== undefined ? { activeThreadTail } : {}),
    ...(threadRowHeights !== undefined ? { threadRowHeights } : {}),
    ...(typeof raw.hasQueuedOutbox === "boolean" ? { hasQueuedOutbox: raw.hasQueuedOutbox } : {}),
    ...(typeof raw.hasRelayEnvironments === "boolean"
      ? { hasRelayEnvironments: raw.hasRelayEnvironments }
      : {}),
  };
}

function parseSnapshotPayload(raw: string): BootSnapshot | null {
  if (!raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? sanitizeBootSnapshot(parsed) : null;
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

function applyEnvironmentScrub(
  current: BootSnapshot | null,
  environmentId: string,
): { readonly changed: boolean; readonly next: BootSnapshot | null } {
  if (current === null) return { changed: false, next: null };
  const hasCursor = isPlainRecord(current.syncCursors) && environmentId in current.syncCursors;
  const hasRoute =
    isPlainRecord(current.lastConnectedRoutes) && environmentId in current.lastConnectedRoutes;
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
    return { changed: false, next: current };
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
  return {
    changed: true,
    next: {
      ...restCurrent,
      ...(nextPreferences !== undefined ? { preferences: nextPreferences } : {}),
      ...(nextSyncCursors !== undefined ? { syncCursors: nextSyncCursors } : {}),
      ...(nextRoutes !== undefined ? { lastConnectedRoutes: nextRoutes } : {}),
      ...(homeScrub.next !== undefined ? { homeFirstScreen: homeScrub.next } : {}),
      ...(!hasActiveTail && current.activeThreadTail !== undefined
        ? { activeThreadTail: current.activeThreadTail }
        : {}),
    },
  };
}

function replayPendingOps(base: BootSnapshot | null): BootSnapshot | null {
  let next = base;
  for (const op of pendingOps) {
    if (op.kind === "patch") {
      next = mergeSnapshots(next, op.patch);
    } else {
      next = applyEnvironmentScrub(next, op.environmentId).next;
    }
  }
  return next;
}

function tryLoadFromDisk(): boolean {
  if (loadState === "loaded") return true;
  const database = getDatabaseSync();
  if (!database || typeof database.getFirstSync !== "function") {
    loadState = "read-failed";
    return false;
  }
  try {
    const row = database.getFirstSync<{
      readonly schema_version: number;
      readonly payload: string;
    }>(
      `SELECT schema_version, payload
       FROM client_boot_snapshot
       WHERE singleton = 1`,
    );
    const diskSnapshot =
      row && row.schema_version === BOOT_SNAPSHOT_SCHEMA_VERSION
        ? parseSnapshotPayload(row.payload)
        : null;
    cachedSnapshot = pendingOps.length > 0 ? replayPendingOps(diskSnapshot) : diskSnapshot;
    pendingOps = [];
    loadState = "loaded";
    return true;
  } catch {
    loadState = "read-failed";
    return false;
  }
}

function recordPendingPatch(patch: Partial<BootSnapshot>): void {
  const last = pendingOps.at(-1);
  if (last?.kind === "patch") {
    pendingOps[pendingOps.length - 1] = {
      kind: "patch",
      patch: mergeSnapshots(last.patch, patch),
    };
  } else {
    pendingOps.push({ kind: "patch", patch });
  }
}

/**
 * Reads the persisted boot snapshot synchronously on first call, validates persisted fields without
 * Effect Schema overhead, and caches it in memory for the lifetime of the process. Retries disk
 * reads if an earlier SQLite read failed so partial updates never clobber a recoverable row.
 */
export function readBootSnapshotSync(): BootSnapshot | null {
  tryLoadFromDisk();
  return cachedSnapshot;
}

function deleteSnapshotSync(): boolean {
  const database = getDatabaseSync();
  if (!database || typeof database.runSync !== "function") return false;
  try {
    database.runSync("DELETE FROM client_boot_snapshot WHERE singleton = 1");
    return true;
  } catch {
    return false;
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
  if (!dirty && !pendingClear) return;
  if (pendingClear) {
    if (!deleteSnapshotSync()) {
      return;
    }
    pendingClear = false;
    if (cachedSnapshot === null) {
      dirty = false;
      return;
    }
  }
  // Never overwrite an unreadable SQLite row with a partial in-memory patch; retry once readable.
  if (loadState !== "loaded" && !tryLoadFromDisk()) {
    return;
  }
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
  const loaded = tryLoadFromDisk();
  if (!loaded) {
    recordPendingPatch(patch);
  }
  cachedSnapshot = mergeSnapshots(cachedSnapshot, patch);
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
  const loaded = tryLoadFromDisk();
  if (!loaded) {
    pendingOps.push({ kind: "clearEnv", environmentId });
    cachedSnapshot = applyEnvironmentScrub(cachedSnapshot, environmentId).next;
    dirty = true;
    return;
  }
  const scrub = applyEnvironmentScrub(cachedSnapshot, environmentId);
  if (!scrub.changed) {
    // Retry any previously failed disk scrub even when memory already dropped the environment.
    if (dirty) {
      flushBootSnapshotSync();
    }
    return;
  }
  cachedSnapshot = scrub.next;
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
  loadState = "loaded";
  cachedSnapshot = null;
  pendingOps = [];
  if (deleteSnapshotSync()) {
    pendingClear = false;
    dirty = false;
    return;
  }
  pendingClear = true;
  dirty = true;
}

/** Resets in-memory boot snapshot cache and timers for isolated unit tests. */
export function resetBootSnapshotMemoryCacheForTests(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  appStateSubscription?.remove();
  appStateSubscription = null;
  loadState = "unloaded";
  cachedSnapshot = null;
  pendingOps = [];
  pendingClear = false;
  dirty = false;
}
