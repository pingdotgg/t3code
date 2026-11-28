import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

export type ThreadRowTone = "done" | "working" | "warning" | "danger" | "muted";

export interface ThreadRowStatus {
  readonly label: string | null;
  readonly icon: string;
  readonly tone: ThreadRowTone;
}

type StatusFields = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "latestRun"
  | "lastVisitedAt"
>;

function hasUnseenCompletion(thread: StatusFields): boolean {
  const completedAt = thread.latestRun?.completedAt;
  const status = thread.latestRun?.status;
  if (!completedAt || status === "interrupted" || status === "cancelled") return false;
  if (!thread.lastVisitedAt) return false;
  return Date.parse(completedAt) > Date.parse(thread.lastVisitedAt);
}

/** The RN list's row status (apps/mobile/src/features/threads/threadListV2.ts), minus snooze and goals. */
export function threadRowStatus(thread: StatusFields): ThreadRowStatus | null {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return { label: "Approval", icon: "exclamationmark.shield", tone: "warning" };
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return { label: "Input", icon: "questionmark.bubble", tone: "working" };
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return { label: "Request", icon: "person.crop.circle", tone: "working" };
  }
  const runtime = thread.runtime?.status;
  if (runtime === "running" && thread.blockedOnThreadWait === true) {
    return { label: null, icon: "circle.dashed.inset.filled", tone: "muted" };
  }
  if (
    runtime !== undefined &&
    ["preparing", "queued", "starting", "running", "waiting"].includes(runtime)
  ) {
    return { label: null, icon: "circle.dashed", tone: "working" };
  }
  if (runtime === "idle") return { label: null, icon: "circle.dashed.inset.filled", tone: "muted" };
  // A failed run the user has already opened settles like Done.
  if (
    runtime === "failed" &&
    (thread.latestRun?.status !== "failed" || hasUnseenCompletion(thread))
  ) {
    return thread.runtime?.lastErrorClass === "usage_limit"
      ? { label: "Limited", icon: "exclamationmark.circle", tone: "warning" }
      : { label: "Failed", icon: "exclamationmark.circle", tone: "danger" };
  }
  if (hasUnseenCompletion(thread)) return { label: "Done", icon: "checkmark.circle", tone: "done" };
  return null;
}

export function relativeTime(iso: string, nowMs: number): string {
  const elapsed = Math.max(0, nowMs - Date.parse(iso));
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days}d` : `${Math.floor(days / 7)}w`;
}
