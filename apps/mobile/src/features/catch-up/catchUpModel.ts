import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isHiddenFromMobileThreadList } from "@t3tools/client-runtime/state/thread-list";
import {
  resolveThreadActivityTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";

export type CatchUpReason = "approval" | "question" | "plan" | "failed" | "finished";

export interface CatchUpItem {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  readonly projectTitle: string | null;
  readonly reason: CatchUpReason;
  readonly activityAtMs: number;
}

export interface CatchUpSummary {
  readonly total: number;
  readonly needsInputCount: number;
  readonly finishedCount: number;
}

const REASON_PRIORITY: Readonly<Record<CatchUpReason, number>> = {
  approval: 0,
  question: 1,
  plan: 2,
  failed: 3,
  finished: 4,
};

function isThreadSnoozed(thread: EnvironmentThreadShell, nowMs: number): boolean {
  if (!thread.snoozedUntil) return false;
  const untilMs = toSortableTimestamp(thread.snoozedUntil);
  return untilMs !== null && untilMs > nowMs;
}

function isThreadUnread(thread: EnvironmentThreadShell, activityMs: number): boolean {
  if (thread.lastVisitedAt === undefined || thread.lastVisitedAt === null) {
    return true;
  }
  const visitedMs = toSortableTimestamp(thread.lastVisitedAt);
  if (visitedMs === null) return true;
  return activityMs > visitedMs;
}

export function classifyCatchUpReason(
  thread: EnvironmentThreadShell,
  nowMs: number,
): CatchUpReason | null {
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    isHiddenFromMobileThreadList(thread)
  ) {
    return null;
  }
  if (isThreadSnoozed(thread, nowMs)) {
    return null;
  }
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "question";
  }
  if (thread.settledAt !== null) {
    return null;
  }
  if (thread.hasActionableProposedPlan) {
    return "plan";
  }
  const runStatus = thread.latestRun?.status;
  if (runStatus === "running" || runStatus === "queued" || runStatus === "starting") {
    return null;
  }
  const activityIso = resolveThreadActivityTimestamp(thread) ?? thread.updatedAt;
  const activityMs = toSortableTimestamp(activityIso) ?? 0;
  if (!isThreadUnread(thread, activityMs)) {
    return null;
  }
  if (runStatus === "failed") {
    return "failed";
  }
  if (runStatus === "completed" || runStatus === "interrupted") {
    return "finished";
  }
  return null;
}

export function deriveCatchUpQueue(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly selectedEnvironmentId?: EnvironmentId | null;
  readonly selectedProjectKey?: string | null;
  readonly nowMs?: number;
}): ReadonlyArray<CatchUpItem> {
  const nowMs = input.nowMs ?? Date.now();
  const projectByKey = new Map<string, EnvironmentProject>();
  for (const project of input.projects) {
    projectByKey.set(scopedProjectKey(project.environmentId, project.id), project);
  }

  const items: CatchUpItem[] = [];
  for (const thread of input.threads) {
    if (
      input.selectedEnvironmentId != null &&
      thread.environmentId !== input.selectedEnvironmentId
    ) {
      continue;
    }
    const projectKey = scopedProjectKey(thread.environmentId, thread.projectId);
    if (input.selectedProjectKey != null && projectKey !== input.selectedProjectKey) {
      continue;
    }
    const reason = classifyCatchUpReason(thread, nowMs);
    if (reason === null) continue;
    const activityIso = resolveThreadActivityTimestamp(thread) ?? thread.updatedAt;
    const activityAtMs = toSortableTimestamp(activityIso) ?? 0;
    items.push({
      key: scopedThreadKey(thread.environmentId, thread.id),
      thread,
      projectTitle: projectByKey.get(projectKey)?.title ?? null,
      reason,
      activityAtMs,
    });
  }

  return [...items].sort(
    (left, right) =>
      REASON_PRIORITY[left.reason] - REASON_PRIORITY[right.reason] ||
      right.activityAtMs - left.activityAtMs ||
      left.key.localeCompare(right.key),
  );
}

export function summarizeCatchUpCounts(items: ReadonlyArray<CatchUpItem>): CatchUpSummary {
  let needsInputCount = 0;
  let finishedCount = 0;
  for (const item of items) {
    if (item.reason === "approval" || item.reason === "question" || item.reason === "plan") {
      needsInputCount += 1;
    } else {
      finishedCount += 1;
    }
  }
  return {
    total: items.length,
    needsInputCount,
    finishedCount,
  };
}
