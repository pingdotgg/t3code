import type { EnvironmentId, PullRequestRef } from "@t3tools/contracts";
import { create } from "zustand";

import type { PullRequestDetailTab } from "~/rightPanelStore";

import { pullRequestReviewKey } from "../pullRequestReviewStore";

export interface GuideRunWatch {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly title: string | null;
  readonly previousGuideAt: string | null;
  readonly previousFailedAt: string | null;
  readonly since: number;
  /**
   * Registered from a server answer that reports the run as Running. The guide atom still holds
   * the previous answer then, and its outcome belongs to an earlier run.
   */
  readonly answeredRunning?: boolean;
}

export interface GuideProgress {
  readonly position: number;
  readonly seen: ReadonlySet<number>;
}

const NO_PROGRESS: GuideProgress = { position: 0, seen: new Set() };
const MAX_PAGE_DETAIL_TABS = 100;

interface GuideRunStoreState {
  readonly watches: Readonly<Record<string, GuideRunWatch>>;
  /** The tab the pull requests page shows, keyed by pull request (run key). */
  readonly pageDetailTabs: Readonly<Record<string, PullRequestDetailTab>>;
  readonly progress: Readonly<Record<string, GuideProgress>>;
  readonly setProgress: (key: string, change: (current: GuideProgress) => GuideProgress) => void;
  readonly watch: (watch: GuideRunWatch) => void;
  readonly settle: (key: string) => void;
  readonly showPageDetailTab: (key: string, tab: PullRequestDetailTab) => void;
}

export function guideRunKey(environmentId: EnvironmentId, reference: PullRequestRef): string {
  return `${environmentId}:${pullRequestReviewKey(reference)}`;
}

export const useGuideRunStore = create<GuideRunStoreState>()((set) => ({
  watches: {},
  pageDetailTabs: {},
  progress: {},
  setProgress: (key, change) =>
    set((state) => ({
      progress: { ...state.progress, [key]: change(state.progress[key] ?? NO_PROGRESS) },
    })),
  watch: (watch) =>
    set((state) => {
      const key = guideRunKey(watch.environmentId, watch.reference);
      if (state.watches[key] !== undefined) return state;
      return { watches: { ...state.watches, [key]: watch } };
    }),
  settle: (key) =>
    set((state) => {
      if (state.watches[key] === undefined) return state;
      const { [key]: _settled, ...watches } = state.watches;
      return { watches };
    }),
  showPageDetailTab: (key, tab) =>
    set((state) => {
      if (state.pageDetailTabs[key] === tab) return state;
      const next = { ...state.pageDetailTabs };
      delete next[key];
      next[key] = tab;
      const keys = Object.keys(next);
      if (keys.length > MAX_PAGE_DETAIL_TABS) {
        for (const oldest of keys.slice(0, keys.length - MAX_PAGE_DETAIL_TABS)) {
          delete next[oldest];
        }
      }
      return { pageDetailTabs: next };
    }),
}));

export function guideProgressKey(runKey: string, headSha: string): string {
  return `${runKey}:${headSha}`;
}

export function useGuideProgress(key: string): GuideProgress {
  return useGuideRunStore((state) => state.progress[key] ?? NO_PROGRESS);
}
