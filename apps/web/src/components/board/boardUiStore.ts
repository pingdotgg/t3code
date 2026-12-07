import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { BoardCardId, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import type { OpenTasks } from "./boardTasks.logic";

export interface BoardCardKey {
  readonly environmentId: EnvironmentId;
  readonly cardId: BoardCardId;
}

/**
 * Whose open card a board shows: the page's, or one thread's panel. Each thread's panel keeps its
 * own, so switching threads shows each one's card.
 */
export const boardPathKey = (thread: ScopedThreadRef | null) =>
  thread === null ? "page" : `thread:${scopedThreadKey(thread)}`;

export type BoardViewTab = "today" | "board" | "timeline" | "decisions";

/**
 * Board view state shared by the page and every thread's panel, so switching threads keeps the
 * chosen day and the filter. It lasts for the session only.
 */
interface BoardUiState {
  /**
   * The cards opened one from another, the open one last, by `boardPathKey`. Back goes to the one
   * before; from the first, back to the board. A panel with none yet starts from `fallback`.
   */
  readonly cardPaths: Readonly<Record<string, ReadonlyArray<BoardCardKey>>>;
  /** The tab each thread's panel shows, by `boardPathKey`; one never chosen shows the columns. */
  readonly panelViews: Readonly<Record<string, BoardViewTab>>;
  readonly selectedDay: string | null;
  /** A project key ("environmentId:projectId"), "none" for unfiled cards, or null for all. */
  readonly projectFilter: string | null;
  /** A module key ("environmentId:moduleId"), or null for all. */
  readonly moduleFilter: string | null;
  readonly showArchive: boolean;
  readonly showOlderDone: boolean;
  /**
   * The tasks open in each requirement's list, by requirement key. A requirement not here opens
   * its tasks under way; see `openTasksOf`.
   */
  readonly expandedTasks: Readonly<Record<string, OpenTasks>>;
  /** How each requirement shows its tasks, by requirement key; a list unless the user chose. */
  readonly taskViews: Readonly<Record<string, "list" | "graph">>;
  /** Opens a card from a list: its path starts over. Null closes it. */
  openCardDetail: (pathKey: string, key: BoardCardKey | null) => void;
  /** Opens a card from the open one, so back returns there. */
  followCard: (pathKey: string, key: BoardCardKey, fallback?: ReadonlyArray<BoardCardKey>) => void;
  /**
   * Back to the card before, or to the board. Cards gone since they were opened drop off the
   * path first, so one press always moves.
   */
  backFromCard: (
    pathKey: string,
    exists: (key: BoardCardKey) => boolean,
    fallback?: ReadonlyArray<BoardCardKey>,
  ) => void;
  setPanelView: (pathKey: string, view: BoardViewTab) => void;
  selectDay: (day: string | null) => void;
  setProjectFilter: (filter: string | null) => void;
  setModuleFilter: (filter: string | null) => void;
  setShowArchive: (show: boolean) => void;
  setShowOlderDone: (show: boolean) => void;
  /** Opens one more task in a requirement's list, as when a task is opened from elsewhere. */
  setExpandedTask: (requirementKey: string, taskId: string) => void;
  /** The list's own toggle: exactly these tasks are open from now on. */
  setOpenTasks: (requirementKey: string, ids: ReadonlyArray<string>) => void;
  setTaskView: (requirementKey: string, view: "list" | "graph") => void;
}

export const useBoardUiStore = create<BoardUiState>((set) => ({
  cardPaths: {},
  panelViews: {},
  selectedDay: null,
  projectFilter: null,
  moduleFilter: null,
  showArchive: false,
  showOlderDone: false,
  expandedTasks: {},
  taskViews: {},
  openCardDetail: (pathKey, key) =>
    set((state) => ({ cardPaths: { ...state.cardPaths, [pathKey]: key === null ? [] : [key] } })),
  followCard: (pathKey, key, fallback = []) =>
    set((state) => ({
      cardPaths: {
        ...state.cardPaths,
        [pathKey]: followedPath(state.cardPaths[pathKey] ?? fallback, key),
      },
    })),
  backFromCard: (pathKey, exists, fallback = []) =>
    set((state) => ({
      cardPaths: {
        ...state.cardPaths,
        [pathKey]: (state.cardPaths[pathKey] ?? fallback).filter(exists).slice(0, -1),
      },
    })),
  setPanelView: (pathKey, view) =>
    set((state) => ({ panelViews: { ...state.panelViews, [pathKey]: view } })),
  selectDay: (day) => set({ selectedDay: day }),
  setProjectFilter: (filter) => set({ projectFilter: filter }),
  setModuleFilter: (filter) => set({ moduleFilter: filter }),
  setShowArchive: (show) => set({ showArchive: show }),
  setShowOlderDone: (show) => set({ showOlderDone: show }),
  setExpandedTask: (requirementKey, taskId) =>
    set((state) => {
      const chosen = state.expandedTasks[requirementKey];
      const ids = chosen?.ids ?? [];
      return {
        expandedTasks: {
          ...state.expandedTasks,
          [requirementKey]: {
            ids: ids.includes(taskId) ? ids : [...ids, taskId],
            toggled: chosen?.toggled ?? false,
          },
        },
      };
    }),
  setOpenTasks: (requirementKey, ids) =>
    set((state) => ({
      expandedTasks: { ...state.expandedTasks, [requirementKey]: { ids, toggled: true } },
    })),
  setTaskView: (requirementKey, view) =>
    set((state) => ({ taskViews: { ...state.taskViews, [requirementKey]: view } })),
}));

export const sameCardKey = (a: BoardCardKey | null, b: BoardCardKey | null) =>
  a !== null && b !== null && a.environmentId === b.environmentId && a.cardId === b.cardId;

export const cardKeyString = (key: BoardCardKey) => `${key.environmentId}|${key.cardId}`;

/**
 * The path after opening a card from the open one. A card already on the path is gone back to,
 * so going from a task to its requirement and back never piles up.
 */
export function followedPath(
  path: ReadonlyArray<BoardCardKey>,
  key: BoardCardKey,
): ReadonlyArray<BoardCardKey> {
  const at = path.findIndex((entry) => sameCardKey(entry, key));
  return at === -1 ? [...path, key] : path.slice(0, at + 1);
}
