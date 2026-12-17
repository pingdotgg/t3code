import { mSource, type M } from "gt-i18n";

import {
  resolveThreadConnectionStatus,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "./models.ts";
import { THREAD_STATUS_TEXT } from "./threadActivityAnnouncement.ts";
import { hasUnseenRunFailure } from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "action"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "latestRunQuiet"> | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput & ThreadUnseenCompletionInput;

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  // A scheduled check that said nothing has no result to mark Done.
  if (thread.source?.latestRunQuiet === true) return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

/** Input with no question to answer: the agent waits on work only the user can finish. */
export function waitsOnlyOnUserAction(
  thread: Pick<
    ThreadListStatusInput,
    "pendingSubagentRequest" | "source" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    thread.pendingSubagentRequest !== "user_input" &&
    thread.source?.pendingRuntimeRequest?.kind !== "user_input" &&
    (thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)
  );
}

export function resolveThreadRequest(thread: ThreadListStatusInput) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return waitsOnlyOnUserAction(thread) ? "action" : "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  return null;
}

export type SideChatStatus = "approval" | "action" | "input" | "request" | "running";

export type SideChatAttention = "approval" | "input";

export function resolveSideChatStatus(thread: ThreadListStatusInput): SideChatStatus | null {
  const request = resolveThreadRequest(thread);
  if (request !== null) return request;
  if (threadRuntimeIsActive(thread.runtime) || thread.remoteWorking === true) {
    return "running";
  }
  return null;
}

export function sideChatStatusLabel(
  status: SideChatStatus | null,
  resolve: M = mSource,
): string | null {
  switch (status) {
    case "approval":
      return resolve(THREAD_STATUS_TEXT.approval);
    case "input":
    case "action":
    case "request":
      return resolve(THREAD_STATUS_TEXT.input);
    case "running":
      return resolve(THREAD_STATUS_TEXT.working);
    case null:
      return null;
  }
}

export function resolveSideChatsAttention(
  sideChats: ReadonlyArray<ThreadListStatusInput>,
): SideChatAttention | null {
  let attention: SideChatAttention | null = null;
  for (const sideChat of sideChats) {
    const request = resolveThreadRequest(sideChat);
    if (request === "approval") return "approval";
    if (request !== null) attention = "input";
  }
  return attention;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request;
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}
