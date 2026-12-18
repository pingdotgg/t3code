import type { OrchestrationV2ThreadShell, RunId } from "@t3tools/contracts";

export const AUTOMATIC_CONTINUATION_PREFIX = "message:automatic-continuation:";

export function canAutomaticallyContinue(thread: OrchestrationV2ThreadShell, runId: RunId) {
  return (
    thread.latestRunId === runId &&
    thread.status === "completed" &&
    thread.activityRunStatus == null &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.handoff == null &&
    (thread.pendingGuestMessageCount ?? 0) === 0 &&
    thread.settledOverride !== "settled" &&
    thread.snoozedUntil == null &&
    thread.pendingRuntimeRequest === null &&
    (thread.pendingBackgroundTasks?.length ?? 0) === 0 &&
    (thread.pendingEventWaits?.length ?? 0) === 0 &&
    thread.interactionMode !== "plan"
  );
}
