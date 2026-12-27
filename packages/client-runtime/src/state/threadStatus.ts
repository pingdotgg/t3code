import type { SandboxSleepThreadSnapshot } from "@t3tools/contracts/sandbox";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import {
  resolveThreadConnectionStatus,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
  type ThreadRunSummary,
  type ThreadStructureRuntime,
} from "./models.ts";
import type { SandboxSleepState } from "./sandboxLogic.ts";
import { hasUnseenPermissionDenial, hasUnseenRunFailure } from "./threadSettled.ts";
import type { EnvironmentThreadStatus } from "./threadState.ts";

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
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly sandboxSleepState?: SandboxSleepState | null | undefined;
  readonly sandboxSleepThread?: SandboxSleepThreadSnapshot | null | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly sandboxSleepState?: SandboxSleepState | null | undefined;
  readonly sandboxSleepThread?: SandboxSleepThreadSnapshot | null | undefined;
  readonly source?:
    | Pick<EnvironmentThreadShell["source"], "latestRunQuiet" | "lastResultAt">
    | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput &
  ThreadUnseenCompletionInput &
  Parameters<typeof hasUnseenPermissionDenial>[0];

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
  // A scheduled check that said nothing has no result to mark Done, but the one before it may.
  const completedAtMs =
    thread.source?.latestRunQuiet === true
      ? (thread.source.lastResultAt?.epochMilliseconds ?? NaN)
      : Date.parse(thread.latestRun?.completedAt ?? "");
  if (Number.isNaN(completedAtMs)) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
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

export function isSandboxSleepStateSuppressingLiveWork(
  sandboxSleepState: SandboxSleepState | null | undefined,
  connectionPhase?: EnvironmentConnectionPhase | null | undefined,
): boolean {
  return (
    connectionPhase !== "connected" &&
    (sandboxSleepState === "asleep" || sandboxSleepState === "waking")
  );
}

export function isThreadRunActive(
  run: Pick<ThreadRunSummary, "status"> | null | undefined,
): boolean {
  return (
    run !== null &&
    run !== undefined &&
    (run.status === "preparing" ||
      run.status === "queued" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting")
  );
}

/**
 * True when an unlive/cached thread detail snapshot still reports active work while the thread's
 * shell already knows the run settled (or finished without pending background work).
 */
export function isCachedDetailStaleWorkingBehindShell(input: {
  readonly detailStatus: EnvironmentThreadStatus;
  readonly detailRuntime: ThreadStructureRuntime | null;
  readonly detailLatestRun?:
    | Pick<ThreadRunSummary, "runId" | "requestedAt" | "status">
    | null
    | undefined;
  readonly detailRunlessWorkActive?: boolean | undefined;
  readonly shell: Pick<EnvironmentThreadShell, "runtime" | "latestRun"> | null;
}): boolean {
  if (input.detailStatus === "live" || input.shell === null) {
    return false;
  }
  const detailActive =
    threadRuntimeIsActive(input.detailRuntime) || input.detailRunlessWorkActive === true;
  if (!detailActive) {
    return false;
  }
  const shellSettled =
    !threadRuntimeIsActive(input.shell.runtime) && input.shell.runtime?.status !== "idle";
  if (!shellSettled) {
    return false;
  }
  const detailRun = input.detailLatestRun ?? null;
  const shellRun = input.shell.latestRun;
  if (detailRun !== null) {
    if (shellRun === null) {
      return false;
    }
    if (detailRun.runId !== shellRun.runId) {
      const detailRequestedMs = Date.parse(detailRun.requestedAt ?? "");
      const shellTimestampMs = Date.parse(shellRun.completedAt ?? shellRun.requestedAt ?? "");
      if (
        !Number.isNaN(detailRequestedMs) &&
        !Number.isNaN(shellTimestampMs) &&
        detailRequestedMs > shellTimestampMs
      ) {
        return false;
      }
    }
  }
  return true;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  if (thread.sandboxSleepState === "asleep" && thread.connectionPhase !== "connected") {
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
  if (thread.sandboxSleepState === "waking" && thread.connectionPhase !== "connected") {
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
  // To everything but the row, a run that ended on blocked tool calls is a finished one.
  if (status === "ready" && hasUnseenPermissionDenial(thread)) return "action";
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

export type AsleepThreadActivity = "paused" | "completed" | "idle" | null;

export function resolveAsleepThreadActivity(input: {
  readonly sandboxSleepState: SandboxSleepState | null | undefined;
  readonly sandboxSleepThread: SandboxSleepThreadSnapshot | null | undefined;
  readonly connectionPhase?: EnvironmentConnectionPhase | null | undefined;
  readonly isSendBusy?: boolean | undefined;
}): AsleepThreadActivity {
  if (input.isSendBusy === true || input.connectionPhase === "connected") return null;
  if (input.sandboxSleepState === "asleep") {
    if (input.sandboxSleepThread?.status === "paused") return "paused";
    if (input.sandboxSleepThread?.status === "completed") return "completed";
    return "idle";
  }
  if (input.sandboxSleepState === "waking") {
    return "idle";
  }
  return null;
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
