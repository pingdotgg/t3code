import { describe, expect, it } from "@effect/vitest";
import { MIN_SCHEDULED_TASK_INTERVAL_MS, type ScheduledTaskSchedule } from "@t3tools/contracts";
import { arb, forAll } from "@t3tools/shared/testing/propertyCheck";
import * as DateTime from "effect/DateTime";

import { isMissedFixedTimeRun, isSameSchedule, nextScheduledRunAt } from "./Schedule.ts";

const weekdaySubsetArb = arb.array(arb.integer(0, 6), { minLength: 0, maxLength: 7 });

const timeOfDayArb = arb.record({
  hour: arb.integer(0, 23),
  minute: arb.integer(0, 59),
  padHour: arb.boolean(),
});

const formatTime = (t: {
  readonly hour: number;
  readonly minute: number;
  readonly padHour: boolean;
}) =>
  `${t.padHour ? String(t.hour).padStart(2, "0") : String(t.hour)}:${String(t.minute).padStart(2, "0")}`;

describe("Schedule property tests", () => {
  it("interval schedules are strictly monotonic and honor MIN_SCHEDULED_TASK_INTERVAL_MS across DST & leap years", () => {
    forAll(
      arb.record({
        fromMs: arb.timestampMs(),
        everyMs: arb.integer(1, 7 * 24 * 60 * 60 * 1000),
      }),
      ({ fromMs, everyMs }) => {
        const from = DateTime.makeUnsafe(fromMs);
        const schedule: ScheduledTaskSchedule = { type: "interval", everyMs };
        const next = nextScheduledRunAt(schedule, from);
        expect(next).not.toBeNull();
        const delta = DateTime.toEpochMillis(next!) - fromMs;
        expect(delta).toBe(Math.max(everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS));
        expect(delta).toBeGreaterThanOrEqual(MIN_SCHEDULED_TASK_INTERVAL_MS);
      },
      { runs: 300, seed: 202601 },
    );
  });

  it("fixed_time schedules always advance strictly into the future within 8 days and match requested weekdays", () => {
    forAll(
      arb.record({
        fromMs: arb.timestampMs(),
        time: timeOfDayArb,
        weekdays: weekdaySubsetArb,
      }),
      ({ fromMs, time, weekdays }) => {
        const from = DateTime.makeUnsafe(fromMs);
        const schedule: ScheduledTaskSchedule = {
          type: "fixed_time",
          timeOfDay: formatTime(time),
          ...(weekdays.length > 0 ? { weekdays } : {}),
        };
        const next = nextScheduledRunAt(schedule, from);
        expect(next).not.toBeNull();
        const nextMs = DateTime.toEpochMillis(next!);
        expect(nextMs).toBeGreaterThan(fromMs);
        expect(nextMs - fromMs).toBeLessThanOrEqual(8 * 24 * 60 * 60 * 1000);
        const parts = DateTime.toParts(next!);
        expect(parts.hour).toBe(time.hour);
        expect(parts.minute).toBe(time.minute);
        if (weekdays.length > 0) {
          expect(weekdays).toContain(parts.weekDay);
        }
        // Determinism / idempotency for identical inputs.
        const second = nextScheduledRunAt(schedule, from);
        expect(DateTime.toEpochMillis(second!)).toBe(nextMs);
      },
      { runs: 300, seed: 202602 },
    );
  });

  it("once schedules fire strictly when runAt > from and return null otherwise", () => {
    forAll(
      arb.record({
        fromMs: arb.timestampMs(),
        offsetMs: arb.integer(-86_400_000, 86_400_000),
      }),
      ({ fromMs, offsetMs }) => {
        const from = DateTime.makeUnsafe(fromMs);
        const targetIso = DateTime.formatIso(DateTime.makeUnsafe(fromMs + offsetMs));
        const schedule: ScheduledTaskSchedule = { type: "once", runAt: targetIso };
        const next = nextScheduledRunAt(schedule, from);
        if (offsetMs > 0) {
          expect(next).not.toBeNull();
          expect(DateTime.toEpochMillis(next!)).toBe(fromMs + offsetMs);
        } else {
          expect(next).toBeNull();
        }
      },
      { runs: 200, seed: 202603 },
    );
  });

  it("isSameSchedule is reflexive, symmetric, and invariant to hour padding and weekday ordering", () => {
    forAll(
      arb.record({
        time: timeOfDayArb,
        weekdays: weekdaySubsetArb,
      }),
      ({ time, weekdays }) => {
        const a: ScheduledTaskSchedule = {
          type: "fixed_time",
          timeOfDay: `${String(time.hour).padStart(2, "0")}:${String(time.minute).padStart(2, "0")}`,
          weekdays,
        };
        const b: ScheduledTaskSchedule = {
          type: "fixed_time",
          timeOfDay: `${String(time.hour)}:${String(time.minute).padStart(2, "0")}`,
          weekdays: [...weekdays].reverse(),
        };
        expect(isSameSchedule(a, a)).toBe(true);
        expect(isSameSchedule(a, b)).toBe(true);
        expect(isSameSchedule(b, a)).toBe(true);
      },
      { runs: 200, seed: 202604 },
    );
  });

  it("isMissedFixedTimeRun enforces the exact 10-minute grace boundary", () => {
    forAll(
      arb.record({
        dueMs: arb.timestampMs(),
        lagMs: arb.integer(-60_000, 20 * 60_000),
      }),
      ({ dueMs, lagMs }) => {
        const due = DateTime.makeUnsafe(dueMs);
        const now = DateTime.makeUnsafe(dueMs + lagMs);
        const fixed: ScheduledTaskSchedule = { type: "fixed_time", timeOfDay: "09:00" };
        expect(isMissedFixedTimeRun(fixed, due, now)).toBe(lagMs > 10 * 60_000);
        const interval: ScheduledTaskSchedule = { type: "interval", everyMs: 60_000 };
        expect(isMissedFixedTimeRun(interval, due, now)).toBe(false);
      },
      { runs: 200, seed: 202605 },
    );
  });
});
