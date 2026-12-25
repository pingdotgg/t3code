import { describe, expect, it } from "@effect/vitest";
import type { ScheduledTaskSchedule } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";

import {
  isSameSchedule,
  makeSlotCorrections,
  nextScheduledRunAt,
  rezonedFixedTimeSlot,
} from "./Schedule.ts";

const SOFIA = "Europe/Sofia";

function sofia(year: number, month: number, day: number, hour = 9, minute = 0) {
  return DateTime.makeZonedUnsafe(
    { year, month, day, hour, minute, second: 0, millisecond: 0 },
    { timeZone: SOFIA, adjustForTimeZone: true },
  );
}

function localLabel(value: DateTime.DateTime): string {
  const parts = DateTime.toParts(value);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`;
}

function upcomingRuns(
  schedule: ScheduledTaskSchedule,
  from: DateTime.DateTime,
  count: number,
): ReadonlyArray<string> {
  const runs: string[] = [];
  let cursor = from;
  while (runs.length < count) {
    const next = nextScheduledRunAt(schedule, cursor);
    if (next === null) break;
    runs.push(localLabel(next));
    cursor = next;
  }
  return runs;
}

describe("scheduled task schedule calculation", () => {
  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it("does not lose a Saturday run when a clock change skips the starting wall hour", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [6] },
      // Friday at 23:30. The following Saturday has no 23:30 because the clock jumps to Sunday.
      DateTime.makeZonedUnsafe("2026-03-28T01:30:00.000Z", { timeZone: "America/Nuuk" }),
    );
    expect(next ? DateTime.formatIso(next) : null).toBe("2026-03-28T11:00:00.000Z");
  });

  it.each([
    { from: "2026-11-01T05:00:00.000Z", expected: "2026-11-01T05:30:00.000Z" },
    { from: "2026-11-01T05:31:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
    { from: "2026-11-01T06:00:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
  ])("schedules a repeated fall-back time once from $from", ({ from, expected }) => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "01:30", weekdays: [0] },
      DateTime.makeZonedUnsafe(from, { timeZone: "America/New_York" }),
    );
    expect(next ? DateTime.formatIso(next) : null).toBe(expected);
  });

  it("keeps an interval on the cadence of the slot that was due", () => {
    const hourly = { type: "interval", everyMs: 3_600_000 } as const;
    const dueAt = DateTime.makeUnsafe("2026-07-01T09:00:00.000Z");
    const at = (iso: string) =>
      DateTime.formatIso(
        nextScheduledRunAt(hourly, DateTime.makeUnsafe(iso), dueAt) ?? DateTime.makeUnsafe(0),
      );
    // A run that started late still leads to the next whole slot.
    expect(at("2026-07-01T09:00:02.000Z")).toBe("2026-07-01T10:00:00.000Z");
    // After a long delay, slots that already passed are skipped, not run back to back.
    expect(at("2026-07-01T11:30:00.000Z")).toBe("2026-07-01T12:00:00.000Z");
    // A slot still ahead, such as one saved by an edit during the run, is kept.
    expect(at("2026-07-01T08:59:00.000Z")).toBe("2026-07-01T09:00:00.000Z");
  });

  it.each([
    // The next Monday slot, saved in UTC+8, moves an hour later for UTC+7 instead of adding a run.
    { saved: "2026-12-13T23:30:00.000Z", zone: "Asia/Bangkok", moved: "2026-12-14T00:30:00.000Z" },
    { saved: "2026-12-14T00:30:00.000Z", zone: "Asia/Shanghai", moved: "2026-12-13T23:30:00.000Z" },
    // No Monday 07:30 is near a slot saved in UTC-8, so the saved slot stands.
    { saved: "2026-12-14T15:30:00.000Z", zone: "Asia/Tokyo", moved: null },
    { saved: "2026-12-13T23:30:00.000Z", zone: "Asia/Shanghai", moved: null },
  ])("moves a slot saved at $saved to the nearest one in $zone", ({ saved, zone, moved }) => {
    const slot = rezonedFixedTimeSlot(
      { type: "fixed_time", timeOfDay: "07:30", weekdays: [1] },
      DateTime.makeUnsafe(saved),
      DateTime.makeZonedUnsafe("2026-12-12T00:00:00.000Z", { timeZone: zone }),
    );
    expect(slot ? DateTime.formatIso(slot) : null).toBe(moved);
  });

  it("does not schedule a day again when the zone moves west after that day's run", () => {
    // Monday's 07:30 ran in UTC+8; at 06:45 Monday in UTC+7 the saved slot is Tuesday's.
    const slot = rezonedFixedTimeSlot(
      { type: "fixed_time", timeOfDay: "07:30" },
      DateTime.makeUnsafe("2026-12-14T23:30:00.000Z"),
      DateTime.makeZonedUnsafe("2026-12-13T23:45:00.000Z", { timeZone: "Asia/Bangkok" }),
    );
    expect(slot ? DateTime.formatIso(slot) : null).toBe("2026-12-15T00:30:00.000Z");
  });

  it.each([
    // A day ahead, the clock passed over the next day's run.
    { savedAt: "2026-12-25T23:13:00.000Z", now: "2026-12-24T23:13:10.000Z", slot: 26, moved: 25 },
    // Seconds ahead, today's 22:13 has just run and must not run again.
    { savedAt: "2026-12-24T22:13:02.000Z", now: "2026-12-24T22:12:58.000Z", slot: 25, moved: null },
  ])("a daily slot saved at $savedAt moves to $moved at $now", ({ savedAt, now, slot, moved }) => {
    const corrected = makeSlotCorrections().correct(
      "daily",
      { type: "fixed_time", timeOfDay: "22:13" },
      DateTime.makeUnsafe(`2026-12-${slot}T22:13:00.000Z`),
      DateTime.makeZonedUnsafe(now, { timeZone: "UTC" }),
      DateTime.makeUnsafe(savedAt),
    );
    expect(corrected ? DateTime.formatIso(corrected) : null).toBe(
      moved === null ? null : `2026-12-${moved}T22:13:00.000Z`,
    );
  });

  it("runs on the chosen days of every month", () => {
    expect(
      upcomingRuns(
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [6, 4] },
        sofia(2026, 10, 19, 10),
        4,
      ),
    ).toEqual(["2026-11-04 09:00", "2026-11-06 09:00", "2026-12-04 09:00", "2026-12-06 09:00"]);
  });

  it("runs a day a month doesn't have on that month's last day", () => {
    expect(
      upcomingRuns(
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [31] },
        sofia(2026, 1, 31, 10),
        5,
      ),
    ).toEqual([
      "2026-02-28 09:00",
      "2026-03-31 09:00",
      "2026-04-30 09:00",
      "2026-05-31 09:00",
      "2026-06-30 09:00",
    ]);
    // The 30th and the 31st share April's last day, so April runs once.
    expect(
      upcomingRuns(
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [30, 31] },
        sofia(2026, 4, 1),
        3,
      ),
    ).toEqual(["2026-04-30 09:00", "2026-05-30 09:00", "2026-05-31 09:00"]);
    // 29 February runs on the 28th outside leap years.
    expect(
      upcomingRuns(
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [29], months: [2] },
        sofia(2026, 1, 1),
        3,
      ),
    ).toEqual(["2026-02-28 09:00", "2027-02-28 09:00", "2028-02-29 09:00"]);
  });

  it("limits runs to the chosen months across a year boundary", () => {
    expect(
      upcomingRuns(
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [5], months: [1, 4, 7, 10] },
        sofia(2026, 10, 19, 10),
        4,
      ),
    ).toEqual(["2027-01-05 09:00", "2027-04-05 09:00", "2027-07-05 09:00", "2027-10-05 09:00"]);
    expect(
      upcomingRuns(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1], months: [1] },
        sofia(2026, 2, 1),
        2,
      ),
    ).toEqual(["2027-01-04 09:00", "2027-01-11 09:00"]);
  });

  it("keeps a monthly run on local wall-clock time across a daylight-saving change", () => {
    const schedule = { type: "fixed_time", timeOfDay: "09:00", monthDays: [4] } as const;
    const october = nextScheduledRunAt(schedule, sofia(2026, 10, 1));
    const november = october === null ? null : nextScheduledRunAt(schedule, october);
    // Sofia leaves summer time (UTC+3) for UTC+2 on 25 October.
    expect(october ? DateTime.formatIso(DateTime.toUtc(october)) : null).toBe(
      "2026-10-04T06:00:00.000Z",
    );
    expect(november ? DateTime.formatIso(DateTime.toUtc(november)) : null).toBe(
      "2026-11-04T07:00:00.000Z",
    );
  });

  it("compares schedules structurally", () => {
    expect(
      isSameSchedule(
        { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
        { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 120_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [6, 4, 4], months: [10, 1] },
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [4, 6], months: [1, 10] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        {
          type: "fixed_time",
          timeOfDay: "09:00",
          monthDays: Array.from({ length: 31 }, (_, index) => index + 1),
          months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [4] },
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [5] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [5] },
        { type: "fixed_time", timeOfDay: "09:00", monthDays: [5], months: [1, 4, 7, 10] },
      ),
    ).toBe(false);
  });
});
