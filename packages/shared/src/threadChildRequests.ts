import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { requestOutlivesRun } from "./agentAwareness.ts";
import { backgroundWorkNeedsUserAction } from "./orchestrationV2PendingBackgroundWork.ts";

export type PendingSubagentRequest = "approval" | "user_input";

export const EMPTY_SUBAGENT_REQUESTS: ReadonlyMap<ThreadId, never> = new Map<ThreadId, never>();

// An async question outlives the subagent's run, but once that run ends the
// parent is no longer waiting on the answer, so it stops counting as input.
// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
const isChildRunLive = (thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

const requestOf = (thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null => {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (kind === undefined || kind === "auth_refresh") return null;
  return kind === "user_input" ? "user_input" : "approval";
};

// A wait only the user can end has no card and outlives the child's run; its end wakes the child.
const waitsOnUser = (thread: OrchestrationV2ThreadShell) =>
  backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []);

/** Provider-native
    subagents ask on their parent, so they are skipped. */
export function subagentRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  if (
    (thread.lineage.relationshipToParent !== "subagent" && thread.delegatedFrom === undefined) ||
    isProviderNativeSubagentThread(thread)
  ) {
    return null;
  }
  return (
    (isChildRunLive(thread) || requestOutlivesRun(thread) ? requestOf(thread) : null) ??
    (waitsOnUser(thread) ? "user_input" : null)
  );
}

/** A user-only card or wait keeps its mark through roll-ups; clients see it as user_input. */
export type RolledUpRequest = PendingSubagentRequest | "user_only_input";

const REQUEST_RANK = { user_input: 0, user_only_input: 1, approval: 2 } as const;

export const stronger = <B extends RolledUpRequest | null>(
  a: RolledUpRequest | null | undefined,
  b: B,
) => (a == null || (b !== null && REQUEST_RANK[b] > REQUEST_RANK[a]) ? b : a);

const atOrAfter = (at: DateTime.Utc | null | undefined, since: DateTime.Utc) =>
  at != null && DateTime.toEpochMillis(at) >= DateTime.toEpochMillis(since);

// The server wakes an idle parent for its child's question in a later commit, and again when a
// blocking wait on the child ends, unless the user stopped it. Until a run requested after the
// question ends, or a stop after it, the coordinator is still about to answer.
const wakeIsPending = (parent: OrchestrationV2ThreadShell, askedAt: DateTime.Utc) =>
  parent.status === "queued" ||
  !(
    atOrAfter(parent.latestRunRequestedAt, askedAt) ||
    ((parent.status === "interrupted" || parent.status === "cancelled") &&
      atOrAfter(parent.latestRunCompletedAt, askedAt))
  );

export const rolledUpRequest = (
  thread: OrchestrationV2ThreadShell,
  request: PendingSubagentRequest | null,
): RolledUpRequest | null =>
  request === "user_input" &&
  (thread.pendingRuntimeRequest?.userOnly === true || waitsOnUser(thread))
    ? "user_only_input"
    : request;

/** A side chat asks its user directly, so questions roll up to the parent as well as approvals. */
function sideChatRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  if (thread.lineage.sideChat !== true) return null;
  return requestOf(thread) ?? (waitsOnUser(thread) ? "user_input" : null);
}

export const asksParent = (thread: OrchestrationV2ThreadShell) =>
  subagentRequest(thread) !== null || sideChatRequest(thread) !== null;

/**
 * The threads to flag for a subagent's live approval, up its
 * subagent chain and through a side chat to its parent. `delegated` are tasks this
 * environment's threads delegated to linked environments, with what each one, or its
 * own subagents, asks.
 */
export function pendingSubagentRequestsByThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  delegated: ReadonlyArray<{
    readonly parentThreadId: ThreadId;
    readonly request: RolledUpRequest;
  }> = [],
): ReadonlyMap<ThreadId, RolledUpRequest> {
  const requests = new Map<ThreadId, RolledUpRequest>();
  let byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | undefined;
  const threadOf = (threadId: ThreadId) =>
    (byId ??= new Map(threads.map((thread) => [thread.id, thread] as const))).get(threadId);
  const flag = (firstParentId: ThreadId | null, request: RolledUpRequest, seen: Set<ThreadId>) => {
    let parentId = firstParentId;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = threadOf(parentId);
      // A live coordinator can answer child questions; an idle one needs the user.
      if (request === "user_input" && (parent === undefined || isChildRunLive(parent))) return;
      requests.set(parentId, stronger(requests.get(parentId), request));
      parentId =
        parent?.lineage.relationshipToParent === "subagent" || parent?.lineage.sideChat === true
          ? parent.lineage.parentThreadId
          : null;
    }
  };
  for (const child of threads) {
    const parentId = child.lineage.parentThreadId;
    if (child.lineage.sideChat === true) {
      const request = sideChatRequest(child);
      if (parentId !== null && request !== null) {
        requests.set(parentId, stronger(requests.get(parentId), request));
      }
      continue;
    }
    if (child.lineage.relationshipToParent !== "subagent") continue;
    const request = rolledUpRequest(child, subagentRequest(child));
    if (request === null) continue;
    const parent = parentId === null ? undefined : threadOf(parentId);
    const askedAt = child.pendingRuntimeRequest?.createdAt;
    if (
      request === "user_input" &&
      parent !== undefined &&
      askedAt !== undefined &&
      wakeIsPending(parent, askedAt)
    ) {
      continue;
    }
    flag(parentId, request, new Set([child.id]));
  }
  for (const task of delegated) flag(task.parentThreadId, task.request, new Set());
  return requests.size === 0 ? EMPTY_SUBAGENT_REQUESTS : requests;
}
