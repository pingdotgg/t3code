import type { DreamRun } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";

/** Waits before each retry of a failed day. After the last one, the next day's run catches up. */
const RETRY_DELAYS = [Duration.minutes(15), Duration.hours(1), Duration.hours(4)];
export const TRIES_PER_DAY = RETRY_DELAYS.length + 1;

/** When the next run is due, which is in the past when one was missed. */
export const nextDreamAt = (input: {
  /** In the zone `timeOfDay` is in. */
  readonly now: DateTime.Zoned;
  readonly timeOfDay: string;
  /** When the user turned Dreaming on or moved its time, which starts nothing by itself. */
  readonly changedAt: DateTime.Utc;
  /** Newest first. */
  readonly recentRuns: ReadonlyArray<
    Pick<DreamRun, "status" | "windowStart" | "startedAt" | "finishedAt">
  >;
}): DateTime.DateTime => {
  const { now, changedAt, recentRuns } = input;
  const next = (from: DateTime.DateTime) =>
    nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: input.timeOfDay },
      DateTime.setZone(from, now.zone),
    ) ?? DateTime.add(from, { days: 1 });

  const lastSuccess = recentRuns.find((run) => run.status === "succeeded");
  const coveredSince = lastSuccess?.startedAt ?? recentRuns[0]?.windowStart;
  const since =
    coveredSince === undefined
      ? changedAt
      : DateTime.max(DateTime.makeUnsafe(coveredSince), changedAt);
  // However long the server was away, one run covers it all, so only the latest slot matters.
  let slot = next(DateTime.max(since, DateTime.subtract(now, { days: 2 })));
  for (let later = next(slot); DateTime.isLessThanOrEqualTo(later, now); later = next(slot)) {
    slot = later;
  }
  if (DateTime.isGreaterThan(slot, now)) return slot;

  const failures = recentRuns.filter(
    (run) =>
      run.status === "failed" &&
      DateTime.isGreaterThanOrEqualTo(DateTime.makeUnsafe(run.startedAt), slot),
  );
  const [lastFailure] = failures;
  if (lastFailure === undefined) return slot;
  const delay = RETRY_DELAYS[failures.length - 1];
  return delay === undefined
    ? next(slot)
    : DateTime.addDuration(DateTime.makeUnsafe(lastFailure.finishedAt), delay);
};
