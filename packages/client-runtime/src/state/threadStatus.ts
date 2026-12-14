import type { SandboxSleepThreadSnapshot } from "@t3tools/contracts";
import { resolveThreadConnectionStatus, type EnvironmentThreadShell } from "./models.ts";
import type { SandboxSleepState } from "./sandboxLogic.ts";
import { hasUnseenRunFailure } from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "paused"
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
  readonly sandboxSleepState?: SandboxSleepState | null | undefined;
  readonly sandboxSleepThread?: SandboxSleepThreadSnapshot | null | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly sandboxSleepState?: SandboxSleepState | null | undefined;
  readonly sandboxSleepThread?: SandboxSleepThreadSnapshot | null | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput & ThreadUnseenCompletionInput;

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  if (thread.sandboxSleepState === "asleep" && thread.sandboxSleepThread != null) {
    if (thread.sandboxSleepThread.status !== "completed") return false;
    const completedAt = thread.sandboxSleepThread.updatedAt ?? thread.latestRun?.completedAt;
    if (!completedAt) return false;
    const completedAtMs = Date.parse(completedAt);
    if (Number.isNaN(completedAtMs)) return false;
    if (!thread.lastVisitedAt) return false;
    const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
    if (Number.isNaN(lastVisitedAtMs)) return true;
    return completedAtMs > lastVisitedAtMs;
  }
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

export function resolveThreadRequest(thread: ThreadListStatusInput) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  return null;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  if (thread.sandboxSleepState === "asleep") {
    if (thread.sandboxSleepThread != null) {
      switch (thread.sandboxSleepThread.status) {
        case "approval":
          return "approval";
        case "input":
          return "input";
        case "failed":
          return "failed";
        case "limited":
          return "limited";
        case "paused":
          return "paused";
        case "completed":
        case "ready":
          return "ready";
      }
    }
    const request = resolveThreadRequest(thread);
    if (request) return request;
    if (thread.runtime?.status === "failed") {
      return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
    }
    return "ready";
  }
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
  if (
    status === "failed" &&
    thread.sandboxSleepState === "asleep" &&
    thread.sandboxSleepThread?.status === "failed"
  ) {
    if (thread.lastVisitedAt && thread.sandboxSleepThread.updatedAt) {
      const visitedMs = Date.parse(thread.lastVisitedAt);
      const failedMs = Date.parse(thread.sandboxSleepThread.updatedAt);
      if (!Number.isNaN(visitedMs) && !Number.isNaN(failedMs) && visitedMs >= failedMs) {
        return "ready";
      }
    }
    return "failed";
  }
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

export type AsleepThreadActivity = "paused" | "completed" | "idle" | null;

export function resolveAsleepThreadActivity(input: {
  readonly sandboxSleepState: SandboxSleepState | null | undefined;
  readonly sandboxSleepThread: SandboxSleepThreadSnapshot | null | undefined;
  readonly isSendBusy?: boolean | undefined;
}): AsleepThreadActivity {
  if (input.sandboxSleepState !== "asleep" || input.isSendBusy === true) return null;
  if (input.sandboxSleepThread?.status === "paused") return "paused";
  if (input.sandboxSleepThread?.status === "completed") return "completed";
  return "idle";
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
