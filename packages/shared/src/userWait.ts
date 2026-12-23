import {
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

interface UserWait {
  readonly startMs: number;
  /** Null while the request is still open. */
  readonly endMs: number | null;
}

/** Each run's questions and approvals; requests outside any run sit under null. */
export type UserWaitsByRun = ReadonlyMap<RunId | null, ReadonlyArray<UserWait>>;

/** The time the item keeps its run from working, or null when it is not a blocking request. */
function userWaitOf(item: OrchestrationV2TurnItem | undefined): UserWait | null {
  if (item?.type !== "approval_request" && item?.type !== "user_input_request") return null;
  // The agent keeps working past a message-mode question; its answer arrives as a new message.
  if (item.type === "user_input_request" && item.responseMode === "message") return null;
  if (item.startedAt === null) return null;
  return {
    startMs: DateTime.toEpochMillis(item.startedAt),
    endMs: item.completedAt === null ? null : DateTime.toEpochMillis(item.completedAt),
  };
}

export function recordUserWait(
  waitsByRun: Map<RunId | null, UserWait[]>,
  item: OrchestrationV2TurnItem | undefined,
): void {
  const wait = userWaitOf(item);
  if (item === undefined || wait === null) return;
  const waits = waitsByRun.get(item.runId);
  if (waits === undefined) waitsByRun.set(item.runId, [wait]);
  else waits.push(wait);
}

export function runWaitsOnUser(waitsByRun: UserWaitsByRun, runId: RunId | null): boolean {
  return runId !== null && waitsByRun.get(runId)?.some((wait) => wait.endMs === null) === true;
}

/** Answered waiting time within the span. Requests open at the same time count once. */
function answeredWaitMs(waits: ReadonlyArray<UserWait>, startMs: number, endMs: number): number {
  let total = 0;
  let coveredUntil = startMs;
  for (const wait of [...waits].sort((left, right) => left.startMs - right.startMs)) {
    if (wait.endMs === null) continue;
    const from = Math.max(coveredUntil, wait.startMs);
    const to = Math.min(endMs, wait.endMs);
    if (to <= from) continue;
    total += to - from;
    coveredUntil = to;
  }
  return total;
}

/** How long a run worked between two times, without its waits on the user. */
export function workedMs(
  startIso: string,
  endIso: string,
  waits: ReadonlyArray<UserWait> = [],
): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start - answeredWaitMs(waits, start, end));
}

/** Whether the update can end a wait of its run, so that work start needs settling. */
export function endsUserWait(item: OrchestrationV2TurnItem): boolean {
  return item.runId !== null && (userWaitOf(item)?.endMs ?? null) !== null;
}

/**
 * Moves the run's work start past a request the update closes, so every timer that counts from it
 * leaves the wait out. `items` are the run's stored items from before the update; a repeated
 * update of a closed request changes nothing.
 */
export function settleUserWait(
  run: OrchestrationV2Run,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  update: OrchestrationV2TurnItem,
): OrchestrationV2Run {
  const wait = userWaitOf(update);
  const stored = items.find((item) => item.id === update.id);
  if (wait === null || wait.endMs === null || stored === undefined || stored.completedAt !== null) {
    return run;
  }
  const answered = items.flatMap((item) => {
    const other = item.runId === run.id && item.id !== update.id ? userWaitOf(item) : null;
    return other === null ? [] : [other];
  });
  const addedMs =
    answeredWaitMs([...answered, wait], 0, Number.POSITIVE_INFINITY) -
    answeredWaitMs(answered, 0, Number.POSITIVE_INFINITY);
  if (addedMs === 0) return run;
  return {
    ...run,
    workStartedAt: DateTime.add(orchestrationV2RunWorkStartedAt(run), { milliseconds: addedMs }),
  };
}

/** Lifecycle writers hold the run as it was when the turn started; keep a work start moved since. */
export function keepLaterWorkStart(
  stored: OrchestrationV2Run | undefined,
  next: OrchestrationV2Run,
): OrchestrationV2Run {
  const moved = stored?.workStartedAt;
  return moved !== undefined &&
    (next.workStartedAt === undefined || DateTime.isGreaterThan(moved, next.workStartedAt))
    ? { ...next, workStartedAt: moved }
    : next;
}
