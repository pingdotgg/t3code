import type { OrchestrationV2TurnItem, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

interface UserWait {
  readonly startMs: number;
  /** Null while the request is still open. */
  readonly endMs: number | null;
}

/** Each run's questions and approvals; requests outside any run sit under null. */
export type UserWaitsByRun = ReadonlyMap<RunId | null, ReadonlyArray<UserWait>>;

/** Records the item when its run stops working until the user answers it. */
export function recordUserWait(
  waitsByRun: Map<RunId | null, UserWait[]>,
  item: OrchestrationV2TurnItem | undefined,
): void {
  if (item?.type !== "approval_request" && item?.type !== "user_input_request") return;
  // The agent keeps working past a message-mode question; its answer arrives as a new message.
  if (item.type === "user_input_request" && item.responseMode === "message") return;
  if (item.startedAt === null) return;
  const wait = {
    startMs: DateTime.toEpochMillis(item.startedAt),
    endMs: item.completedAt === null ? null : DateTime.toEpochMillis(item.completedAt),
  };
  const waits = waitsByRun.get(item.runId);
  if (waits === undefined) waitsByRun.set(item.runId, [wait]);
  else waits.push(wait);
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

/**
 * The live timer's start, moved past the waits answered since then, and whether the live work
 * waits on the user now. A wake keeps the start of the run it continues, so waits of every run
 * since that start count.
 */
export function resolveLiveWork(
  startedAt: string | null,
  liveRunId: RunId | null,
  waitsByRun: UserWaitsByRun,
): { readonly startedAt: string | null; readonly waitingOnUser: boolean } {
  const startMs = startedAt === null ? Number.NaN : Date.parse(startedAt);
  if (waitsByRun.size === 0 || !Number.isFinite(startMs)) {
    return { startedAt, waitingOnUser: false };
  }
  const since = [...waitsByRun].flatMap(([runId, waits]) =>
    runId === null && liveRunId !== null ? [] : waits.filter((wait) => wait.startMs >= startMs),
  );
  const waitedMs = answeredWaitMs(since, startMs, Number.POSITIVE_INFINITY);
  return {
    startedAt:
      waitedMs === 0 ? startedAt : DateTime.formatIso(DateTime.makeUnsafe(startMs + waitedMs)),
    waitingOnUser: (waitsByRun.get(liveRunId) ?? []).some(
      (wait) => wait.endMs === null && wait.startMs >= startMs,
    ),
  };
}
