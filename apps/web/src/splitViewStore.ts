import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Hex from "effect/encoding/Hex";
import { create } from "zustand";

import { useClosedViewStore } from "./closedViewStore";
import {
  isPaneHistoryEntry,
  paneTargetFallbackTitle,
  paneTargetKey,
  paneTargetToHref,
  type PaneHistoryEntry,
  type PaneTarget,
} from "./components/split/paneTargets";
import {
  announceSplitOtherPanesClosed,
  announceSplitPaneClosed,
  announceSplitPaneFocused,
  announceSplitPaneMaximized,
  announceSplitPaneMoved,
  announceSplitPaneOpened,
  announceSplitPaneReplaced,
  announceSplitPaneRestored,
  announceSplitPanesBalanced,
  announceSplitPanesSwapped,
} from "./lib/accessibilityAnnouncements";
import { createMemoryStorage, resolveStorage, type StateStorage } from "./lib/storage";

let fallbackIdCounter = 0;
function nextSplitId(): string {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Hex.encode(bytes);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  fallbackIdCounter += 1;
  return `pane-${Date.now()}-${fallbackIdCounter}`;
}

export type { PaneHistoryEntry, PaneTarget } from "./components/split/paneTargets";

export const MAX_TOTAL_PANES = 4;
export const MAX_ROWS_PER_COLUMN = 2;
export const MAX_PANE_HISTORY_ENTRIES = 50;
export const MIN_PANE_RATIO = 0.15;
const MIN_PANE_WIDTH_PX = 340;
export const MIN_PANE_HEIGHT_PX = 280;
const MIN_PRIMARY_WIDTH_PX = 420;
export const MIN_CODE_WITH_RIGHT_PANEL_WIDTH_PX = 760;

export const SPLIT_VIEW_V1_STORAGE_KEY = "t3code:split-view:v1";
const SPLIT_VIEW_V1_MIGRATED_MARKER = "trucode:split-view:v1-migrated";
const SPLIT_VIEW_V2_STORAGE_PREFIX = "trucode:split-view:v2";
const WINDOW_SLOT_SESSION_KEY = "trucode:window-slot-id";

export interface WorkspacePane {
  readonly id: string;
  readonly history: ReadonlyArray<PaneHistoryEntry>;
  readonly historyIndex: number;
}

export interface SplitColumn {
  readonly id: string;
  readonly panes: ReadonlyArray<WorkspacePane>;
  /** Row shares within this column (length === panes.length, sum = 1; empty => even). */
  readonly rowRatios: ReadonlyArray<number>;
}

export type SplitDropPosition = "left" | "right" | "top" | "bottom" | "center";

export interface ClosedSplitPaneSnapshot {
  readonly target: PaneTarget;
  readonly history: ReadonlyArray<PaneHistoryEntry>;
  readonly historyIndex: number;
  readonly columnIndex: number;
  readonly rowIndex: number;
}

export interface SplitViewStateV2 {
  readonly columns: ReadonlyArray<SplitColumn>;
  /** Column shares (length === columns.length, sum = 1; empty => even). */
  readonly columnRatios: ReadonlyArray<number>;
  readonly focusedPaneId: string;
  /** Non-null hides sibling panes cleanly without dropping them from `columns`. */
  readonly maximizedPaneId: string | null;
  /** Tracks which pane currently owns the single allowed live noVNC stream. */
  readonly activeNoVncPaneId: string | null;
  /** True for panes hydrated from storage so cold-start pruning never drops freshly opened panes. */
  readonly hydratedFromStorage: boolean;

  readonly syncFromRoute: (target: PaneTarget) => void;
  readonly focusPane: (paneId: string, options?: { readonly announce?: boolean }) => void;
  readonly focusDirection: (dir: "left" | "right" | "up" | "down") => void;
  readonly navigatePane: (paneId: string, target: PaneTarget) => void;
  readonly navigateFocused: (target: PaneTarget) => void;
  readonly openBeside: (
    target: PaneTarget,
    options?: {
      readonly anchorPaneId?: string;
      readonly position?: SplitDropPosition;
      readonly title?: string;
    },
  ) => void;
  readonly movePane: (
    sourcePaneId: string,
    targetPaneId: string,
    position: SplitDropPosition,
  ) => void;
  readonly movePaneToEdge: (sourcePaneId: string, side: "left" | "right") => void;
  readonly swapWithPrimary: (paneId: string) => void;
  readonly shiftFocusedPane: (dir: "left" | "right") => void;
  readonly goBack: (paneId?: string) => boolean;
  readonly goForward: (paneId?: string) => boolean;
  readonly closePane: (
    paneId: string,
    options?: { readonly recordClosed?: boolean; readonly announce?: boolean },
  ) => void;
  readonly restoreClosedPane: (snapshot: ClosedSplitPaneSnapshot) => void;
  readonly closeOtherPanes: (keepPaneId: string) => void;
  readonly toggleMaximize: (paneId?: string) => void;
  readonly setColumnRatios: (ratios: ReadonlyArray<number>) => void;
  readonly setRowRatios: (columnId: string, ratios: ReadonlyArray<number>) => void;
  readonly balanceAll: () => void;
  readonly claimNoVncStream: (paneId: string | null) => void;
  readonly setScrollTop: (paneId: string, scrollTop: number) => void;
}

interface PersistedSplitViewV2 {
  readonly version: 2;
  readonly columns: ReadonlyArray<SplitColumn>;
  readonly columnRatios: ReadonlyArray<number>;
  readonly focusedPaneId: string;
}

function makeHistoryEntry(target: PaneTarget): PaneHistoryEntry {
  return { target, visitedAt: Date.now() };
}

function createPane(target: PaneTarget): WorkspacePane {
  return {
    id: nextSplitId(),
    history: [makeHistoryEntry(target)],
    historyIndex: 0,
  };
}

function createColumn(
  panes: ReadonlyArray<WorkspacePane>,
  rowRatios: ReadonlyArray<number> = [],
): SplitColumn {
  return {
    id: nextSplitId(),
    panes,
    rowRatios,
  };
}

function paneCurrentEntry(pane: WorkspacePane): PaneHistoryEntry | null {
  return pane.history[pane.historyIndex] ?? pane.history.at(-1) ?? null;
}

export function paneCurrentTarget(pane: WorkspacePane): PaneTarget | null {
  return paneCurrentEntry(pane)?.target ?? null;
}

export function flattenSplitPanes(columns: ReadonlyArray<SplitColumn>): WorkspacePane[] {
  const panes: WorkspacePane[] = [];
  for (const column of columns) {
    for (const pane of column.panes) {
      panes.push(pane);
    }
  }
  return panes;
}

export function countSplitPanes(columns: ReadonlyArray<SplitColumn>): number {
  let count = 0;
  for (const column of columns) count += column.panes.length;
  return count;
}

export function findPaneLocation(
  columns: ReadonlyArray<SplitColumn>,
  paneId: string,
): {
  readonly columnIndex: number;
  readonly rowIndex: number;
  readonly paneIndex: number;
  readonly column: SplitColumn;
  readonly pane: WorkspacePane;
} | null {
  let paneIndex = 0;
  for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
    const column = columns[columnIndex]!;
    for (let rowIndex = 0; rowIndex < column.panes.length; rowIndex += 1) {
      const pane = column.panes[rowIndex]!;
      if (pane.id === paneId) {
        return { columnIndex, rowIndex, paneIndex, column, pane };
      }
      paneIndex += 1;
    }
  }
  return null;
}

export function findPaneByTargetKey(
  columns: ReadonlyArray<SplitColumn>,
  targetKey: string,
): WorkspacePane | null {
  for (const column of columns) {
    for (const pane of column.panes) {
      const target = paneCurrentTarget(pane);
      if (target !== null && paneTargetKey(target) === targetKey) {
        return pane;
      }
    }
  }
  return null;
}

export function selectFocusedPane(
  state: Pick<SplitViewStateV2, "columns" | "focusedPaneId">,
): WorkspacePane | null {
  const found = findPaneLocation(state.columns, state.focusedPaneId);
  if (found !== null) return found.pane;
  return state.columns[0]?.panes[0] ?? null;
}

export function selectFocusedTarget(
  state: Pick<SplitViewStateV2, "columns" | "focusedPaneId">,
): PaneTarget | null {
  const pane = selectFocusedPane(state);
  return pane === null ? null : paneCurrentTarget(pane);
}

export function canPaneGoBack(pane: WorkspacePane | null): boolean {
  return pane !== null && pane.historyIndex > 0;
}

export function canPaneGoForward(pane: WorkspacePane | null): boolean {
  return pane !== null && pane.historyIndex < pane.history.length - 1;
}

function pushPaneTarget(pane: WorkspacePane, target: PaneTarget): WorkspacePane {
  const current = paneCurrentTarget(pane);
  if (
    current !== null &&
    paneTargetKey(current) === paneTargetKey(target) &&
    paneTargetToHref(current) === paneTargetToHref(target)
  ) {
    return pane;
  }
  // If same target key with updated search/tab (e.g. bot drawer tab), replace top entry in place.
  if (current !== null && paneTargetKey(current) === paneTargetKey(target)) {
    const nextHistory = pane.history.map((entry, index) =>
      index === pane.historyIndex ? { ...entry, target, visitedAt: Date.now() } : entry,
    );
    return { ...pane, history: nextHistory };
  }
  const truncated = pane.history.slice(0, pane.historyIndex + 1);
  const appended = [...truncated, makeHistoryEntry(target)];
  const trimmed =
    appended.length > MAX_PANE_HISTORY_ENTRIES
      ? appended.slice(appended.length - MAX_PANE_HISTORY_ENTRIES)
      : appended;
  return {
    ...pane,
    history: trimmed,
    historyIndex: trimmed.length - 1,
  };
}

/** Even shares when the stored ones do not fit `count` slots, else the stored ones summing to 1. */
export function normalizeRatios(ratios: ReadonlyArray<number>, count: number): number[] {
  if (count <= 0) return [];
  const usable =
    ratios.length === count && ratios.every((ratio) => Number.isFinite(ratio) && ratio > 0);
  if (!usable) return Array.from({ length: count }, () => 1 / count);
  const total = ratios.reduce((sum, ratio) => sum + ratio, 0);
  return ratios.map((ratio) => ratio / total);
}

/**
 * Moves the divider after slot `leftIndex` by `delta` (a share of the axis), taking only
 * from the two adjacent slots and keeping both at least `MIN_PANE_RATIO`.
 */
export function resizeRatios(
  ratios: ReadonlyArray<number>,
  leftIndex: number,
  delta: number,
): number[] {
  const next = [...ratios];
  const left = next[leftIndex];
  const right = next[leftIndex + 1];
  if (left === undefined || right === undefined) return next;
  const pair = left + right;
  const min = Math.min(MIN_PANE_RATIO, pair / 2);
  const nextLeft = Math.min(Math.max(left + delta, min), pair - min);
  next[leftIndex] = nextLeft;
  next[leftIndex + 1] = pair - nextLeft;
  return next;
}

/** Side chats and subagents open beside their parent already, as its right panel's tabs. */
export function isSplitPaneThread(thread: {
  readonly lineage: {
    readonly sideChat?: boolean | undefined;
    readonly relationshipToParent: string | null;
  };
}): boolean {
  return thread.lineage.sideChat !== true && thread.lineage.relationshipToParent !== "subagent";
}

/**
 * How many columns fit inside `hostWidth`, respecting `MIN_PANE_WIDTH_PX` (340px) per column
 * and `MIN_CODE_WITH_RIGHT_PANEL_WIDTH_PX` (760px) when a Code right panel is expanded.
 */
export function fittingColumnCount(
  hostWidth: number | null,
  columnCount: number,
  hasExpandedCodeRightPanel: boolean,
): number {
  if (columnCount <= 1 || hostWidth === null) return columnCount;
  const firstMin = hasExpandedCodeRightPanel
    ? MIN_CODE_WITH_RIGHT_PANEL_WIDTH_PX
    : MIN_PANE_WIDTH_PX;
  if (hostWidth < firstMin + MIN_PANE_WIDTH_PX) return 1;
  const extra = Math.floor((hostWidth - firstMin) / MIN_PANE_WIDTH_PX);
  return Math.max(1, Math.min(columnCount, 1 + extra));
}

/**
 * Upstream helper kept for unit tests and legacy callers: how many side panes fit beside
 * a primary column in `rowWidth`.
 */
export function fittingPaneCount(
  rowWidth: number | null,
  primaryPanelOpen: boolean,
  count: number,
): number {
  if (rowWidth === null) return count;
  const primaryMin = primaryPanelOpen ? MIN_CODE_WITH_RIGHT_PANEL_WIDTH_PX : MIN_PRIMARY_WIDTH_PX;
  return Math.max(0, Math.min(count, Math.floor((rowWidth - primaryMin) / MIN_PANE_WIDTH_PX)));
}

function resolveWindowSlotId(): string {
  if (typeof window === "undefined") return "main";
  try {
    const desktopSlot = window.desktopBridge?.getWindowSlotId?.();
    if (typeof desktopSlot === "string" && desktopSlot.trim() !== "") {
      return desktopSlot.trim();
    }
  } catch {}
  try {
    const existing = window.sessionStorage.getItem(WINDOW_SLOT_SESSION_KEY);
    if (existing && existing.trim() !== "") return existing.trim();
  } catch {}
  return "main";
}

function splitViewStorageKey(environmentScopeKey: string, windowSlotId: string): string {
  return `${SPLIT_VIEW_V2_STORAGE_PREFIX}:${environmentScopeKey}:${windowSlotId}`;
}

let splitViewStorage: StateStorage = resolveStorage(
  typeof window !== "undefined" ? window.localStorage : undefined,
);

function safeGetLocalStorage(key: string): string | null {
  try {
    const value = splitViewStorage.getItem(key);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function safeSetLocalStorage(key: string, value: string): void {
  try {
    splitViewStorage.setItem(key, value);
  } catch {}
}

function isValidPane(value: unknown): value is WorkspacePane {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    Array.isArray(candidate.history) &&
    candidate.history.length > 0 &&
    candidate.history.every(isPaneHistoryEntry) &&
    typeof candidate.historyIndex === "number" &&
    Number.isSafeInteger(candidate.historyIndex) &&
    candidate.historyIndex >= 0 &&
    candidate.historyIndex < candidate.history.length
  );
}

function isValidColumn(value: unknown): value is SplitColumn {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    Array.isArray(candidate.panes) &&
    candidate.panes.length >= 1 &&
    candidate.panes.length <= MAX_ROWS_PER_COLUMN &&
    candidate.panes.every(isValidPane) &&
    Array.isArray(candidate.rowRatios) &&
    candidate.rowRatios.every((ratio) => typeof ratio === "number" && Number.isFinite(ratio))
  );
}

function readPersistedV2(storageKey: string): PersistedSplitViewV2 | null {
  const raw = safeGetLocalStorage(storageKey);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (record.version !== 2 || !Array.isArray(record.columns)) return null;
    const columns: SplitColumn[] = [];
    let total = 0;
    for (const candidate of record.columns) {
      if (!isValidColumn(candidate)) continue;
      const room = MAX_TOTAL_PANES - total;
      if (room <= 0) break;
      const panes = candidate.panes.slice(0, room).map((pane) => ({
        ...pane,
        history: pane.history.slice(-MAX_PANE_HISTORY_ENTRIES),
        historyIndex: Math.min(
          pane.historyIndex,
          Math.min(pane.history.length, MAX_PANE_HISTORY_ENTRIES) - 1,
        ),
      }));
      columns.push({
        id: candidate.id,
        panes,
        rowRatios: candidate.rowRatios.length === panes.length ? candidate.rowRatios : [],
      });
      total += panes.length;
    }
    const rawRatios = Array.isArray(record.columnRatios)
      ? record.columnRatios.filter(
          (ratio): ratio is number =>
            typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0,
        )
      : [];
    const columnRatios = rawRatios.length === columns.length ? rawRatios : [];
    const allPanes = flattenSplitPanes(columns);
    const focusedPaneId =
      typeof record.focusedPaneId === "string" &&
      allPanes.some((pane) => pane.id === record.focusedPaneId)
        ? record.focusedPaneId
        : (allPanes[0]?.id ?? "");
    return { version: 2, columns, columnRatios, focusedPaneId };
  } catch {
    return null;
  }
}

/**
 * Migrates legacy `t3code:split-view:v1` (`{ paneKeys, ratios }`) into a scoped v2 key once,
 * leaving the legacy key untouched for safe rollback.
 */
export function migrateV1SplitViewStorage(options: {
  readonly environmentScopeKey: string;
  readonly windowSlotId: string;
  readonly primaryTarget?: PaneTarget | null | undefined;
}): boolean {
  const targetKey = splitViewStorageKey(options.environmentScopeKey, options.windowSlotId);
  if (safeGetLocalStorage(targetKey) !== null) return false;
  if (safeGetLocalStorage(SPLIT_VIEW_V1_MIGRATED_MARKER) === "1") return false;
  const legacyRaw = safeGetLocalStorage(SPLIT_VIEW_V1_STORAGE_KEY);
  if (!legacyRaw) return false;
  try {
    const parsed = JSON.parse(legacyRaw) as {
      readonly state?: { readonly paneKeys?: unknown; readonly ratios?: unknown };
    } | null;
    const rawPaneKeys = parsed?.state?.paneKeys;
    if (!Array.isArray(rawPaneKeys) || rawPaneKeys.length === 0) return false;
    const seen = new Set<string>();
    const columns: SplitColumn[] = [];
    if (options.primaryTarget) {
      seen.add(paneTargetKey(options.primaryTarget));
      columns.push(createColumn([createPane(options.primaryTarget)]));
    }
    for (const rawKey of rawPaneKeys) {
      if (columns.length >= MAX_TOTAL_PANES) break;
      if (typeof rawKey !== "string") continue;
      const ref = parseScopedThreadKey(rawKey);
      if (ref === null) continue;
      const target: PaneTarget = {
        kind: "thread",
        environmentId: ref.environmentId,
        threadId: ref.threadId,
      };
      const key = paneTargetKey(target);
      if (seen.has(key)) continue;
      seen.add(key);
      columns.push(createColumn([createPane(target)]));
    }
    if (columns.length === 0) return false;
    const rawRatios = Array.isArray(parsed?.state?.ratios)
      ? parsed.state.ratios.filter(
          (ratio): ratio is number =>
            typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0,
        )
      : [];
    const columnRatios = rawRatios.length === columns.length ? rawRatios : [];
    const payload: PersistedSplitViewV2 = {
      version: 2,
      columns,
      columnRatios,
      focusedPaneId: columns[0]!.panes[0]!.id,
    };
    safeSetLocalStorage(targetKey, JSON.stringify(payload));
    safeSetLocalStorage(SPLIT_VIEW_V1_MIGRATED_MARKER, "1");
    return true;
  } catch {
    return false;
  }
}

let activeEnvironmentScopeKey = "default";
let activeWindowSlotId = resolveWindowSlotId();

function activeStorageKey(): string {
  return splitViewStorageKey(activeEnvironmentScopeKey, activeWindowSlotId);
}

function persistState(
  state: Pick<SplitViewStateV2, "columns" | "columnRatios" | "focusedPaneId">,
): void {
  const payload: PersistedSplitViewV2 = {
    version: 2,
    columns: state.columns,
    columnRatios: state.columnRatios,
    focusedPaneId: state.focusedPaneId,
  };
  safeSetLocalStorage(activeStorageKey(), JSON.stringify(payload));
}

function removePaneFromColumns(
  columns: ReadonlyArray<SplitColumn>,
  paneId: string,
): {
  readonly columns: ReadonlyArray<SplitColumn>;
  readonly columnCountChanged: boolean;
} {
  const nextColumns: SplitColumn[] = [];
  let columnCountChanged = false;
  for (const column of columns) {
    if (!column.panes.some((pane) => pane.id === paneId)) {
      nextColumns.push(column);
      continue;
    }
    const remaining = column.panes.filter((pane) => pane.id !== paneId);
    if (remaining.length === 0) {
      columnCountChanged = true;
    } else {
      nextColumns.push({ ...column, panes: remaining, rowRatios: [] });
    }
  }
  return { columns: nextColumns, columnCountChanged };
}

function readInitialHydratedState(): Pick<
  SplitViewStateV2,
  "columns" | "columnRatios" | "focusedPaneId" | "hydratedFromStorage"
> {
  migrateV1SplitViewStorage({
    environmentScopeKey: activeEnvironmentScopeKey,
    windowSlotId: activeWindowSlotId,
  });
  const persisted = readPersistedV2(activeStorageKey());
  if (!persisted) {
    return { columns: [], columnRatios: [], focusedPaneId: "", hydratedFromStorage: false };
  }
  return {
    columns: persisted.columns,
    columnRatios: persisted.columnRatios,
    focusedPaneId: persisted.focusedPaneId,
    hydratedFromStorage: persisted.columns.length > 0,
  };
}

type SplitViewLayout = Pick<
  SplitViewStateV2,
  "columns" | "columnRatios" | "focusedPaneId" | "hydratedFromStorage"
>;

/**
 * `main` is the main window's layout, which outlives a restart and feeds Reopen Closed View.
 * A thread pop-out's layout is its own and ends with its window.
 */
function createSplitViewStore(initial: SplitViewLayout, main: boolean) {
  return create<SplitViewStateV2>()((set, get) => {
    const commit = (
      updater: (state: SplitViewStateV2) => Partial<SplitViewStateV2> | null,
    ): boolean => {
      let changed = false;
      set((state) => {
        const patch = updater(state);
        if (patch === null) return state;
        changed = true;
        const next: SplitViewStateV2 = { ...state, ...patch };
        if (main) persistState(next);
        return next;
      });
      return changed;
    };
    const rememberClosed = (snapshot: ClosedSplitPaneSnapshot) => {
      if (!main) return;
      useClosedViewStore.getState().remember({ kind: "split-pane", ...snapshot });
    };

    return {
      columns: initial.columns,
      columnRatios: initial.columnRatios,
      focusedPaneId: initial.focusedPaneId,
      maximizedPaneId: null,
      activeNoVncPaneId: null,
      hydratedFromStorage: initial.hydratedFromStorage,

      syncFromRoute: (target) => {
        commit((state) => {
          if (state.columns.length === 0) {
            const pane = createPane(target);
            return {
              columns: [createColumn([pane])],
              columnRatios: [],
              focusedPaneId: pane.id,
              maximizedPaneId: null,
              hydratedFromStorage: false,
            };
          }
          const key = paneTargetKey(target);
          const existing = findPaneByTargetKey(state.columns, key);
          if (existing !== null) {
            const updated = pushPaneTarget(existing, target);
            if (
              updated === existing &&
              state.focusedPaneId === existing.id &&
              !state.hydratedFromStorage
            ) {
              return null;
            }
            const nextColumns =
              updated === existing
                ? state.columns
                : state.columns.map((column) => ({
                    ...column,
                    panes: column.panes.map((pane) => (pane.id === existing.id ? updated : pane)),
                  }));
            return {
              columns: nextColumns,
              focusedPaneId: existing.id,
              hydratedFromStorage: false,
              maximizedPaneId:
                state.maximizedPaneId !== null && state.maximizedPaneId !== existing.id
                  ? existing.id
                  : state.maximizedPaneId,
            };
          }
          const focused = selectFocusedPane(state);
          if (focused === null) return null;
          const updated = pushPaneTarget(focused, target);
          if (updated === focused && !state.hydratedFromStorage) return null;
          return {
            columns: state.columns.map((column) => ({
              ...column,
              panes: column.panes.map((pane) => (pane.id === focused.id ? updated : pane)),
            })),
            hydratedFromStorage: false,
          };
        });
      },

      focusPane: (paneId, options) => {
        let announcement: { readonly paneNumber: number; readonly title: string } | null = null;
        commit((state) => {
          const location = findPaneLocation(state.columns, paneId);
          if (location === null) return null;
          if (state.focusedPaneId === paneId && state.maximizedPaneId === null) return null;
          const target = paneCurrentTarget(location.pane);
          if (options?.announce && target !== null && countSplitPanes(state.columns) > 1) {
            announcement = {
              paneNumber: location.paneIndex + 1,
              title: paneTargetFallbackTitle(target),
            };
          }
          return {
            focusedPaneId: paneId,
            maximizedPaneId:
              state.maximizedPaneId !== null && state.maximizedPaneId !== paneId
                ? paneId
                : state.maximizedPaneId,
          };
        });
        if (announcement !== null) {
          const { paneNumber, title } = announcement;
          announceSplitPaneFocused(paneNumber, title);
        }
      },

      focusDirection: (dir) => {
        const state = get();
        const loc = findPaneLocation(state.columns, state.focusedPaneId);
        if (loc === null) return;
        let targetPane: WorkspacePane | undefined;
        if (dir === "left" && loc.columnIndex > 0) {
          const prevCol = state.columns[loc.columnIndex - 1]!;
          targetPane = prevCol.panes[Math.min(loc.rowIndex, prevCol.panes.length - 1)];
        } else if (dir === "right" && loc.columnIndex < state.columns.length - 1) {
          const nextCol = state.columns[loc.columnIndex + 1]!;
          targetPane = nextCol.panes[Math.min(loc.rowIndex, nextCol.panes.length - 1)];
        } else if (dir === "up" && loc.rowIndex > 0) {
          targetPane = loc.column.panes[loc.rowIndex - 1];
        } else if (dir === "down" && loc.rowIndex < loc.column.panes.length - 1) {
          targetPane = loc.column.panes[loc.rowIndex + 1];
        }
        if (targetPane) {
          get().focusPane(targetPane.id, { announce: true });
        }
      },

      navigatePane: (paneId, target) => {
        commit((state) => {
          const loc = findPaneLocation(state.columns, paneId);
          if (loc === null) return null;
          const updated = pushPaneTarget(loc.pane, target);
          if (updated === loc.pane) return null;
          return {
            columns: state.columns.map((column) => ({
              ...column,
              panes: column.panes.map((pane) => (pane.id === paneId ? updated : pane)),
            })),
          };
        });
      },

      navigateFocused: (target) => {
        get().syncFromRoute(target);
      },

      openBeside: (target, options) => {
        const position: SplitDropPosition = options?.position ?? "right";
        const displayTitle = options?.title?.trim() || paneTargetFallbackTitle(target);
        let openedAnnouncement: {
          readonly title: string;
          readonly paneNumber: number;
          readonly totalPanes: number;
        } | null = null;
        let focusedAnnouncement: { readonly paneNumber: number; readonly title: string } | null =
          null;
        let replacedAnnouncement: { readonly paneNumber: number; readonly title: string } | null =
          null;

        commit((state) => {
          if (state.columns.length === 0) {
            const pane = createPane(target);
            return {
              columns: [createColumn([pane])],
              columnRatios: [],
              focusedPaneId: pane.id,
              maximizedPaneId: null,
              hydratedFromStorage: false,
            };
          }

          // Single-instance deduplication: focus the existing pane instead of duplicating.
          const existing = findPaneByTargetKey(state.columns, paneTargetKey(target));
          if (existing !== null) {
            const loc = findPaneLocation(state.columns, existing.id);
            if (loc !== null) {
              focusedAnnouncement = {
                paneNumber: loc.paneIndex + 1,
                title: displayTitle,
              };
            }
            const updated = pushPaneTarget(existing, target);
            const nextColumns =
              updated === existing
                ? state.columns
                : state.columns.map((column) => ({
                    ...column,
                    panes: column.panes.map((pane) => (pane.id === existing.id ? updated : pane)),
                  }));
            return {
              columns: nextColumns,
              focusedPaneId: existing.id,
              maximizedPaneId:
                state.maximizedPaneId !== null && state.maximizedPaneId !== existing.id
                  ? existing.id
                  : state.maximizedPaneId,
            };
          }

          const anchorId = options?.anchorPaneId ?? state.focusedPaneId;
          const anchorLoc =
            findPaneLocation(state.columns, anchorId) ??
            findPaneLocation(state.columns, state.columns.at(-1)!.panes.at(-1)!.id)!;

          if (position === "center") {
            const updated = pushPaneTarget(anchorLoc.pane, target);
            replacedAnnouncement = {
              paneNumber: anchorLoc.paneIndex + 1,
              title: displayTitle,
            };
            return {
              columns: state.columns.map((column) => ({
                ...column,
                panes: column.panes.map((pane) => (pane.id === anchorLoc.pane.id ? updated : pane)),
              })),
              focusedPaneId: anchorLoc.pane.id,
            };
          }

          // Hard 4-pane cap: edge splits do not silently evict existing panes.
          const total = countSplitPanes(state.columns);
          if (total >= MAX_TOTAL_PANES) return null;

          const newPane = createPane(target);
          let nextColumns: SplitColumn[];
          let nextColumnRatios = state.columnRatios;

          if (position === "top" || position === "bottom") {
            if (anchorLoc.column.panes.length >= MAX_ROWS_PER_COLUMN) return null;
            nextColumns = state.columns.map((column, index) => {
              if (index !== anchorLoc.columnIndex) return column;
              const panes =
                position === "top" ? [newPane, ...column.panes] : [...column.panes, newPane];
              return { ...column, panes, rowRatios: [] };
            });
          } else {
            const insertAt =
              position === "left" ? anchorLoc.columnIndex : anchorLoc.columnIndex + 1;
            nextColumns = [
              ...state.columns.slice(0, insertAt),
              createColumn([newPane]),
              ...state.columns.slice(insertAt),
            ];
            nextColumnRatios = [];
          }

          const newLoc = findPaneLocation(nextColumns, newPane.id);
          if (newLoc !== null) {
            openedAnnouncement = {
              title: displayTitle,
              paneNumber: newLoc.paneIndex + 1,
              totalPanes: countSplitPanes(nextColumns),
            };
          }

          return {
            columns: nextColumns,
            columnRatios: nextColumnRatios,
            focusedPaneId: newPane.id,
            maximizedPaneId: null,
            hydratedFromStorage: false,
          };
        });

        if (openedAnnouncement !== null) {
          const { title, paneNumber, totalPanes } = openedAnnouncement;
          announceSplitPaneOpened(title, paneNumber, totalPanes);
        } else if (replacedAnnouncement !== null) {
          const { title, paneNumber } = replacedAnnouncement;
          announceSplitPaneReplaced(title, paneNumber);
        } else if (focusedAnnouncement !== null) {
          const { paneNumber, title } = focusedAnnouncement;
          announceSplitPaneFocused(paneNumber, title);
        }
      },

      movePane: (sourcePaneId, targetPaneId, position) => {
        if (sourcePaneId === targetPaneId) return;
        let swapped: { readonly sourceTitle: string; readonly targetTitle: string } | null = null;
        let moved: {
          readonly title: string;
          readonly paneNumber: number;
          readonly totalPanes: number;
        } | null = null;

        commit((state) => {
          const sourceLoc = findPaneLocation(state.columns, sourcePaneId);
          const targetLoc = findPaneLocation(state.columns, targetPaneId);
          if (sourceLoc === null || targetLoc === null) return null;
          const sourceTarget = paneCurrentTarget(sourceLoc.pane);
          const targetTarget = paneCurrentTarget(targetLoc.pane);

          if (position === "center") {
            // Swap the two panes in place while preserving column & row ratios.
            const nextColumns = state.columns.map((column) => ({
              ...column,
              panes: column.panes.map((pane) => {
                if (pane.id === sourcePaneId) return targetLoc.pane;
                if (pane.id === targetPaneId) return sourceLoc.pane;
                return pane;
              }),
            }));
            if (sourceTarget !== null && targetTarget !== null) {
              swapped = {
                sourceTitle: paneTargetFallbackTitle(sourceTarget),
                targetTitle: paneTargetFallbackTitle(targetTarget),
              };
            }
            return { columns: nextColumns, focusedPaneId: sourcePaneId };
          }

          if (position === "top" || position === "bottom") {
            const sameColumn = sourceLoc.columnIndex === targetLoc.columnIndex;
            if (!sameColumn && targetLoc.column.panes.length >= MAX_ROWS_PER_COLUMN) {
              return null;
            }
            const stripped = removePaneFromColumns(state.columns, sourcePaneId);
            const nextTargetLoc = findPaneLocation(stripped.columns, targetPaneId);
            if (nextTargetLoc === null) return null;
            const nextColumns = stripped.columns.map((column, index) => {
              if (index !== nextTargetLoc.columnIndex) return column;
              const panes =
                position === "top"
                  ? [sourceLoc.pane, ...column.panes]
                  : [...column.panes, sourceLoc.pane];
              return { ...column, panes, rowRatios: [] };
            });
            const newLoc = findPaneLocation(nextColumns, sourcePaneId);
            if (sourceTarget !== null && newLoc !== null) {
              moved = {
                title: paneTargetFallbackTitle(sourceTarget),
                paneNumber: newLoc.paneIndex + 1,
                totalPanes: countSplitPanes(nextColumns),
              };
            }
            return {
              columns: nextColumns,
              columnRatios: stripped.columnCountChanged ? [] : state.columnRatios,
              focusedPaneId: sourcePaneId,
            };
          }

          const stripped = removePaneFromColumns(state.columns, sourcePaneId);
          const nextTargetLoc = findPaneLocation(stripped.columns, targetPaneId);
          if (nextTargetLoc === null) return null;
          const insertAt =
            position === "left" ? nextTargetLoc.columnIndex : nextTargetLoc.columnIndex + 1;
          const nextColumns = [
            ...stripped.columns.slice(0, insertAt),
            createColumn([sourceLoc.pane]),
            ...stripped.columns.slice(insertAt),
          ];
          const newLoc = findPaneLocation(nextColumns, sourcePaneId);
          if (sourceTarget !== null && newLoc !== null) {
            moved = {
              title: paneTargetFallbackTitle(sourceTarget),
              paneNumber: newLoc.paneIndex + 1,
              totalPanes: countSplitPanes(nextColumns),
            };
          }
          return {
            columns: nextColumns,
            columnRatios: nextColumns.length === state.columns.length ? state.columnRatios : [],
            focusedPaneId: sourcePaneId,
          };
        });

        if (swapped !== null) {
          const { sourceTitle, targetTitle } = swapped;
          announceSplitPanesSwapped(sourceTitle, targetTitle);
        } else if (moved !== null) {
          const { title, paneNumber, totalPanes } = moved;
          announceSplitPaneMoved(title, paneNumber, totalPanes);
        }
      },

      movePaneToEdge: (sourcePaneId, side) => {
        let moved: {
          readonly title: string;
          readonly paneNumber: number;
          readonly totalPanes: number;
        } | null = null;
        commit((state) => {
          const sourceLoc = findPaneLocation(state.columns, sourcePaneId);
          if (sourceLoc === null || countSplitPanes(state.columns) <= 1) return null;
          const alreadyFullEdge =
            sourceLoc.column.panes.length === 1 &&
            ((side === "left" && sourceLoc.columnIndex === 0) ||
              (side === "right" && sourceLoc.columnIndex === state.columns.length - 1));
          if (alreadyFullEdge) return null;
          const stripped = removePaneFromColumns(state.columns, sourcePaneId);
          const newColumn = createColumn([sourceLoc.pane]);
          const nextColumns =
            side === "left" ? [newColumn, ...stripped.columns] : [...stripped.columns, newColumn];
          const sourceTarget = paneCurrentTarget(sourceLoc.pane);
          const newLoc = findPaneLocation(nextColumns, sourcePaneId);
          if (sourceTarget !== null && newLoc !== null) {
            moved = {
              title: paneTargetFallbackTitle(sourceTarget),
              paneNumber: newLoc.paneIndex + 1,
              totalPanes: countSplitPanes(nextColumns),
            };
          }
          return {
            columns: nextColumns,
            columnRatios: nextColumns.length === state.columns.length ? state.columnRatios : [],
            focusedPaneId: sourcePaneId,
          };
        });
        if (moved !== null) {
          const { title, paneNumber, totalPanes } = moved;
          announceSplitPaneMoved(title, paneNumber, totalPanes);
        }
      },

      swapWithPrimary: (paneId) => {
        const primaryId = get().columns[0]?.panes[0]?.id;
        if (!primaryId || primaryId === paneId) return;
        get().movePane(paneId, primaryId, "center");
      },

      shiftFocusedPane: (dir) => {
        let moved: {
          readonly title: string;
          readonly paneNumber: number;
          readonly totalPanes: number;
        } | null = null;
        commit((state) => {
          const loc = findPaneLocation(state.columns, state.focusedPaneId);
          if (loc === null) return null;
          const targetColIndex = dir === "left" ? loc.columnIndex - 1 : loc.columnIndex + 1;
          if (targetColIndex < 0 || targetColIndex >= state.columns.length) return null;
          const nextColumns = [...state.columns];
          const currentCol = nextColumns[loc.columnIndex]!;
          nextColumns[loc.columnIndex] = nextColumns[targetColIndex]!;
          nextColumns[targetColIndex] = currentCol;
          const nextRatios =
            state.columnRatios.length === state.columns.length ? [...state.columnRatios] : [];
          if (nextRatios.length === state.columns.length) {
            const currentRatio = nextRatios[loc.columnIndex]!;
            nextRatios[loc.columnIndex] = nextRatios[targetColIndex]!;
            nextRatios[targetColIndex] = currentRatio;
          }
          const sourceTarget = paneCurrentTarget(loc.pane);
          const newLoc = findPaneLocation(nextColumns, loc.pane.id);
          if (sourceTarget !== null && newLoc !== null) {
            moved = {
              title: paneTargetFallbackTitle(sourceTarget),
              paneNumber: newLoc.paneIndex + 1,
              totalPanes: countSplitPanes(nextColumns),
            };
          }
          return { columns: nextColumns, columnRatios: nextRatios };
        });
        if (moved !== null) {
          const { title, paneNumber, totalPanes } = moved;
          announceSplitPaneMoved(title, paneNumber, totalPanes);
        }
      },

      goBack: (paneId) => {
        return commit((state) => {
          const targetId = paneId ?? state.focusedPaneId;
          const loc = findPaneLocation(state.columns, targetId);
          if (loc === null || loc.pane.historyIndex <= 0) return null;
          const nextIndex = loc.pane.historyIndex - 1;
          return {
            columns: state.columns.map((column) => ({
              ...column,
              panes: column.panes.map((pane) =>
                pane.id === targetId ? { ...pane, historyIndex: nextIndex } : pane,
              ),
            })),
          };
        });
      },

      goForward: (paneId) => {
        return commit((state) => {
          const targetId = paneId ?? state.focusedPaneId;
          const loc = findPaneLocation(state.columns, targetId);
          if (loc === null || loc.pane.historyIndex >= loc.pane.history.length - 1) return null;
          const nextIndex = loc.pane.historyIndex + 1;
          return {
            columns: state.columns.map((column) => ({
              ...column,
              panes: column.panes.map((pane) =>
                pane.id === targetId ? { ...pane, historyIndex: nextIndex } : pane,
              ),
            })),
          };
        });
      },

      closePane: (paneId, options) => {
        let closedSnapshot: ClosedSplitPaneSnapshot | null = null;
        let announcement: { readonly paneNumber: number; readonly nextTitle: string } | null = null;

        commit((state) => {
          const total = countSplitPanes(state.columns);
          if (total <= 1) return null;
          const loc = findPaneLocation(state.columns, paneId);
          if (loc === null) return null;

          const closingTarget = paneCurrentTarget(loc.pane);
          if (closingTarget !== null && options?.recordClosed !== false) {
            closedSnapshot = {
              target: closingTarget,
              history: loc.pane.history,
              historyIndex: loc.pane.historyIndex,
              columnIndex: loc.columnIndex,
              rowIndex: loc.rowIndex,
            };
          }

          const { columns: nextColumns, columnCountChanged } = removePaneFromColumns(
            state.columns,
            paneId,
          );
          if (nextColumns.length === 0) return null;

          // Deterministic focus transfer: sibling in same column -> left column -> column 0.
          let nextFocusedPaneId = state.focusedPaneId;
          if (state.focusedPaneId === paneId) {
            if (loc.column.panes.length > 1) {
              const sibling = loc.column.panes.find((pane) => pane.id !== paneId)!;
              nextFocusedPaneId = sibling.id;
            } else {
              const targetColIdx = loc.columnIndex > 0 ? loc.columnIndex - 1 : 0;
              const targetCol = nextColumns[targetColIdx]!;
              nextFocusedPaneId = targetCol.panes[0]!.id;
            }
          }

          const nextFocusedLoc = findPaneLocation(nextColumns, nextFocusedPaneId);
          const nextTarget = nextFocusedLoc ? paneCurrentTarget(nextFocusedLoc.pane) : null;
          if (options?.announce !== false && nextTarget !== null) {
            announcement = {
              paneNumber: loc.paneIndex + 1,
              nextTitle: paneTargetFallbackTitle(nextTarget),
            };
          }

          return {
            columns: nextColumns,
            columnRatios: columnCountChanged ? [] : state.columnRatios,
            focusedPaneId: nextFocusedPaneId,
            maximizedPaneId: state.maximizedPaneId === paneId ? null : state.maximizedPaneId,
            activeNoVncPaneId: state.activeNoVncPaneId === paneId ? null : state.activeNoVncPaneId,
          };
        });

        if (closedSnapshot !== null) rememberClosed(closedSnapshot);
        if (announcement !== null) {
          const { paneNumber, nextTitle } = announcement;
          announceSplitPaneClosed(paneNumber, nextTitle);
        }
      },

      restoreClosedPane: (snapshot) => {
        let openedAnnouncement: {
          readonly title: string;
          readonly paneNumber: number;
          readonly totalPanes: number;
        } | null = null;

        commit((state) => {
          const existing = findPaneByTargetKey(state.columns, paneTargetKey(snapshot.target));
          if (existing !== null) {
            return { focusedPaneId: existing.id, maximizedPaneId: null };
          }
          const total = countSplitPanes(state.columns);
          if (total >= MAX_TOTAL_PANES) return null;

          const restoredHistory =
            snapshot.history.length > 0
              ? snapshot.history.slice(-MAX_PANE_HISTORY_ENTRIES)
              : [makeHistoryEntry(snapshot.target)];
          const restoredPane: WorkspacePane = {
            id: nextSplitId(),
            history: restoredHistory,
            historyIndex: Math.min(Math.max(0, snapshot.historyIndex), restoredHistory.length - 1),
          };

          let nextColumns: SplitColumn[];
          let nextColumnRatios = state.columnRatios;
          const targetCol = state.columns[snapshot.columnIndex];
          if (
            snapshot.rowIndex > 0 &&
            targetCol !== undefined &&
            targetCol.panes.length < MAX_ROWS_PER_COLUMN
          ) {
            nextColumns = state.columns.map((column, index) =>
              index === snapshot.columnIndex
                ? { ...column, panes: [...column.panes, restoredPane], rowRatios: [] }
                : column,
            );
          } else {
            const insertAt = Math.min(Math.max(0, snapshot.columnIndex), state.columns.length);
            nextColumns = [
              ...state.columns.slice(0, insertAt),
              createColumn([restoredPane]),
              ...state.columns.slice(insertAt),
            ];
            nextColumnRatios = [];
          }

          const loc = findPaneLocation(nextColumns, restoredPane.id);
          if (loc !== null) {
            openedAnnouncement = {
              title: paneTargetFallbackTitle(snapshot.target),
              paneNumber: loc.paneIndex + 1,
              totalPanes: countSplitPanes(nextColumns),
            };
          }

          return {
            columns: nextColumns,
            columnRatios: nextColumnRatios,
            focusedPaneId: restoredPane.id,
            maximizedPaneId: null,
          };
        });

        if (openedAnnouncement !== null) {
          const { title, paneNumber, totalPanes } = openedAnnouncement;
          announceSplitPaneOpened(title, paneNumber, totalPanes);
        }
      },

      closeOtherPanes: (keepPaneId) => {
        const closedSnapshots: ClosedSplitPaneSnapshot[] = [];
        let keptTitle: string | null = null;
        commit((state) => {
          const keepLoc = findPaneLocation(state.columns, keepPaneId);
          if (keepLoc === null || countSplitPanes(state.columns) <= 1) return null;
          const keepTarget = paneCurrentTarget(keepLoc.pane);
          keptTitle = keepTarget ? paneTargetFallbackTitle(keepTarget) : null;
          for (let colIndex = 0; colIndex < state.columns.length; colIndex += 1) {
            const column = state.columns[colIndex]!;
            for (let rowIndex = 0; rowIndex < column.panes.length; rowIndex += 1) {
              const pane = column.panes[rowIndex]!;
              if (pane.id === keepPaneId) continue;
              const target = paneCurrentTarget(pane);
              if (target !== null) {
                closedSnapshots.push({
                  target,
                  history: pane.history,
                  historyIndex: pane.historyIndex,
                  columnIndex: colIndex,
                  rowIndex,
                });
              }
            }
          }
          return {
            columns: [createColumn([keepLoc.pane])],
            columnRatios: [],
            focusedPaneId: keepPaneId,
            maximizedPaneId: null,
            activeNoVncPaneId:
              state.activeNoVncPaneId === keepPaneId ? state.activeNoVncPaneId : null,
          };
        });
        for (const snapshot of closedSnapshots) rememberClosed(snapshot);
        if (closedSnapshots.length > 0 && keptTitle !== null) {
          announceSplitOtherPanesClosed(closedSnapshots.length, keptTitle);
        }
      },

      toggleMaximize: (paneId) => {
        const announcementBox: {
          value:
            | {
                readonly kind: "maximize";
                readonly paneNumber: number;
                readonly hiddenCount: number;
              }
            | { readonly kind: "restore"; readonly totalPanes: number }
            | null;
        } = { value: null };

        commit((state) => {
          const total = countSplitPanes(state.columns);
          if (total <= 1) {
            return state.maximizedPaneId === null ? null : { maximizedPaneId: null };
          }
          const targetId = paneId ?? state.focusedPaneId;
          const loc = findPaneLocation(state.columns, targetId);
          if (loc === null) return null;
          if (state.maximizedPaneId === targetId) {
            announcementBox.value = { kind: "restore", totalPanes: total };
            return { maximizedPaneId: null };
          }
          announcementBox.value = {
            kind: "maximize",
            paneNumber: loc.paneIndex + 1,
            hiddenCount: total - 1,
          };
          return {
            maximizedPaneId: targetId,
            focusedPaneId: targetId,
            activeNoVncPaneId:
              state.activeNoVncPaneId !== null && state.activeNoVncPaneId !== targetId
                ? null
                : state.activeNoVncPaneId,
          };
        });

        const event = announcementBox.value;
        if (event !== null) {
          if (event.kind === "maximize") {
            announceSplitPaneMaximized(event.paneNumber, event.hiddenCount);
          } else {
            announceSplitPaneRestored(event.totalPanes);
          }
        }
      },

      setColumnRatios: (ratios) => {
        commit((state) => {
          if (ratios.length > 0 && ratios.length !== state.columns.length) return null;
          return { columnRatios: ratios };
        });
      },

      setRowRatios: (columnId, ratios) => {
        commit((state) => {
          const target = state.columns.find((column) => column.id === columnId);
          if (!target) return null;
          if (ratios.length > 0 && ratios.length !== target.panes.length) return null;
          return {
            columns: state.columns.map((column) =>
              column.id === columnId ? { ...column, rowRatios: ratios } : column,
            ),
          };
        });
      },

      balanceAll: () => {
        const changed = commit((state) => ({
          columnRatios: [],
          columns: state.columns.map((column) =>
            column.rowRatios.length === 0 ? column : { ...column, rowRatios: [] },
          ),
        }));
        if (changed && countSplitPanes(get().columns) > 1) {
          announceSplitPanesBalanced();
        }
      },

      claimNoVncStream: (paneId) => {
        set((state) =>
          state.activeNoVncPaneId === paneId ? state : { activeNoVncPaneId: paneId },
        );
      },

      setScrollTop: (paneId, scrollTop) => {
        set((state) => {
          const loc = findPaneLocation(state.columns, paneId);
          if (loc === null) return state;
          const entry = paneCurrentEntry(loc.pane);
          if (entry === null || entry.scrollTop === scrollTop) return state;
          return {
            columns: state.columns.map((column) => ({
              ...column,
              panes: column.panes.map((pane) =>
                pane.id === paneId
                  ? {
                      ...pane,
                      history: pane.history.map((item, idx) =>
                        idx === pane.historyIndex ? { ...item, scrollTop } : item,
                      ),
                    }
                  : pane,
              ),
            })),
          };
        });
      },
    };
  });
}

export type SplitViewStore = ReturnType<typeof createSplitViewStore>;

export const useSplitViewStore: SplitViewStore = createSplitViewStore(
  readInitialHydratedState(),
  true,
);

/** Whether `layout` is the main window's, which follows the URL and outlives a restart. */
export function isMainSplitLayout(layout: SplitViewStore): boolean {
  return layout === useSplitViewStore;
}

/** A thread pop-out's own split layout, which starts with the pop-out's thread. */
export function createPopoutSplitViewStore(target: PaneTarget): SplitViewStore {
  const pane = createPane(target);
  return createSplitViewStore(
    {
      columns: [createColumn([pane])],
      columnRatios: [],
      focusedPaneId: pane.id,
      hydratedFromStorage: false,
    },
    false,
  );
}

/**
 * Switches the active persistence scope (per environment and per window slot) and hydrates
 * stored layout, running automatic v1 -> v2 migration if needed.
 */
export function configureSplitViewPersistence(options: {
  readonly environmentScopeKey: string;
  readonly windowSlotId?: string;
  readonly primaryTarget?: PaneTarget | null;
}): void {
  const nextScope = options.environmentScopeKey || "default";
  const nextSlot = options.windowSlotId ?? resolveWindowSlotId();
  const changed = nextScope !== activeEnvironmentScopeKey || nextSlot !== activeWindowSlotId;
  activeEnvironmentScopeKey = nextScope;
  activeWindowSlotId = nextSlot;
  migrateV1SplitViewStorage({
    environmentScopeKey: activeEnvironmentScopeKey,
    windowSlotId: activeWindowSlotId,
    primaryTarget: options.primaryTarget,
  });
  const persisted = readPersistedV2(activeStorageKey());
  if (persisted !== null) {
    useSplitViewStore.setState({
      columns: persisted.columns,
      columnRatios: persisted.columnRatios,
      focusedPaneId: persisted.focusedPaneId,
      maximizedPaneId: null,
      activeNoVncPaneId: null,
      hydratedFromStorage: persisted.columns.length > 0,
    });
  } else if (changed) {
    useSplitViewStore.setState({
      columns: [],
      columnRatios: [],
      focusedPaneId: "",
      maximizedPaneId: null,
      activeNoVncPaneId: null,
      hydratedFromStorage: false,
    });
  }
}

export function resetSplitViewStoreForTests(storage?: StateStorage): void {
  if (storage !== undefined) {
    splitViewStorage = storage;
  } else if (typeof window === "undefined") {
    splitViewStorage = createMemoryStorage();
  }
  activeEnvironmentScopeKey = "default";
  activeWindowSlotId = "main";
  useSplitViewStore.setState({
    columns: [],
    columnRatios: [],
    focusedPaneId: "",
    maximizedPaneId: null,
    activeNoVncPaneId: null,
    hydratedFromStorage: false,
  });
}
