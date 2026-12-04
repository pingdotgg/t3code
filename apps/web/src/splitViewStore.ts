import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { create } from "zustand";

export const SPLIT_VIEW_STORAGE_KEY = "t3code:split-view:v1";
export const MAX_SPLIT_PANES = 3;
export const MIN_SPLIT_PANE_RATIO = 0.15;

interface PersistedSplitViewState {
  readonly panes?: ReadonlyArray<{
    readonly environmentId: string;
    readonly threadId: string;
  }>;
  readonly ratios?: ReadonlyArray<number>;
}

export interface SplitViewState {
  readonly panes: ReadonlyArray<ScopedThreadRef>;
  /** `null` means the primary (routed) pane owns focus; otherwise `scopedThreadKey(ref)`. */
  readonly focusedPaneKey: string | null;
  /** Proportional flex weights for `[primary, ...panes]`, summing to 1. */
  readonly ratios: ReadonlyArray<number>;
}

export interface SplitViewActions {
  openSplitPane: (ref: ScopedThreadRef, primaryRef?: ScopedThreadRef | null) => void;
  toggleSplitPane: (ref: ScopedThreadRef, primaryRef?: ScopedThreadRef | null) => void;
  closeSplitPane: (ref: ScopedThreadRef) => void;
  closeAllSplitPanes: () => void;
  focusPane: (paneKey: string | null) => void;
  setRatios: (ratios: ReadonlyArray<number>) => void;
  resetRatios: () => void;
  promoteSplitPane: (ref: ScopedThreadRef, previousPrimaryRef?: ScopedThreadRef | null) => void;
}

export type SplitViewStore = SplitViewState & SplitViewActions;

export function equalPaneRatios(totalPanes: number): ReadonlyArray<number> {
  if (totalPanes <= 1) return [];
  const weight = 1 / totalPanes;
  return Array.from({ length: totalPanes }, () => weight);
}

export function normalizePaneRatios(
  ratios: ReadonlyArray<number>,
  totalPanes: number,
): ReadonlyArray<number> {
  if (totalPanes <= 1) return [];
  if (ratios.length !== totalPanes) return equalPaneRatios(totalPanes);
  const minRatio = Math.min(MIN_SPLIT_PANE_RATIO, 1 / totalPanes);
  const clamped = ratios.map((value) =>
    Number.isFinite(value) && value > 0 ? Math.max(minRatio, value) : 1 / totalPanes,
  );
  const sum = clamped.reduce((acc, value) => acc + value, 0);
  if (!Number.isFinite(sum) || sum <= 0) return equalPaneRatios(totalPanes);
  return clamped.map((value) => value / sum);
}

export function resizeAdjacentPaneRatios(
  currentRatios: ReadonlyArray<number>,
  leftIndex: number,
  deltaRatio: number,
): ReadonlyArray<number> {
  const totalPanes = currentRatios.length;
  if (totalPanes < 2 || leftIndex < 0 || leftIndex >= totalPanes - 1) {
    return currentRatios;
  }
  const normalized = normalizePaneRatios(currentRatios, totalPanes);
  const left = normalized[leftIndex]!;
  const right = normalized[leftIndex + 1]!;
  const pairTotal = left + right;
  const minRatio = Math.min(MIN_SPLIT_PANE_RATIO, pairTotal / 2);
  const nextLeft = Math.max(minRatio, Math.min(pairTotal - minRatio, left + deltaRatio));
  const nextRight = pairTotal - nextLeft;
  return normalized.map((value, index) => {
    if (index === leftIndex) return nextLeft;
    if (index === leftIndex + 1) return nextRight;
    return value;
  });
}

function sanitizePersistedPanes(raw: unknown): ReadonlyArray<ScopedThreadRef> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: ScopedThreadRef[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { environmentId, threadId } = entry as {
      environmentId?: unknown;
      threadId?: unknown;
    };
    if (
      typeof environmentId !== "string" ||
      environmentId.length === 0 ||
      typeof threadId !== "string" ||
      threadId.length === 0
    ) {
      continue;
    }
    const ref = scopeThreadRef(environmentId as EnvironmentId, threadId as ThreadId);
    const key = scopedThreadKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
    if (result.length >= MAX_SPLIT_PANES) break;
  }
  return result;
}

function readPersistedSplitViewState(): SplitViewState {
  if (typeof window === "undefined") {
    return { panes: [], focusedPaneKey: null, ratios: [] };
  }
  try {
    const raw = window.localStorage.getItem(SPLIT_VIEW_STORAGE_KEY);
    if (!raw) return { panes: [], focusedPaneKey: null, ratios: [] };
    const parsed = JSON.parse(raw) as PersistedSplitViewState;
    const panes = sanitizePersistedPanes(parsed.panes);
    const totalPanes = panes.length + 1;
    const ratios = Array.isArray(parsed.ratios)
      ? normalizePaneRatios(parsed.ratios, totalPanes)
      : equalPaneRatios(totalPanes);
    return { panes, focusedPaneKey: null, ratios };
  } catch {
    return { panes: [], focusedPaneKey: null, ratios: [] };
  }
}

function writePersistedSplitViewState(state: Pick<SplitViewState, "panes" | "ratios">): void {
  if (typeof window === "undefined") return;
  try {
    if (state.panes.length === 0) {
      window.localStorage.removeItem(SPLIT_VIEW_STORAGE_KEY);
      return;
    }
    const payload: PersistedSplitViewState = {
      panes: state.panes.map((ref) => ({
        environmentId: ref.environmentId,
        threadId: ref.threadId,
      })),
      ratios: state.ratios,
    };
    window.localStorage.setItem(SPLIT_VIEW_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

const initial = readPersistedSplitViewState();

export const useSplitViewStore = create<SplitViewStore>((set, get) => ({
  panes: initial.panes,
  focusedPaneKey: initial.focusedPaneKey,
  ratios: initial.ratios,

  openSplitPane: (ref, primaryRef = null) => {
    const targetKey = scopedThreadKey(ref);
    const primaryKey = primaryRef ? scopedThreadKey(primaryRef) : null;
    if (primaryKey !== null && targetKey === primaryKey) {
      set({ focusedPaneKey: null });
      return;
    }
    const current = get().panes;
    if (current.some((pane) => scopedThreadKey(pane) === targetKey)) {
      set({ focusedPaneKey: targetKey });
      return;
    }
    const nextPanes =
      current.length >= MAX_SPLIT_PANES
        ? [...current.slice(0, MAX_SPLIT_PANES - 1), ref]
        : [...current, ref];
    const nextRatios = equalPaneRatios(nextPanes.length + 1);
    writePersistedSplitViewState({ panes: nextPanes, ratios: nextRatios });
    set({ panes: nextPanes, ratios: nextRatios, focusedPaneKey: targetKey });
  },

  toggleSplitPane: (ref, primaryRef = null) => {
    const targetKey = scopedThreadKey(ref);
    const exists = get().panes.some((pane) => scopedThreadKey(pane) === targetKey);
    if (exists) {
      get().closeSplitPane(ref);
    } else {
      get().openSplitPane(ref, primaryRef);
    }
  },

  closeSplitPane: (ref) => {
    const targetKey = scopedThreadKey(ref);
    const current = get().panes;
    const nextPanes = current.filter((pane) => scopedThreadKey(pane) !== targetKey);
    if (nextPanes.length === current.length) return;
    const nextRatios = equalPaneRatios(nextPanes.length + 1);
    const nextFocused = get().focusedPaneKey === targetKey ? null : get().focusedPaneKey;
    writePersistedSplitViewState({ panes: nextPanes, ratios: nextRatios });
    set({ panes: nextPanes, ratios: nextRatios, focusedPaneKey: nextFocused });
  },

  closeAllSplitPanes: () => {
    if (get().panes.length === 0 && get().focusedPaneKey === null) return;
    writePersistedSplitViewState({ panes: [], ratios: [] });
    set({ panes: [], ratios: [], focusedPaneKey: null });
  },

  focusPane: (paneKey) => {
    if (get().focusedPaneKey === paneKey) return;
    set({ focusedPaneKey: paneKey });
  },

  setRatios: (ratios) => {
    const totalPanes = get().panes.length + 1;
    const nextRatios = normalizePaneRatios(ratios, totalPanes);
    writePersistedSplitViewState({ panes: get().panes, ratios: nextRatios });
    set({ ratios: nextRatios });
  },

  resetRatios: () => {
    const totalPanes = get().panes.length + 1;
    const nextRatios = equalPaneRatios(totalPanes);
    writePersistedSplitViewState({ panes: get().panes, ratios: nextRatios });
    set({ ratios: nextRatios });
  },

  promoteSplitPane: (ref, previousPrimaryRef = null) => {
    const targetKey = scopedThreadKey(ref);
    const prevKey = previousPrimaryRef ? scopedThreadKey(previousPrimaryRef) : null;
    const current = get().panes;
    const targetIndex = current.findIndex((pane) => scopedThreadKey(pane) === targetKey);
    if (targetIndex === -1) return;
    const nextPanes = [...current];
    if (
      previousPrimaryRef !== null &&
      prevKey !== null &&
      prevKey !== targetKey &&
      !current.some((pane) => scopedThreadKey(pane) === prevKey)
    ) {
      nextPanes[targetIndex] = previousPrimaryRef;
    } else {
      nextPanes.splice(targetIndex, 1);
    }
    const nextRatios =
      nextPanes.length === current.length
        ? normalizePaneRatios(get().ratios, nextPanes.length + 1)
        : equalPaneRatios(nextPanes.length + 1);
    writePersistedSplitViewState({ panes: nextPanes, ratios: nextRatios });
    set({ panes: nextPanes, ratios: nextRatios, focusedPaneKey: null });
  },
}));
