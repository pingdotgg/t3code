import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

export type StudioThreadBucket = "needs-you" | "active" | "idle" | "resolved";

const STUDIO_THREAD_BUCKET_RANK: Record<StudioThreadBucket, number> = {
  "needs-you": 0,
  active: 1,
  idle: 2,
  resolved: 3,
};

export function studioThreadBucket(
  thread: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "settledAt"
  >,
): StudioThreadBucket {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
    return "needs-you";
  }
  if (threadRuntimeIsActive(thread.runtime)) return "active";
  if (thread.settledAt !== null) return "resolved";
  return "idle";
}

/**
 * Matches every child thread belonging to a Studio: threads created directly
 * inside the Studio project plus cross-project tasks delegated from the Studio
 * main chat into a linked coding project.
 */
export function isStudioChildThread(
  thread: Pick<EnvironmentThreadShell, "id" | "environmentId" | "projectId" | "lineage">,
  studio: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly mainThreadId: ThreadId | null;
  },
): boolean {
  if (thread.environmentId !== studio.environmentId) return false;
  if (studio.mainThreadId !== null && thread.id === studio.mainThreadId) return false;
  if (thread.projectId === studio.projectId) return true;
  if (studio.mainThreadId === null) return false;
  return (
    thread.lineage.rootThreadId === studio.mainThreadId ||
    thread.lineage.parentThreadId === studio.mainThreadId
  );
}

/**
 * Collects every scoped thread key owned by active Studios (main chats plus
 * nested child threads) so the sidebar's flat Threads list leaves them out.
 */
export function collectClaimedStudioThreadKeys(
  studios: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly studioMainThreadId?: ThreadId | null | undefined;
  }>,
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "id" | "environmentId" | "projectId" | "lineage">
  >,
): ReadonlyArray<string> {
  if (studios.length === 0) return [];
  const claimed = new Set<string>();
  for (const studio of studios) {
    const mainThreadId = studio.studioMainThreadId ?? null;
    if (mainThreadId !== null) {
      claimed.add(scopedThreadKey(scopeThreadRef(studio.environmentId, mainThreadId)));
    }
    for (const thread of threads) {
      if (
        isStudioChildThread(thread, {
          environmentId: studio.environmentId,
          projectId: studio.id,
          mainThreadId,
        })
      ) {
        claimed.add(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
      }
    }
  }
  return [...claimed].toSorted();
}

export function sortStudioSidebarThreads<
  T extends Pick<
    EnvironmentThreadShell,
    "id" | "updatedAt" | "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "settledAt"
  >,
>(threads: ReadonlyArray<T>): ReadonlyArray<T> {
  return threads.toSorted((left, right) => {
    const rankDiff =
      STUDIO_THREAD_BUCKET_RANK[studioThreadBucket(left)] -
      STUDIO_THREAD_BUCKET_RANK[studioThreadBucket(right)];
    if (rankDiff !== 0) return rankDiff;
    const updatedDiff = right.updatedAt.localeCompare(left.updatedAt);
    if (updatedDiff !== 0) return updatedDiff;
    return left.id.localeCompare(right.id);
  });
}

export function selectVisibleStudioSidebarThreads<
  T extends Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "settledAt"
  >,
>(
  sortedThreads: ReadonlyArray<T>,
  options: {
    readonly expandedAll: boolean;
    readonly activeThreadKey: string | null;
    readonly defaultLimit?: number;
  },
): { readonly visible: ReadonlyArray<T>; readonly hiddenCount: number } {
  const defaultLimit = options.defaultLimit ?? 6;
  if (options.expandedAll || sortedThreads.length <= defaultLimit) {
    return { visible: sortedThreads, hiddenCount: 0 };
  }
  const alwaysIncluded = new Set<string>();
  for (const thread of sortedThreads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const bucket = studioThreadBucket(thread);
    if (bucket === "needs-you" || bucket === "active" || key === options.activeThreadKey) {
      alwaysIncluded.add(key);
    }
  }
  let remainingBudget = Math.max(0, defaultLimit - alwaysIncluded.size);
  const visible: Array<T> = [];
  for (const thread of sortedThreads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (alwaysIncluded.has(key)) {
      visible.push(thread);
      continue;
    }
    if (remainingBudget > 0) {
      visible.push(thread);
      remainingBudget -= 1;
    }
  }
  return { visible, hiddenCount: sortedThreads.length - visible.length };
}
