import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import {
  resolveThreadStatusLabel,
  type ThreadStatusLabelEntry,
  type ThreadStatusLabelKind,
} from "~/sidebarThreadRow/ThreadStatusLabel";

export type StudioThreadBucket = "needs-you" | "active" | "idle" | "resolved";

export type StudioThreadStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "runtime"
  | "settledAt"
  | "latestRun"
  | "lastVisitedAt"
> &
  Partial<
    Pick<
      ThreadListStatusInput,
      | "pendingSubagentRequest"
      | "pendingGuestMessageCount"
      | "blockedOnThreadWait"
      | "connectionPhase"
      | "remoteWorking"
      | "pendingBackgroundTasks"
    >
  > & {
    readonly source?:
      | Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest" | "latestRunQuiet">
      | undefined;
  };

export type StudioStatusEntry = Omit<ThreadStatusLabelEntry, "kind"> & {
  readonly kind: ThreadStatusLabelKind;
};

export interface StudioSummaryStatus {
  readonly topStatus: StudioStatusEntry | null;
  readonly needsYouCount: number;
  readonly activeCount: number;
  readonly failedCount: number;
  readonly completedCount: number;
}

const STUDIO_STATUS_PRIORITY: Record<ThreadStatusLabelKind, number> = {
  approval: 0,
  input: 1,
  action: 2,
  request: 3,
  preparing: 4,
  working: 5,
  waiting: 6,
  limited: 7,
  failed: 8,
  done: 9,
};

function isStudioNeedsYouKind(kind: ThreadStatusLabelKind): boolean {
  return kind === "approval" || kind === "input" || kind === "action" || kind === "request";
}

function isStudioActiveKind(kind: ThreadStatusLabelKind): boolean {
  return kind === "preparing" || kind === "working" || kind === "waiting";
}

function isStudioFailedKind(kind: ThreadStatusLabelKind): boolean {
  return kind === "failed" || kind === "limited";
}

function toThreadStatusInput(
  thread: Pick<EnvironmentThreadShell, "hasPendingApprovals" | "hasPendingUserInput" | "runtime"> &
    Partial<
      Pick<
        ThreadListStatusInput,
        | "pendingSubagentRequest"
        | "pendingGuestMessageCount"
        | "blockedOnThreadWait"
        | "connectionPhase"
        | "remoteWorking"
        | "pendingBackgroundTasks"
        | "source"
      >
    >,
): ThreadListStatusInput {
  return {
    hasPendingApprovals: thread.hasPendingApprovals,
    hasPendingUserInput: thread.hasPendingUserInput,
    pendingSubagentRequest: thread.pendingSubagentRequest ?? null,
    pendingGuestMessageCount: thread.pendingGuestMessageCount ?? 0,
    runtime: thread.runtime,
    blockedOnThreadWait: thread.blockedOnThreadWait ?? false,
    connectionPhase: thread.connectionPhase ?? "connected",
    remoteWorking: thread.remoteWorking ?? false,
    ...(thread.pendingBackgroundTasks !== undefined
      ? { pendingBackgroundTasks: thread.pendingBackgroundTasks }
      : {}),
    ...(thread.source !== undefined ? { source: thread.source } : {}),
  };
}

export function resolveStudioThreadStatusLabel(
  thread: StudioThreadStatusInput,
  lastVisitedAt: string | null | undefined,
): StudioStatusEntry | null {
  const status = resolveThreadListRowStatus({
    ...toThreadStatusInput(thread),
    latestRun: thread.latestRun,
    lastVisitedAt,
  });
  const isUnread =
    status === "ready" &&
    hasUnseenCompletion({
      latestRun: thread.latestRun,
      lastVisitedAt,
      ...(thread.source !== undefined ? { source: thread.source } : {}),
    });
  const resolved = resolveThreadStatusLabel({
    status,
    isUnread,
    isWoke: false,
  });
  if (resolved === null || resolved.kind === "draft") return null;
  return {
    kind: resolved.kind,
    label: resolved.label,
    className: resolved.className,
  };
}

export function resolveStudioSummaryStatus<T extends StudioThreadStatusInput>(
  threads: ReadonlyArray<T>,
  resolveLastVisitedAt: (thread: T) => string | null | undefined,
): StudioSummaryStatus {
  let topStatus: StudioStatusEntry | null = null;
  let needsYouCount = 0;
  let activeCount = 0;
  let failedCount = 0;
  let completedCount = 0;

  for (const thread of threads) {
    const status = resolveStudioThreadStatusLabel(thread, resolveLastVisitedAt(thread));
    if (status === null) continue;
    if (isStudioNeedsYouKind(status.kind)) needsYouCount += 1;
    else if (isStudioActiveKind(status.kind)) activeCount += 1;
    else if (isStudioFailedKind(status.kind)) failedCount += 1;
    else if (status.kind === "done") completedCount += 1;

    if (
      topStatus === null ||
      STUDIO_STATUS_PRIORITY[status.kind] < STUDIO_STATUS_PRIORITY[topStatus.kind]
    ) {
      topStatus = status;
    }
  }

  return {
    topStatus,
    needsYouCount,
    activeCount,
    failedCount,
    completedCount,
  };
}

export function studioStatusDotClassName(kind: ThreadStatusLabelKind): string {
  switch (kind) {
    case "approval":
    case "input":
    case "action":
    case "limited":
      return "bg-warning";
    case "request":
      return "bg-guest";
    case "preparing":
    case "working":
      return "bg-info";
    case "waiting":
      return "bg-muted-foreground";
    case "failed":
      return "bg-error";
    case "done":
      return "bg-success";
  }
}

export function studioThreadBucket(
  thread: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "settledAt"
  > &
    Partial<
      Pick<
        ThreadListStatusInput,
        | "pendingSubagentRequest"
        | "pendingGuestMessageCount"
        | "blockedOnThreadWait"
        | "connectionPhase"
        | "remoteWorking"
        | "pendingBackgroundTasks"
        | "source"
      >
    >,
): StudioThreadBucket {
  const status = resolveThreadListStatus(toThreadStatusInput(thread));
  if (status === "approval" || status === "input" || status === "action" || status === "request") {
    return "needs-you";
  }
  if (
    status === "preparing" ||
    status === "working" ||
    status === "waiting" ||
    threadRuntimeIsActive(thread.runtime)
  ) {
    return "active";
  }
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

function studioSidebarSortRank<
  T extends Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "settledAt"
  > &
    Partial<StudioThreadStatusInput>,
>(thread: T, resolveLastVisitedAt?: (thread: T) => string | null | undefined): number {
  const bucket = studioThreadBucket(thread);
  if (bucket === "needs-you") return 0;
  if (bucket === "active") return 1;
  if (resolveLastVisitedAt !== undefined && thread.latestRun !== undefined) {
    const status = resolveStudioThreadStatusLabel(
      thread as StudioThreadStatusInput,
      resolveLastVisitedAt(thread),
    );
    if (status !== null && (isStudioFailedKind(status.kind) || status.kind === "done")) {
      return 2;
    }
  }
  if (bucket === "idle") return 3;
  return 4;
}

export function sortStudioSidebarThreads<
  T extends Pick<
    EnvironmentThreadShell,
    "id" | "updatedAt" | "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "settledAt"
  > &
    Partial<StudioThreadStatusInput>,
>(
  threads: ReadonlyArray<T>,
  resolveLastVisitedAt?: (thread: T) => string | null | undefined,
): ReadonlyArray<T> {
  return threads.toSorted((left, right) => {
    const rankDiff =
      studioSidebarSortRank(left, resolveLastVisitedAt) -
      studioSidebarSortRank(right, resolveLastVisitedAt);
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
  > &
    Partial<StudioThreadStatusInput>,
>(
  sortedThreads: ReadonlyArray<T>,
  options: {
    readonly expandedAll: boolean;
    readonly activeThreadKey: string | null;
    readonly defaultLimit?: number;
    readonly resolveLastVisitedAt?: (thread: T) => string | null | undefined;
  },
): { readonly visible: ReadonlyArray<T>; readonly hiddenCount: number } {
  const defaultLimit = options.defaultLimit ?? 6;
  if (options.expandedAll || sortedThreads.length <= defaultLimit) {
    return { visible: sortedThreads, hiddenCount: 0 };
  }
  const alwaysIncluded = new Set<string>();
  for (const thread of sortedThreads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const rank = studioSidebarSortRank(thread, options.resolveLastVisitedAt);
    if (rank <= 2 || key === options.activeThreadKey) {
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
