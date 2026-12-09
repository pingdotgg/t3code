import type { ScopedThreadRef, ThreadIssueLink } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";

import type { ReviewPass } from "./recipes.logic";

/** What a recipe asks of the first send from the thread it prepared. */
export interface PendingRecipe {
  readonly linkPullRequestUrl?: string;
  readonly linkIssue?: Omit<ThreadIssueLink, "source" | "linkedAt">;
  /** The head the prepared review prompt names, recorded as reviewed once it is sent. */
  readonly reviewPass?: { readonly pullRequestUrl: string; readonly headSha: string };
}

const threadKey = (ref: ScopedThreadRef) => `${ref.environmentId}\u0000${ref.threadId}`;

// Kept in memory: a reload before the send drops the binding, and the prompt stays in the draft.
const pendingByThread = new Map<string, PendingRecipe>();

/** A draft can collect several recipes before its send; each keeps its link, the latest pass wins. */
export function setPendingRecipe(ref: ScopedThreadRef, recipe: PendingRecipe): void {
  const key = threadKey(ref);
  pendingByThread.set(key, { ...pendingByThread.get(key), ...recipe });
}

export function takePendingRecipe(ref: ScopedThreadRef): PendingRecipe | undefined {
  const key = threadKey(ref);
  const recipe = pendingByThread.get(key);
  pendingByThread.delete(key);
  return recipe;
}

export const reviewPassKey = (url: string) => url.trim().replace(/\/+$/u, "").toLowerCase();

interface ReviewPassStore {
  /** Per pull request URL, the last head a review prompt was sent for. */
  readonly passes: Readonly<Record<string, ReviewPass>>;
  readonly record: (pullRequestUrl: string, pass: ReviewPass) => void;
}

export const useReviewPassStore = create<ReviewPassStore>()(
  persist(
    (set) => ({
      passes: {},
      record: (pullRequestUrl, pass) =>
        set((state) => ({ passes: { ...state.passes, [reviewPassKey(pullRequestUrl)]: pass } })),
    }),
    {
      name: "t3code:review-passes:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);

export function readReviewPass(pullRequestUrl: string): ReviewPass | undefined {
  return useReviewPassStore.getState().passes[reviewPassKey(pullRequestUrl)];
}
