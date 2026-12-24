import { create } from "zustand";

export interface ThreadSelectionState {
  selectedThreadKeys: ReadonlySet<string>;
  anchorThreadKey: string | null;
  /** What the last range from this anchor added, so the next one can replace it. */
  rangeThreadKeys: ReadonlySet<string>;
}

interface ThreadSelectionStore extends ThreadSelectionState {
  /** The open thread looks selected, so a new selection starts from it. */
  toggleThread: (threadKey: string, openThreadKey?: string | null) => void;
  /** Requires ordered scoped thread keys from the same project. */
  rangeSelectTo: (
    threadKey: string,
    orderedThreadKeys: readonly string[],
    openThreadKey?: string | null,
  ) => void;
  clearSelection: () => void;
  removeFromSelection: (threadKeys: readonly string[]) => void;
  hasSelection: () => boolean;
}

const EMPTY_SET = new Set<string>();

export function getThreadKeysToDeselectAfterDelete(
  selectedThreadKeys: readonly string[],
  deletedThreadKeys: ReadonlySet<string>,
  hasThread: (threadKey: string) => boolean,
): string[] {
  return selectedThreadKeys.filter((key) => deletedThreadKeys.has(key) || !hasThread(key));
}

export const useThreadSelectionStore = create<ThreadSelectionStore>((set, get) => ({
  selectedThreadKeys: EMPTY_SET,
  anchorThreadKey: null,
  rangeThreadKeys: EMPTY_SET,

  toggleThread: (threadKey, openThreadKey = null) => {
    set((state) => {
      const next = new Set(state.selectedThreadKeys);
      if (next.size === 0 && openThreadKey !== null && openThreadKey !== threadKey) {
        next.add(openThreadKey);
        next.add(threadKey);
      } else if (next.has(threadKey)) {
        next.delete(threadKey);
      } else {
        next.add(threadKey);
      }
      const keptAnchor = state.anchorThreadKey === threadKey ? null : state.anchorThreadKey;
      const anchorThreadKey = next.has(threadKey) ? threadKey : keptAnchor;
      return {
        selectedThreadKeys: next,
        anchorThreadKey,
        rangeThreadKeys:
          anchorThreadKey === state.anchorThreadKey ? state.rangeThreadKeys : EMPTY_SET,
      };
    });
  },

  rangeSelectTo: (threadKey, orderedThreadKeys, openThreadKey = null) => {
    set((state) => {
      const anchor = state.selectedThreadKeys.size === 0 ? openThreadKey : state.anchorThreadKey;
      const next = new Set(state.selectedThreadKeys);
      for (const key of state.rangeThreadKeys) next.delete(key);

      const anchorIndex = anchor === null ? -1 : orderedThreadKeys.indexOf(anchor);
      const targetIndex = orderedThreadKeys.indexOf(threadKey);
      if (anchorIndex === -1 || targetIndex === -1) {
        next.add(threadKey);
        return {
          selectedThreadKeys: next,
          anchorThreadKey: threadKey,
          rangeThreadKeys: EMPTY_SET,
        };
      }

      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      const added = orderedThreadKeys.slice(start, end + 1).filter((key) => !next.has(key));
      return {
        selectedThreadKeys: new Set([...next, ...added]),
        anchorThreadKey: anchor,
        rangeThreadKeys: new Set(added),
      };
    });
  },

  clearSelection: () => {
    const state = get();
    if (state.selectedThreadKeys.size === 0 && state.anchorThreadKey === null) return;
    set({ selectedThreadKeys: EMPTY_SET, anchorThreadKey: null, rangeThreadKeys: EMPTY_SET });
  },

  removeFromSelection: (threadKeys) => {
    set((state) => {
      const toRemove = new Set(threadKeys);
      let changed = false;
      const next = new Set<string>();
      for (const key of state.selectedThreadKeys) {
        if (toRemove.has(key)) {
          changed = true;
        } else {
          next.add(key);
        }
      }
      if (!changed) return state;
      const newAnchor =
        state.anchorThreadKey !== null && toRemove.has(state.anchorThreadKey)
          ? null
          : state.anchorThreadKey;
      return {
        selectedThreadKeys: next,
        anchorThreadKey: newAnchor,
        rangeThreadKeys: newAnchor === null ? EMPTY_SET : state.rangeThreadKeys,
      };
    });
  },

  hasSelection: () => get().selectedThreadKeys.size > 0,
}));
