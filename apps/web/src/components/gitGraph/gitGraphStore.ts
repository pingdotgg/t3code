import type { GitGraphPaginationState } from "@t3tools/client-runtime/git-graph";
import type { ReviewCommitGraphScope } from "@t3tools/contracts/review";
import { create } from "zustand";

export interface GitGraphThreadState {
  readonly scope: ReviewCommitGraphScope;
  readonly pagination: GitGraphPaginationState | null;
  readonly focusedIndex: number;
  readonly scrollOffset: number;
}

const DEFAULT_THREAD_STATE: GitGraphThreadState = {
  scope: "head",
  pagination: null,
  focusedIndex: 0,
  scrollOffset: 0,
};

interface GitGraphStoreState {
  byThreadKey: Record<string, GitGraphThreadState>;
  setScope: (threadKey: string, scope: ReviewCommitGraphScope) => void;
  setPagination: (threadKey: string, pagination: GitGraphPaginationState | null) => void;
  setFocusedIndex: (threadKey: string, focusedIndex: number) => void;
  setScrollOffset: (threadKey: string, scrollOffset: number) => void;
}

function updateThread(
  byThreadKey: Record<string, GitGraphThreadState>,
  threadKey: string,
  patch: Partial<GitGraphThreadState>,
): Record<string, GitGraphThreadState> {
  const previous = byThreadKey[threadKey] ?? DEFAULT_THREAD_STATE;
  return {
    ...byThreadKey,
    [threadKey]: { ...previous, ...patch },
  };
}

export const useGitGraphStore = create<GitGraphStoreState>((set) => ({
  byThreadKey: {},
  setScope: (threadKey, scope) =>
    set((state) => ({
      byThreadKey: updateThread(state.byThreadKey, threadKey, {
        scope,
        pagination: null,
        focusedIndex: 0,
        scrollOffset: 0,
      }),
    })),
  setPagination: (threadKey, pagination) =>
    set((state) => ({
      byThreadKey: updateThread(state.byThreadKey, threadKey, { pagination }),
    })),
  setFocusedIndex: (threadKey, focusedIndex) =>
    set((state) => ({
      byThreadKey: updateThread(state.byThreadKey, threadKey, { focusedIndex }),
    })),
  setScrollOffset: (threadKey, scrollOffset) =>
    set((state) => ({
      byThreadKey: updateThread(state.byThreadKey, threadKey, { scrollOffset }),
    })),
}));

export function selectGitGraphThreadState(
  state: GitGraphStoreState,
  threadKey: string,
): GitGraphThreadState {
  return state.byThreadKey[threadKey] ?? DEFAULT_THREAD_STATE;
}
