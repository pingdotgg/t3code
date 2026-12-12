import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  ScheduledTaskId,
} from "@t3tools/contracts";

import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";

/** A fresh-session schedule run starts a side conversation; the thread's own one continues past it. */
export function isScheduledFreshRun(
  run: Pick<OrchestrationV2Run, "id" | "freshContext" | "userMessageId">,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): boolean {
  return run.freshContext === true && scheduledRunTaskId(run, turnItems) !== undefined;
}

/** The schedule that sent the run's prompt, when one did. */
function scheduledRunTaskId(
  run: Pick<OrchestrationV2Run, "id" | "userMessageId">,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): ScheduledTaskId | undefined {
  // A steering restart replaces userMessageId; the run's first prompt still records its origin.
  // A command read loads these prompts for every fresh-context run and the thread's first run.
  let prompt: OrchestrationV2ThreadProjection["turnItems"][number] | undefined;
  for (const item of turnItems) {
    if (item.type !== "user_message") continue;
    if (item.runId === run.id) {
      if (prompt?.runId !== run.id || item.ordinal < prompt.ordinal) prompt = item;
    } else if (prompt === undefined && item.messageId === run.userMessageId) {
      prompt = item;
    }
  }
  return prompt?.type === "user_message" ? prompt.scheduledTaskId : undefined;
}

/** Ordinal of the latest started fresh-context run. Runs before it never reach a provider again. */
export function contextBoundaryOrdinal(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
): number {
  let boundary = 0;
  for (const run of projection.runs) {
    if (
      run.freshContext === true &&
      run.status !== "queued" &&
      !cancelledBeforeStart(run) &&
      run.ordinal > boundary &&
      !isScheduledFreshRun(run, projection.turnItems)
    ) {
      boundary = run.ordinal;
    }
  }
  return boundary;
}

/** Rows of runs from the latest context boundary on; all rows when nothing was cleared. */
export function turnItemsSinceContextBoundary(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
): { readonly boundary: number; readonly turnItems: OrchestrationV2ThreadProjection["turnItems"] } {
  const boundary = contextBoundaryOrdinal(projection);
  if (boundary === 0) return { boundary, turnItems: projection.turnItems };
  const kept = new Set(
    projection.runs.filter((run) => run.ordinal >= boundary).map((run) => run.id),
  );
  return {
    boundary,
    turnItems: projection.turnItems.filter((item) => item.runId !== null && kept.has(item.runId)),
  };
}

/**
 * A user's own turn: not a wake or a schedule, and a delegated completion only for a user's run.
 * Unknown when its message was not read.
 */
function isUserRun(
  run: Pick<OrchestrationV2Run, "userMessageId">,
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
): boolean | undefined {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  if (message === undefined) return undefined;
  if (message.delegatedCompletion !== undefined) {
    const parentRunId = message.delegatedCompletion.parentRunId;
    const parent = projection.runs.find((candidate) => candidate.id === parentRunId);
    return parent === undefined ? undefined : isUserRun(parent, projection);
  }
  return (
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined
  );
}

/**
 * Whether a provider thread is a fresh-session schedule's side session, which turns never continue.
 * Threads from before that rule may hold user turns on it; those make it the conversation again.
 */
export function scheduledSideSessionPredicate(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "turnItems">,
): (providerThread: OrchestrationV2ProviderThread) => boolean {
  const freshScheduleIds = new Set(
    projection.runs
      .filter(
        (run) =>
          run.status !== "queued" &&
          !cancelledBeforeStart(run) &&
          isScheduledFreshRun(run, projection.turnItems),
      )
      .map((run) => scheduledRunTaskId(run, projection.turnItems)),
  );
  // A fresh-session schedule that launched the thread sent its first run without freshContext;
  // once another run continued that session, it is the thread's conversation.
  return (providerThread) =>
    projection.runs.some(
      (run) =>
        run.ordinal === providerThread.firstRunOrdinal &&
        (isScheduledFreshRun(run, projection.turnItems) ||
          (run.ordinal === 1 &&
            providerThread.lastRunOrdinal === run.ordinal &&
            freshScheduleIds.has(scheduledRunTaskId(run, projection.turnItems)))),
    ) &&
    !projection.runs.some(
      (run) =>
        run.providerThreadId === providerThread.id &&
        run.ordinal > (providerThread.firstRunOrdinal ?? 0) &&
        isUserRun(run, projection) === true,
    );
}

/** A fresh-session schedule's own work: its run and the wakes and completions that continued it. */
export function scheduledSessionRunPredicate(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "turnItems">,
): (run: OrchestrationV2Run) => boolean {
  // A fresh run always starts its own provider thread; wakes and completions may continue it.
  const scheduledProviderThreadIds = new Set(
    projection.runs
      .filter((run) => isScheduledFreshRun(run, projection.turnItems))
      .map((run) => run.providerThreadId),
  );
  // Older threads may hold user turns on it; from the first one on, the session is the conversation.
  const firstUserRunOrdinal = new Map<OrchestrationV2Run["providerThreadId"], number>();
  for (const run of projection.runs) {
    const first = firstUserRunOrdinal.get(run.providerThreadId);
    if (
      scheduledProviderThreadIds.has(run.providerThreadId) &&
      (first === undefined || run.ordinal < first) &&
      !isScheduledFreshRun(run, projection.turnItems) &&
      isUserRun(run, projection) !== false
    ) {
      firstUserRunOrdinal.set(run.providerThreadId, run.ordinal);
    }
  }
  return (run) =>
    isScheduledFreshRun(run, projection.turnItems) ||
    (run.providerThreadId !== null &&
      scheduledProviderThreadIds.has(run.providerThreadId) &&
      run.ordinal < (firstUserRunOrdinal.get(run.providerThreadId) ?? Number.POSITIVE_INFINITY));
}
