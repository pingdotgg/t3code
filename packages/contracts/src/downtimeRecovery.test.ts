import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  computeLastMissedOccurrence,
  DEFAULT_RECOVERY_CATCH_UP_WINDOW_MS,
  makeOccurrenceKey,
} from "./downtimeRecovery.ts";
import type { ScheduledTaskSchedule } from "./scheduledTask.ts";

const localMs = (day: number, hour: number, minute: number) =>
  DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 1, day, hour, minute, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );

const HOUR = 60 * 60 * 1000;

describe("makeOccurrenceKey", () => {
  it("is deterministic and stable", () => {
    expect(makeOccurrenceKey("task-1", "2026-01-01T09:00:00.000Z")).toBe(
      "task-1:2026-01-01T09:00:00.000Z",
    );
    expect(makeOccurrenceKey("task-1", "2026-01-01T09:00:00.000Z")).toBe(
      makeOccurrenceKey("task-1", "2026-01-01T09:00:00.000Z"),
    );
  });
});

describe("computeLastMissedOccurrence", () => {
  it("an interval missing five occurrences returns only the last, counting five, in O(1)", () => {
    const schedule: ScheduledTaskSchedule = { type: "interval", everyMs: HOUR };
    const firstMissedAtMs = Date.parse("2026-01-01T00:00:00.000Z");
    const nowMs = firstMissedAtMs + 5 * HOUR - 1;
    const result = computeLastMissedOccurrence({ schedule, firstMissedAtMs, nowMs });
    expect(result).not.toBeNull();
    expect(result!.missedCount).toBe(5);
    expect(result!.lastMissedAtMs).toBe(firstMissedAtMs + 4 * HOUR);
    expect(result!.withinWindow).toBe(true);
  });

  it("an interval missing millions of occurrences still answers arithmetically", () => {
    const schedule: ScheduledTaskSchedule = { type: "interval", everyMs: 60_000 };
    const firstMissedAtMs = Date.parse("2020-01-01T00:00:00.000Z");
    const nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const result = computeLastMissedOccurrence({ schedule, firstMissedAtMs, nowMs });
    expect(result).not.toBeNull();
    expect(result!.lastMissedAtMs).toBeLessThanOrEqual(nowMs);
    expect(result!.lastMissedAtMs).toBeGreaterThanOrEqual(nowMs - 60_000);
    // The last occurrence of a dense interval is always recent, however long the outage.
    expect(result!.withinWindow).toBe(true);
  });

  it("a fixed_time schedule missing three days returns only the last day, counting three", () => {
    const schedule: ScheduledTaskSchedule = { type: "fixed_time", timeOfDay: "09:30" };
    // Local time, Jan 1 through Jan 3 at 09:30: three occurrences, the last on Jan 3.
    const firstMissedAtMs = localMs(1, 9, 30);
    const nowMs = localMs(3, 10, 0);
    const result = computeLastMissedOccurrence({ schedule, firstMissedAtMs, nowMs });
    expect(result).not.toBeNull();
    expect(result!.missedCount).toBe(3);
    expect(result!.lastMissedAtMs).toBe(localMs(3, 9, 30));
  });

  it("a fixed_time schedule restricted to weekdays skips other days", () => {
    // 2026-01-03 is a Saturday, 2026-01-05 a Monday.
    const firstMissedAtMs = Date.parse("2026-01-03T09:00:00.000Z");
    const nowMs = Date.parse("2026-01-06T12:00:00.000Z");
    const result = computeLastMissedOccurrence({
      schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
      firstMissedAtMs,
      nowMs,
    });
    expect(result).not.toBeNull();
    expect(result!.missedCount).toBe(1);
    expect(
      DateTime.toParts(
        DateTime.makeZonedUnsafe(result!.lastMissedAtMs, { timeZone: DateTime.zoneMakeLocal() }),
      ).weekDay,
    ).toBe(1);
  });

  it("flags occurrences outside the catch-up window", () => {
    const firstMissedAtMs = Date.parse("2026-01-01T00:00:00.000Z");
    const result = computeLastMissedOccurrence({
      schedule: { type: "once", runAt: "2026-01-01T00:00:00Z" },
      firstMissedAtMs,
      nowMs: firstMissedAtMs + DEFAULT_RECOVERY_CATCH_UP_WINDOW_MS + HOUR,
    });
    expect(result).not.toBeNull();
    expect(result!.withinWindow).toBe(false);
  });

  it("a once schedule counts exactly one occurrence", () => {
    const firstMissedAtMs = Date.parse("2026-01-01T00:00:00.000Z");
    const result = computeLastMissedOccurrence({
      schedule: { type: "once", runAt: "2026-01-01T00:00:00Z" },
      firstMissedAtMs,
      nowMs: firstMissedAtMs + 1000,
    });
    expect(result).toEqual({
      lastMissedAtMs: firstMissedAtMs,
      missedCount: 1,
      withinWindow: true,
    });
  });

  it("webhook schedules never catch up", () => {
    const result = computeLastMissedOccurrence({
      schedule: { type: "webhook", signature: null },
      firstMissedAtMs: Date.parse("2026-01-01T00:00:00.000Z"),
      nowMs: Date.parse("2026-01-02T00:00:00.000Z"),
    });
    expect(result).toBeNull();
  });
});
