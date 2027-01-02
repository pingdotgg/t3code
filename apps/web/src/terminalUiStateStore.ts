import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createTabMergedStorage } from "./lib/storage";
import {
  isTerminalPaneLayout,
  layoutTerminalIds,
  paneLayout,
  removePaneFromLayout,
  resolveTerminalPaneLayout,
  splitPaneLayout,
  terminalPaneLayoutEqual,
} from "./terminalPaneLayout";
import {
  DEFAULT_THREAD_TERMINAL_HEIGHT,
  DEFAULT_THREAD_TERMINAL_ID,
  MAX_TERMINALS_PER_GROUP,
  type ThreadTerminalGroup,
} from "./types";

interface ThreadTerminalUiState {
  terminalOpen: boolean;
  terminalHeight: number;
  terminalIds: string[];
  activeTerminalId: string;
  terminalGroups: ThreadTerminalGroup[];
  activeTerminalGroupId: string;
}

const TERMINAL_UI_STATE_STORAGE_KEY = "t3code:terminal-state:v1";

interface PersistedTerminalServerObservation {
  ids: string[];
  // Only string snapshotIds are persisted; symbols are dropped on serialization.
  snapshotId?: string | undefined;
}

interface PersistedTerminalUiStateStoreState {
  terminalUiStateByThreadKey?: Record<string, ThreadTerminalUiState>;
  terminalStateByThreadKey?: Record<string, ThreadTerminalUiState>;
  serverObservationsByThreadKey?: Record<string, PersistedTerminalServerObservation>;
}

function migratePersistedTerminalUiStateStoreState(
  persistedState: unknown,
  _version: number,
): {
  terminalUiStateByThreadKey: Record<string, ThreadTerminalUiState>;
  serverObservationsByThreadKey: Record<string, TerminalServerObservation>;
} {
  if (!persistedState || typeof persistedState !== "object") {
    return { terminalUiStateByThreadKey: {}, serverObservationsByThreadKey: {} };
  }

  const candidate = persistedState as PersistedTerminalUiStateStoreState;
  const persistedUiStateByThreadKey =
    candidate.terminalUiStateByThreadKey ?? candidate.terminalStateByThreadKey ?? {};
  // Normalizing gives groups saved before nested splits (version 4) their `layout`.
  const terminalUiStateByThreadKey = Object.fromEntries(
    Object.entries(persistedUiStateByThreadKey)
      .filter(([threadKey]) => parseScopedThreadKey(threadKey))
      .map(([threadKey, state]) => [threadKey, normalizeThreadTerminalUiState(state)]),
  );
  // Keep prior observations so reconcileTerminalIds can tell offline-closed terminals apart.
  const serverObservationsByThreadKey = Object.fromEntries(
    Object.entries(candidate.serverObservationsByThreadKey ?? {})
      .filter(
        ([threadKey, observation]) =>
          parseScopedThreadKey(threadKey) &&
          typeof observation?.snapshotId === "string" &&
          Array.isArray(observation.ids),
      )
      .map(([threadKey, observation]) => [
        threadKey,
        { ids: observation.ids, snapshotId: observation.snapshotId },
      ]),
  );

  return { terminalUiStateByThreadKey, serverObservationsByThreadKey };
}

const terminalUiStateStorage = createTabMergedStorage({
  pairedFields: [["terminalUiStateByThreadKey", "serverObservationsByThreadKey"]],
});

function normalizeTerminalIds(terminalIds: string[]): string[] {
  const normalizedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of terminalIds) {
    const trimmedId = id.trim();
    if (trimmedId.length === 0 || seen.has(trimmedId)) continue;
    seen.add(trimmedId);
    normalizedIds.push(trimmedId);
  }
  return normalizedIds;
}

function fallbackGroupId(terminalId: string): string {
  return `group-${terminalId}`;
}

function assignUniqueGroupId(baseId: string, usedGroupIds: Set<string>): string {
  let candidate = baseId;
  let index = 2;
  while (usedGroupIds.has(candidate)) {
    candidate = `${baseId}-${index}`;
    index += 1;
  }
  usedGroupIds.add(candidate);
  return candidate;
}

function findGroupIndexByTerminalId(
  terminalGroups: ThreadTerminalGroup[],
  terminalId: string,
): number {
  return terminalGroups.findIndex((group) => group.terminalIds.includes(terminalId));
}

function normalizeTerminalGroupIds(terminalIds: string[]): string[] {
  return normalizeTerminalIds(terminalIds);
}

/** A group from before nested splits existed carries `splitDirection` instead of `layout`. */
function legacyGroupDirection(group: ThreadTerminalGroup): "horizontal" | "vertical" {
  const splitDirection = (group as { splitDirection?: unknown }).splitDirection;
  return splitDirection === "vertical" ? "vertical" : "horizontal";
}

function normalizeTerminalGroups(
  terminalGroups: ThreadTerminalGroup[],
  terminalIds: string[],
): ThreadTerminalGroup[] {
  if (terminalIds.length === 0) {
    return [];
  }

  const validTerminalIdSet = new Set(terminalIds);
  const assignedTerminalIds = new Set<string>();
  const nextGroups: ThreadTerminalGroup[] = [];
  const usedGroupIds = new Set<string>();

  for (const group of terminalGroups) {
    const groupTerminalIds = normalizeTerminalGroupIds(group.terminalIds).filter((terminalId) => {
      if (!validTerminalIdSet.has(terminalId)) return false;
      if (assignedTerminalIds.has(terminalId)) return false;
      return true;
    });
    if (groupTerminalIds.length === 0) continue;
    for (const terminalId of groupTerminalIds) {
      assignedTerminalIds.add(terminalId);
    }
    const baseGroupId =
      group.id.trim().length > 0
        ? group.id.trim()
        : fallbackGroupId(groupTerminalIds[0] ?? terminalIds[0] ?? "");
    const layout = resolveTerminalPaneLayout(
      group.layout,
      groupTerminalIds,
      legacyGroupDirection(group),
    );
    nextGroups.push({
      id: assignUniqueGroupId(baseGroupId, usedGroupIds),
      terminalIds: layoutTerminalIds(layout),
      layout,
    });
  }

  for (const terminalId of terminalIds) {
    if (assignedTerminalIds.has(terminalId)) continue;
    nextGroups.push({
      id: assignUniqueGroupId(fallbackGroupId(terminalId), usedGroupIds),
      terminalIds: [terminalId],
      layout: paneLayout(terminalId),
    });
  }

  return nextGroups;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function terminalGroupsEqual(left: ThreadTerminalGroup[], right: ThreadTerminalGroup[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftGroup = left[index];
    const rightGroup = right[index];
    if (!leftGroup || !rightGroup) return false;
    if (leftGroup.id !== rightGroup.id) return false;
    // Legacy input reaching normalize has no `layout` yet.
    if (!isTerminalPaneLayout(leftGroup.layout) || !isTerminalPaneLayout(rightGroup.layout)) {
      return false;
    }
    if (!terminalPaneLayoutEqual(leftGroup.layout, rightGroup.layout)) return false;
  }
  return true;
}

function threadTerminalUiStateEqual(
  left: ThreadTerminalUiState,
  right: ThreadTerminalUiState,
): boolean {
  return (
    left.terminalOpen === right.terminalOpen &&
    left.terminalHeight === right.terminalHeight &&
    left.activeTerminalId === right.activeTerminalId &&
    left.activeTerminalGroupId === right.activeTerminalGroupId &&
    arraysEqual(left.terminalIds, right.terminalIds) &&
    terminalGroupsEqual(left.terminalGroups, right.terminalGroups)
  );
}

const DEFAULT_THREAD_TERMINAL_UI_STATE: ThreadTerminalUiState = Object.freeze({
  terminalOpen: false,
  terminalHeight: DEFAULT_THREAD_TERMINAL_HEIGHT,
  terminalIds: [],
  activeTerminalId: "",
  terminalGroups: [],
  activeTerminalGroupId: "",
});

function createDefaultThreadTerminalUiState(): ThreadTerminalUiState {
  return {
    ...DEFAULT_THREAD_TERMINAL_UI_STATE,
    terminalIds: [...DEFAULT_THREAD_TERMINAL_UI_STATE.terminalIds],
    terminalGroups: copyTerminalGroups(DEFAULT_THREAD_TERMINAL_UI_STATE.terminalGroups),
  };
}

function getDefaultThreadTerminalUiState(): ThreadTerminalUiState {
  return DEFAULT_THREAD_TERMINAL_UI_STATE;
}

function normalizeThreadTerminalUiState(state: ThreadTerminalUiState): ThreadTerminalUiState {
  const nextTerminalIds = normalizeTerminalIds(state.terminalIds);
  const activeTerminalId = nextTerminalIds.includes(state.activeTerminalId)
    ? state.activeTerminalId
    : (nextTerminalIds[0] ?? "");
  const terminalGroups = normalizeTerminalGroups(state.terminalGroups, nextTerminalIds);
  const activeGroupIdFromState = terminalGroups.some(
    (group) => group.id === state.activeTerminalGroupId,
  )
    ? state.activeTerminalGroupId
    : null;
  const activeGroupIdFromTerminal =
    terminalGroups.find((group) => group.terminalIds.includes(activeTerminalId))?.id ?? null;

  const normalized: ThreadTerminalUiState = {
    terminalOpen: state.terminalOpen,
    terminalHeight:
      Number.isFinite(state.terminalHeight) && state.terminalHeight > 0
        ? state.terminalHeight
        : DEFAULT_THREAD_TERMINAL_HEIGHT,
    terminalIds: nextTerminalIds,
    activeTerminalId,
    terminalGroups,
    activeTerminalGroupId:
      activeGroupIdFromState ?? activeGroupIdFromTerminal ?? terminalGroups[0]?.id ?? "",
  };
  return threadTerminalUiStateEqual(state, normalized) ? state : normalized;
}

function isDefaultThreadTerminalUiState(state: ThreadTerminalUiState): boolean {
  const normalized = normalizeThreadTerminalUiState(state);
  return threadTerminalUiStateEqual(normalized, DEFAULT_THREAD_TERMINAL_UI_STATE);
}

function isValidTerminalId(terminalId: string): boolean {
  return terminalId.trim().length > 0;
}

function terminalThreadKey(threadRef: ScopedThreadRef): string {
  return scopedThreadKey(threadRef);
}

function copyTerminalGroups(groups: ThreadTerminalGroup[]): ThreadTerminalGroup[] {
  return groups.map((group) => ({
    id: group.id,
    terminalIds: [...group.terminalIds],
    layout: group.layout,
  }));
}

function upsertTerminalIntoGroups(
  state: ThreadTerminalUiState,
  terminalId: string,
  mode: "split" | "new",
  splitDirection: "horizontal" | "vertical" = "horizontal",
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  const effectiveMode: "split" | "new" = normalized.terminalIds.length === 0 ? "new" : mode;
  if (!isValidTerminalId(terminalId)) {
    return normalized;
  }

  const isNewTerminal = !normalized.terminalIds.includes(terminalId);
  const terminalIds = isNewTerminal
    ? [...normalized.terminalIds, terminalId]
    : normalized.terminalIds;
  const terminalGroups = copyTerminalGroups(normalized.terminalGroups);

  const existingGroupIndex = findGroupIndexByTerminalId(terminalGroups, terminalId);
  if (existingGroupIndex >= 0) {
    const existingGroup = terminalGroups[existingGroupIndex]!;
    const nextLayout = removePaneFromLayout(existingGroup.layout, terminalId);
    if (nextLayout === null) {
      terminalGroups.splice(existingGroupIndex, 1);
    } else {
      terminalGroups[existingGroupIndex] = {
        id: existingGroup.id,
        terminalIds: layoutTerminalIds(nextLayout),
        layout: nextLayout,
      };
    }
  }

  if (effectiveMode === "new") {
    const usedGroupIds = new Set(terminalGroups.map((group) => group.id));
    const nextGroupId = assignUniqueGroupId(fallbackGroupId(terminalId), usedGroupIds);
    terminalGroups.push({
      id: nextGroupId,
      terminalIds: [terminalId],
      layout: paneLayout(terminalId),
    });
    return normalizeThreadTerminalUiState({
      ...normalized,
      terminalOpen: true,
      terminalIds,
      activeTerminalId: terminalId,
      terminalGroups,
      activeTerminalGroupId: nextGroupId,
    });
  }

  let activeGroupIndex = terminalGroups.findIndex(
    (group) => group.id === normalized.activeTerminalGroupId,
  );
  if (activeGroupIndex < 0) {
    activeGroupIndex = findGroupIndexByTerminalId(terminalGroups, normalized.activeTerminalId);
  }
  if (activeGroupIndex < 0) {
    const usedGroupIds = new Set(terminalGroups.map((group) => group.id));
    const nextGroupId = assignUniqueGroupId(
      fallbackGroupId(normalized.activeTerminalId),
      usedGroupIds,
    );
    terminalGroups.push({
      id: nextGroupId,
      terminalIds: [normalized.activeTerminalId],
      layout: paneLayout(normalized.activeTerminalId),
    });
    activeGroupIndex = terminalGroups.length - 1;
  }

  const destinationGroup = terminalGroups[activeGroupIndex];
  if (!destinationGroup) {
    return normalized;
  }
  const destinationTerminalIdSet = new Set(destinationGroup.terminalIds);

  if (
    isNewTerminal &&
    !destinationTerminalIdSet.has(terminalId) &&
    destinationGroup.terminalIds.length >= MAX_TERMINALS_PER_GROUP
  ) {
    return normalized;
  }

  if (!destinationTerminalIdSet.has(terminalId)) {
    const nextLayout = splitPaneLayout(
      destinationGroup.layout,
      normalized.activeTerminalId,
      terminalId,
      splitDirection,
    );
    destinationGroup.layout = nextLayout;
    destinationGroup.terminalIds = layoutTerminalIds(nextLayout);
  }

  return normalizeThreadTerminalUiState({
    ...normalized,
    terminalOpen: true,
    terminalIds,
    activeTerminalId: terminalId,
    terminalGroups,
    activeTerminalGroupId: destinationGroup.id,
  });
}

function setThreadTerminalOpen(state: ThreadTerminalUiState, open: boolean): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (open && normalized.terminalIds.length === 0) {
    return upsertTerminalIntoGroups(normalized, DEFAULT_THREAD_TERMINAL_ID, "new");
  }
  if (normalized.terminalOpen === open) return normalized;
  return { ...normalized, terminalOpen: open };
}

function setThreadTerminalHeight(
  state: ThreadTerminalUiState,
  height: number,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (!Number.isFinite(height) || height <= 0 || normalized.terminalHeight === height) {
    return normalized;
  }
  return { ...normalized, terminalHeight: height };
}

function splitThreadTerminal(
  state: ThreadTerminalUiState,
  terminalId: string,
  direction: "horizontal" | "vertical" = "horizontal",
): ThreadTerminalUiState {
  return upsertTerminalIntoGroups(state, terminalId, "split", direction);
}

function newThreadTerminal(
  state: ThreadTerminalUiState,
  terminalId: string,
): ThreadTerminalUiState {
  return upsertTerminalIntoGroups(state, terminalId, "new");
}

function setThreadActiveTerminal(
  state: ThreadTerminalUiState,
  terminalId: string,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (!normalized.terminalIds.includes(terminalId)) {
    return normalized;
  }
  const activeTerminalGroupId =
    normalized.terminalGroups.find((group) => group.terminalIds.includes(terminalId))?.id ??
    normalized.activeTerminalGroupId;
  if (
    normalized.activeTerminalId === terminalId &&
    normalized.activeTerminalGroupId === activeTerminalGroupId
  ) {
    return normalized;
  }
  return {
    ...normalized,
    activeTerminalId: terminalId,
    activeTerminalGroupId,
  };
}

export function drawerTerminalOrder(drawerState: ThreadTerminalUiState): string[] {
  const terminalOrder = new Map(drawerState.terminalIds.map((id, index) => [id, index]));
  const groupRank = (ids: readonly string[]) =>
    Math.min(...ids.map((id) => terminalOrder.get(id) ?? Number.POSITIVE_INFINITY));
  return drawerState.terminalGroups
    .toSorted((left, right) => groupRank(left.terminalIds) - groupRank(right.terminalIds))
    .flatMap((group) => group.terminalIds);
}

function closeThreadTerminal(
  state: ThreadTerminalUiState,
  terminalId: string,
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  if (!normalized.terminalIds.includes(terminalId)) {
    return normalized;
  }

  const ordered = drawerTerminalOrder(normalized);
  const remainingTerminalIds = ordered.filter((id) => id !== terminalId);
  if (remainingTerminalIds.length === 0) {
    return {
      ...createDefaultThreadTerminalUiState(),
      terminalHeight: normalized.terminalHeight,
    };
  }

  const closedTerminalIndex = ordered.indexOf(terminalId);
  const groupTerminalIds =
    normalized.terminalGroups.find((group) => group.terminalIds.includes(terminalId))
      ?.terminalIds ?? [];
  const groupIndex = groupTerminalIds.indexOf(terminalId);
  const nextActiveTerminalId =
    normalized.activeTerminalId === terminalId
      ? (groupTerminalIds[groupIndex + 1] ??
        groupTerminalIds[groupIndex - 1] ??
        remainingTerminalIds[Math.min(closedTerminalIndex, remainingTerminalIds.length - 1)] ??
        remainingTerminalIds[0] ??
        "")
      : normalized.activeTerminalId;

  const terminalGroups: ThreadTerminalGroup[] = [];
  for (const group of normalized.terminalGroups) {
    const nextLayout = removePaneFromLayout(group.layout, terminalId);
    if (nextLayout !== null) {
      terminalGroups.push({
        id: group.id,
        terminalIds: layoutTerminalIds(nextLayout),
        layout: nextLayout,
      });
    }
  }

  const nextActiveTerminalGroupId =
    terminalGroups.find((group) => group.terminalIds.includes(nextActiveTerminalId))?.id ??
    terminalGroups[0]?.id ??
    fallbackGroupId(nextActiveTerminalId);

  return normalizeThreadTerminalUiState({
    terminalOpen: normalized.terminalOpen,
    terminalHeight: normalized.terminalHeight,
    terminalIds: remainingTerminalIds,
    activeTerminalId: nextActiveTerminalId,
    terminalGroups,
    activeTerminalGroupId: nextActiveTerminalGroupId,
  });
}

function reconcileThreadTerminalSessionIds(
  state: ThreadTerminalUiState,
  serverIds: string[],
  previousServerIds: readonly string[],
): ThreadTerminalUiState {
  const normalized = normalizeThreadTerminalUiState(state);
  const serverIdSet = new Set(serverIds);
  const localIdSet = new Set(normalized.terminalIds);
  const added = serverIds.filter((id) => !localIdSet.has(id));
  let next =
    added.length === 0
      ? normalized
      : normalizeThreadTerminalUiState({
          ...normalized,
          terminalIds: [...normalized.terminalIds, ...added],
        });

  for (const id of previousServerIds) {
    if (id !== normalized.activeTerminalId && !serverIdSet.has(id)) {
      next = closeThreadTerminal(next, id);
    }
  }
  if (
    !serverIdSet.has(normalized.activeTerminalId) &&
    previousServerIds.includes(normalized.activeTerminalId)
  ) {
    next = closeThreadTerminal(next, normalized.activeTerminalId);
  }
  return next;
}

export function selectThreadTerminalUiState(
  terminalUiStateByThreadKey: Record<string, ThreadTerminalUiState>,
  threadRef: ScopedThreadRef | null | undefined,
): ThreadTerminalUiState {
  if (!threadRef || threadRef.threadId.length === 0) {
    return getDefaultThreadTerminalUiState();
  }
  return (
    terminalUiStateByThreadKey[terminalThreadKey(threadRef)] ?? getDefaultThreadTerminalUiState()
  );
}

function updateTerminalUiStateByThreadKey(
  terminalUiStateByThreadKey: Record<string, ThreadTerminalUiState>,
  threadRef: ScopedThreadRef,
  updater: (state: ThreadTerminalUiState) => ThreadTerminalUiState,
): Record<string, ThreadTerminalUiState> {
  if (threadRef.threadId.length === 0) {
    return terminalUiStateByThreadKey;
  }

  const threadKey = terminalThreadKey(threadRef);
  const current = selectThreadTerminalUiState(terminalUiStateByThreadKey, threadRef);
  const next = updater(current);
  if (next === current) {
    return terminalUiStateByThreadKey;
  }

  if (isDefaultThreadTerminalUiState(next)) {
    if (terminalUiStateByThreadKey[threadKey] === undefined) {
      return terminalUiStateByThreadKey;
    }
    const { [threadKey]: _removed, ...rest } = terminalUiStateByThreadKey;
    return rest;
  }

  return {
    ...terminalUiStateByThreadKey,
    [threadKey]: next,
  };
}

function updateSuppressedTerminalId(
  suppressedTerminalIdsByThreadKey: Record<string, string[]>,
  threadRef: ScopedThreadRef,
  terminalId: string,
  suppressed: boolean,
): Record<string, string[]> {
  const normalizedTerminalId = terminalId.trim();
  if (normalizedTerminalId.length === 0) {
    return suppressedTerminalIdsByThreadKey;
  }
  const threadKey = terminalThreadKey(threadRef);
  const currentIds = suppressedTerminalIdsByThreadKey[threadKey] ?? [];
  const currentlySuppressed = currentIds.includes(normalizedTerminalId);
  if (currentlySuppressed === suppressed) {
    return suppressedTerminalIdsByThreadKey;
  }
  if (suppressed) {
    return {
      ...suppressedTerminalIdsByThreadKey,
      [threadKey]: [...currentIds, normalizedTerminalId],
    };
  }

  const remainingIds = currentIds.filter((id) => id !== normalizedTerminalId);
  if (remainingIds.length > 0) {
    return {
      ...suppressedTerminalIdsByThreadKey,
      [threadKey]: remainingIds,
    };
  }
  return removeRecordEntry(suppressedTerminalIdsByThreadKey, threadKey);
}

function removeRecordEntry<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (record[key] === undefined) {
    return record;
  }
  const { [key]: _removed, ...remaining } = record;
  return remaining;
}

interface TerminalServerObservation {
  readonly ids: string[];
  readonly snapshotId: string | symbol | undefined;
}

function forgetObservedTerminalId(
  serverObservationsByThreadKey: Record<string, TerminalServerObservation>,
  threadKey: string,
  terminalId: string,
): Record<string, TerminalServerObservation> {
  const observation = serverObservationsByThreadKey[threadKey];
  if (!observation?.ids.includes(terminalId)) {
    return serverObservationsByThreadKey;
  }
  const ids = observation.ids.filter((id) => id !== terminalId);
  if (ids.length === 0) {
    return removeRecordEntry(serverObservationsByThreadKey, threadKey);
  }
  return { ...serverObservationsByThreadKey, [threadKey]: { ...observation, ids } };
}

interface TerminalUiStateStoreState {
  serverObservationsByThreadKey: Record<string, TerminalServerObservation>;
  terminalUiStateByThreadKey: Record<string, ThreadTerminalUiState>;
  suppressedTerminalIdsByThreadKey: Record<string, string[]>;
  setTerminalOpen: (threadRef: ScopedThreadRef, open: boolean) => void;
  setTerminalHeight: (threadRef: ScopedThreadRef, height: number) => void;
  splitTerminal: (threadRef: ScopedThreadRef, terminalId: string) => void;
  splitTerminalVertical: (threadRef: ScopedThreadRef, terminalId: string) => void;
  newTerminal: (threadRef: ScopedThreadRef, terminalId: string) => void;
  ensureTerminal: (
    threadRef: ScopedThreadRef,
    terminalId: string,
    options?: { open?: boolean; active?: boolean },
  ) => void;
  setActiveTerminal: (threadRef: ScopedThreadRef, terminalId: string) => void;
  closeTerminal: (threadRef: ScopedThreadRef, terminalId: string) => void;
  reconcileTerminalIds: (
    threadRef: ScopedThreadRef,
    serverIds: string[],
    snapshotId?: string | symbol,
  ) => void;
  clearTerminalUiState: (threadRef: ScopedThreadRef) => void;
  removeTerminalUiState: (threadRef: ScopedThreadRef) => void;
  removeOrphanedTerminalUiStates: (activeThreadKeys: Set<string>) => void;
}

export const useTerminalUiStateStore = create<TerminalUiStateStoreState>()(
  persist(
    (set, get) => {
      const removeTerminalUiState = (threadRef: ScopedThreadRef) => {
        const threadKey = terminalThreadKey(threadRef);
        terminalUiStateStorage.claim(threadKey);
        set((state) => {
          if (
            state.terminalUiStateByThreadKey[threadKey] === undefined &&
            state.suppressedTerminalIdsByThreadKey[threadKey] === undefined &&
            state.serverObservationsByThreadKey[threadKey] === undefined
          ) {
            return state;
          }
          return {
            terminalUiStateByThreadKey: removeRecordEntry(
              state.terminalUiStateByThreadKey,
              threadKey,
            ),
            suppressedTerminalIdsByThreadKey: removeRecordEntry(
              state.suppressedTerminalIdsByThreadKey,
              threadKey,
            ),
            serverObservationsByThreadKey: removeRecordEntry(
              state.serverObservationsByThreadKey,
              threadKey,
            ),
          };
        });
      };

      const updateTerminal = (
        threadRef: ScopedThreadRef,
        updater: (state: ThreadTerminalUiState) => ThreadTerminalUiState,
        suppression?: { terminalId: string; suppressed: boolean },
      ) => {
        set((state) => {
          const nextTerminalUiStateByThreadKey = updateTerminalUiStateByThreadKey(
            state.terminalUiStateByThreadKey,
            threadRef,
            updater,
          );
          const nextSuppressedTerminalIdsByThreadKey = suppression
            ? updateSuppressedTerminalId(
                state.suppressedTerminalIdsByThreadKey,
                threadRef,
                suppression.terminalId,
                suppression.suppressed,
              )
            : state.suppressedTerminalIdsByThreadKey;
          // A listing from before this client placed the id is about an earlier terminal, so it
          // must not make reconcile close the new one.
          const nextServerObservationsByThreadKey =
            suppression &&
            !suppression.suppressed &&
            !selectThreadTerminalUiState(
              state.terminalUiStateByThreadKey,
              threadRef,
            ).terminalIds.includes(suppression.terminalId)
              ? forgetObservedTerminalId(
                  state.serverObservationsByThreadKey,
                  terminalThreadKey(threadRef),
                  suppression.terminalId,
                )
              : state.serverObservationsByThreadKey;
          if (
            nextTerminalUiStateByThreadKey === state.terminalUiStateByThreadKey &&
            nextSuppressedTerminalIdsByThreadKey === state.suppressedTerminalIdsByThreadKey &&
            nextServerObservationsByThreadKey === state.serverObservationsByThreadKey
          ) {
            return state;
          }
          return {
            terminalUiStateByThreadKey: nextTerminalUiStateByThreadKey,
            suppressedTerminalIdsByThreadKey: nextSuppressedTerminalIdsByThreadKey,
            serverObservationsByThreadKey: nextServerObservationsByThreadKey,
          };
        });
      };

      return {
        terminalUiStateByThreadKey: {},
        serverObservationsByThreadKey: {},
        suppressedTerminalIdsByThreadKey: {},
        setTerminalOpen: (threadRef, open) => {
          const terminalState = selectThreadTerminalUiState(
            get().terminalUiStateByThreadKey,
            threadRef,
          );
          updateTerminal(
            threadRef,
            (state) => setThreadTerminalOpen(state, open),
            open && terminalState.terminalIds.length === 0
              ? { terminalId: DEFAULT_THREAD_TERMINAL_ID, suppressed: false }
              : undefined,
          );
        },
        setTerminalHeight: (threadRef, height) =>
          updateTerminal(threadRef, (state) => setThreadTerminalHeight(state, height)),
        splitTerminal: (threadRef, terminalId) =>
          updateTerminal(threadRef, (state) => splitThreadTerminal(state, terminalId), {
            terminalId,
            suppressed: false,
          }),
        splitTerminalVertical: (threadRef, terminalId) =>
          updateTerminal(threadRef, (state) => splitThreadTerminal(state, terminalId, "vertical"), {
            terminalId,
            suppressed: false,
          }),
        newTerminal: (threadRef, terminalId) =>
          updateTerminal(threadRef, (state) => newThreadTerminal(state, terminalId), {
            terminalId,
            suppressed: false,
          }),
        ensureTerminal: (threadRef, terminalId, options) =>
          updateTerminal(
            threadRef,
            (state) => {
              let nextState = state;
              if (!state.terminalIds.includes(terminalId)) {
                nextState = newThreadTerminal(nextState, terminalId);
              }
              if (options?.active === false) {
                nextState = {
                  ...nextState,
                  activeTerminalId: state.activeTerminalId,
                  activeTerminalGroupId: state.activeTerminalGroupId,
                };
              }
              if (options?.active ?? true) {
                nextState = setThreadActiveTerminal(nextState, terminalId);
              }
              if (options?.open) {
                nextState = setThreadTerminalOpen(nextState, true);
              }
              return normalizeThreadTerminalUiState(nextState);
            },
            { terminalId, suppressed: false },
          ),
        setActiveTerminal: (threadRef, terminalId) =>
          updateTerminal(threadRef, (state) => setThreadActiveTerminal(state, terminalId)),
        closeTerminal: (threadRef, terminalId) =>
          updateTerminal(threadRef, (state) => closeThreadTerminal(state, terminalId), {
            terminalId,
            suppressed: true,
          }),
        reconcileTerminalIds: (threadRef, serverIds, snapshotId) => {
          if (threadRef.threadId.length === 0) return;
          const threadKey = terminalThreadKey(threadRef);
          const state = get();
          const previous = state.serverObservationsByThreadKey[threadKey];
          const suppressedIds = new Set(state.suppressedTerminalIdsByThreadKey[threadKey]);
          const terminalUiStateByThreadKey = updateTerminalUiStateByThreadKey(
            state.terminalUiStateByThreadKey,
            threadRef,
            (terminalState) =>
              reconcileThreadTerminalSessionIds(
                terminalState,
                serverIds.filter((id) => !suppressedIds.has(id)),
                // A different manager can start empty before old sessions reattach.
                previous?.snapshotId === snapshotId ? (previous?.ids ?? []) : [],
              ),
          );
          // Metadata is ordered by activity, which does not change which terminals were seen.
          const observedIds = [...serverIds].sort();
          let serverObservationsByThreadKey = state.serverObservationsByThreadKey;
          if (observedIds.length === 0) {
            serverObservationsByThreadKey = removeRecordEntry(
              serverObservationsByThreadKey,
              threadKey,
            );
          } else if (
            !previous ||
            previous.snapshotId !== snapshotId ||
            !arraysEqual(previous.ids, observedIds)
          ) {
            serverObservationsByThreadKey = {
              ...serverObservationsByThreadKey,
              [threadKey]: { ids: observedIds, snapshotId },
            };
          }
          if (
            terminalUiStateByThreadKey !== state.terminalUiStateByThreadKey ||
            serverObservationsByThreadKey !== state.serverObservationsByThreadKey
          ) {
            set({ terminalUiStateByThreadKey, serverObservationsByThreadKey });
          }
        },
        clearTerminalUiState: removeTerminalUiState,
        removeTerminalUiState,
        removeOrphanedTerminalUiStates: (activeThreadKeys) =>
          set((state) => {
            const orphanedIds = new Set(
              [
                ...Object.keys(state.terminalUiStateByThreadKey),
                ...Object.keys(state.suppressedTerminalIdsByThreadKey),
                ...Object.keys(state.serverObservationsByThreadKey),
              ].filter((key) => !activeThreadKeys.has(key)),
            );
            if (orphanedIds.size === 0) {
              return state;
            }
            const nextTerminalUiStateByThreadKey = { ...state.terminalUiStateByThreadKey };
            const nextSuppressedTerminalIdsByThreadKey = {
              ...state.suppressedTerminalIdsByThreadKey,
            };
            const serverObservationsByThreadKey = { ...state.serverObservationsByThreadKey };
            for (const id of orphanedIds) {
              delete nextTerminalUiStateByThreadKey[id];
              delete nextSuppressedTerminalIdsByThreadKey[id];
              delete serverObservationsByThreadKey[id];
            }
            return {
              terminalUiStateByThreadKey: nextTerminalUiStateByThreadKey,
              suppressedTerminalIdsByThreadKey: nextSuppressedTerminalIdsByThreadKey,
              serverObservationsByThreadKey,
            };
          }),
      };
    },
    {
      name: TERMINAL_UI_STATE_STORAGE_KEY,
      version: 5,
      storage: terminalUiStateStorage,
      migrate: migratePersistedTerminalUiStateStoreState,
      partialize: (state) => ({
        terminalUiStateByThreadKey: state.terminalUiStateByThreadKey,
        serverObservationsByThreadKey: Object.fromEntries(
          Object.entries(state.serverObservationsByThreadKey).filter(
            ([, observation]) => typeof observation.snapshotId === "string",
          ),
        ),
      }),
    },
  ),
);
