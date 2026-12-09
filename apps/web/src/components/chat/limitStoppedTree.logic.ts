import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { CommandId, type RunId } from "@t3tools/contracts";

import { sidebarSubagentKey } from "../sidebar/subagentIndex.logic";

type ThreadShell = EnvironmentThreadShell;

/**
 * ready: reset passed, arming resumes now. waiting: reset or snooze still ahead.
 * scheduled: recovery already armed for this run. manual: no usable reset, the server refuses.
 */
export type LimitStoppedState = "ready" | "waiting" | "scheduled" | "manual";

export interface LimitStoppedThread {
  readonly thread: ThreadShell;
  readonly runId: RunId;
  readonly resetAt: string | null;
  readonly state: LimitStoppedState;
}

export interface LimitStoppedTree {
  readonly stopped: ReadonlyArray<LimitStoppedThread>;
  readonly ready: ReadonlyArray<LimitStoppedThread>;
  /** When the first waiting thread can resume: its reset, or a later snooze wake. */
  readonly nextResumableAt: string | null;
}

/**
 * Classifies one thread. Only a usage-limit failure of the latest run counts; interrupted,
 * cancelled, completed, running and other failures return null. Mirrors the server's checks
 * for arming recovery (Orchestrator thread.metadata.update), so `ready` is never refused.
 */
export function limitStoppedStateOf(thread: ThreadShell, nowMs: number): LimitStoppedThread | null {
  const run = thread.latestRun;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.runtime?.status !== "failed" ||
    thread.runtime.lastErrorClass !== "usage_limit" ||
    run === null ||
    run.status !== "failed" ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput
  )
    return null;
  const resetAt = thread.runtime.usageLimitResetAt ?? null;
  const resetMs = resetAt === null ? Number.NaN : Date.parse(resetAt);
  const stoppedMs = Date.parse(run.completedAt ?? run.requestedAt ?? thread.updatedAt);
  const entry = { thread, runId: run.runId, resetAt };
  if (!Number.isFinite(resetMs) || !(resetMs > stoppedMs)) return { ...entry, state: "manual" };
  const recovery = thread.limitRecovery;
  if (recovery?.runId === run.runId && recovery.resetAt === resetAt && recovery.autoResume) {
    return { ...entry, state: "scheduled" };
  }
  const snoozedMs = thread.snoozedUntil === null ? Number.NaN : Date.parse(thread.snoozedUntil);
  const waiting = resetMs > nowMs || (Number.isFinite(snoozedMs) && snoozedMs > nowMs);
  return { ...entry, state: waiting ? "waiting" : "ready" };
}

/** Every limit-stopped thread under the root (not the root itself), at any depth. */
export function limitStoppedDescendants(
  root: Pick<ThreadShell, "environmentId" | "id">,
  childrenByParent: ReadonlyMap<string, readonly ThreadShell[]>,
  nowMs: number,
): LimitStoppedTree {
  const rootKey = sidebarSubagentKey(root);
  const visited = new Set([rootKey]);
  const pending = [rootKey];
  const stopped: LimitStoppedThread[] = [];
  for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
    for (const child of childrenByParent.get(key) ?? []) {
      const childKey = sidebarSubagentKey(child);
      if (visited.has(childKey)) continue;
      visited.add(childKey);
      pending.push(childKey);
      const entry = limitStoppedStateOf(child, nowMs);
      if (entry !== null) stopped.push(entry);
    }
  }
  let nextMs = Number.POSITIVE_INFINITY;
  for (const entry of stopped) {
    if (entry.state !== "waiting" || entry.resetAt === null) continue;
    const snoozedMs =
      entry.thread.snoozedUntil === null ? 0 : Date.parse(entry.thread.snoozedUntil);
    nextMs = Math.min(nextMs, Math.max(Date.parse(entry.resetAt), snoozedMs || 0));
  }
  return {
    stopped,
    ready: stopped.filter((entry) => entry.state === "ready"),
    nextResumableAt: Number.isFinite(nextMs) ? new Date(nextMs).toISOString() : null,
  };
}

/**
 * The metadata update that arms one thread's limit recovery, sent in the thread's own
 * environment. Same arm, same commandId, so the server replays a repeat; a later cancel
 * changes requestId and so the id.
 */
export function limitTreeArmCommand(entry: LimitStoppedThread) {
  if (entry.resetAt === null) return null;
  const version = entry.thread.limitRecovery?.requestId ?? "none";
  return {
    environmentId: entry.thread.environmentId,
    input: {
      threadId: entry.thread.id,
      commandId: CommandId.make(
        `limit-tree-arm:${entry.thread.id}:${entry.runId}:${entry.resetAt}:${version}`,
      ),
      limitRecovery: { runId: entry.runId, resetAt: entry.resetAt, autoResume: true },
    },
  };
}
