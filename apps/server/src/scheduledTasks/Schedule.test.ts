import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  isSameSchedule,
  makeSlotCorrections,
  nextScheduledRunAt,
  rezonedSlot,
} from "./Schedule.ts";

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
    // Created at 10:17, three-hourly from 09:00 runs on the clock and through the night.
    { every: 180, from: "2026-07-01T10:17:42-04:00", next: "2026-07-01T12:00:00-04:00" },
    { every: 180, from: "2026-07-01T21:00:00-04:00", next: "2026-07-02T00:00:00-04:00" },
    { every: 180, from: "2026-07-02T06:00:00-04:00", next: "2026-07-02T09:00:00-04:00" },
    // An interval that does not divide a day starts over at the start time.
    { every: 300, from: "2026-07-02T05:00:00-04:00", next: "2026-07-02T09:00:00-04:00" },
    { every: 1440, from: "2026-07-01T09:00:00-04:00", next: "2026-07-02T09:00:00-04:00" },
    // Clocks go forward at 02:00 and back at 02:00; 03:00 stays 03:00.
    { every: 180, from: "2026-03-08T00:00:00-05:00", next: "2026-03-08T03:00:00-04:00" },
    { every: 180, from: "2026-11-01T00:00:00-04:00", next: "2026-11-01T03:00:00-05:00" },
    // The skipped 02:15 does not push out 03:00. A skipped 02:20 still gets its run.
    { every: 45, from: "2026-03-08T01:30:00-05:00", next: "2026-03-08T03:00:00-04:00" },
    { every: 1040, from: "2026-03-07T09:00:00-05:00", next: "2026-03-08T03:20:00-04:00" },
    // The repeated hour gets every sub-hour run, but not a second 01:30 of a longer interval.
    { every: 30, from: "2026-11-01T01:30:00-04:00", next: "2026-11-01T01:00:00-05:00" },
    { every: 90, from: "2026-11-01T01:10:00-05:00", next: "2026-11-01T03:00:00-05:00" },
  ])("runs every $every min from 09:00: $from is followed by $next", ({ every, from, next }) => {
    const slot = nextScheduledRunAt(
      { type: "interval", everyMs: every * 60_000, startTime: "09:00" },
      DateTime.makeZonedUnsafe(from, { timeZone: "America/New_York" }),
      // The slot that was due does not matter: the start time decides.
      DateTime.makeUnsafe("2026-01-01T00:07:00.000Z"),
    );
    expect(slot ? DateTime.formatIso(slot) : null).toBe(
      DateTime.formatIso(DateTime.makeUnsafe(next)),
    );
  });

  it("keeps an hourly run on its minute where clocks change by half an hour", () => {
    const slot = nextScheduledRunAt(
      { type: "interval", everyMs: 3_600_000, startTime: "09:45" },
      DateTime.makeZonedUnsafe("2026-10-04T01:45:00+10:30", { timeZone: "Australia/Lord_Howe" }),
    );
    expect(slot ? DateTime.formatIso(slot) : null).toBe("2026-10-03T15:45:00.000Z");
  });

  it("keeps a started interval on its clock times when the zone or the clock changes", () => {
    const schedule = { type: "interval", everyMs: 10_800_000, startTime: "09:00" } as const;
    // The 05:00 run of a 20-hour interval just ran in UTC+8. In UTC+7 the saved 09:00 stays
    // 09:00 and does not become a second 05:00.
    const afterShortGap = rezonedSlot(
      { ...schedule, everyMs: 72_000_000 },
      DateTime.makeUnsafe("2026-12-14T01:00:00.000Z"),
      DateTime.makeZonedUnsafe("2026-12-13T21:05:00.000Z", { timeZone: "Asia/Bangkok" }),
    );
    expect(afterShortGap ? DateTime.formatIso(afterShortGap) : null).toBe(
      "2026-12-14T02:00:00.000Z",
    );
    // Noon saved in UTC+8, read in UTC+7.
    const moved = rezonedSlot(
      schedule,
      DateTime.makeUnsafe("2026-12-14T04:00:00.000Z"),
      DateTime.makeZonedUnsafe("2026-12-14T01:05:00.000Z", { timeZone: "Asia/Bangkok" }),
    );
    expect(moved ? DateTime.formatIso(moved) : null).toBe("2026-12-14T05:00:00.000Z");
    // The 12:00 run just fired; two seconds back it must not fire again.
    const corrected = makeSlotCorrections().correct(
      "started",
      schedule,
      DateTime.makeUnsafe("2026-12-14T15:00:00.000Z"),
      DateTime.makeZonedUnsafe("2026-12-14T11:59:58.000Z", { timeZone: "UTC" }),
      DateTime.makeUnsafe("2026-12-14T12:00:01.000Z"),
    );
    expect(corrected).toBeNull();
    // The 11:50, 11:55 and 12:00 runs all happened before the clock went back to 11:45.
    const fiveMinutely = makeSlotCorrections().correct(
      "used",
      { ...schedule, everyMs: 300_000 },
      DateTime.makeUnsafe("2026-12-14T12:05:00.000Z"),
      DateTime.makeZonedUnsafe("2026-12-14T11:45:00.000Z", { timeZone: "UTC" }),
      DateTime.makeUnsafe("2026-12-14T12:00:00.000Z"),
      DateTime.makeUnsafe("2026-12-14T12:00:00.000Z"),
    );
    expect(fiveMinutely).toBeNull();
  });

  it.each([
    // The next Monday slot, saved in UTC+8, moves an hour later for UTC+7 instead of adding a run.
    { saved: "2026-12-13T23:30:00.000Z", zone: "Asia/Bangkok", moved: "2026-12-14T00:30:00.000Z" },
    { saved: "2026-12-14T00:30:00.000Z", zone: "Asia/Shanghai", moved: "2026-12-13T23:30:00.000Z" },
    // No Monday 07:30 is near a slot saved in UTC-8, so the saved slot stands.
    { saved: "2026-12-14T15:30:00.000Z", zone: "Asia/Tokyo", moved: null },
    { saved: "2026-12-13T23:30:00.000Z", zone: "Asia/Shanghai", moved: null },
  ])("moves a slot saved at $saved to the nearest one in $zone", ({ saved, zone, moved }) => {
    const slot = rezonedSlot(
      { type: "fixed_time", timeOfDay: "07:30", weekdays: [1] },
      DateTime.makeUnsafe(saved),
      DateTime.makeZonedUnsafe("2026-12-12T00:00:00.000Z", { timeZone: zone }),
    );
    expect(slot ? DateTime.formatIso(slot) : null).toBe(moved);
  });

  it("does not schedule a day again when the zone moves west after that day's run", () => {
    // Monday's 07:30 ran in UTC+8; at 06:45 Monday in UTC+7 the saved slot is Tuesday's.
    const slot = rezonedSlot(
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
        { type: "interval", everyMs: 60_000, startTime: "9:00" },
        { type: "interval", everyMs: 60_000, startTime: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000, startTime: "09:00" },
        { type: "interval", everyMs: 60_000 },
      ),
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
  });
});
