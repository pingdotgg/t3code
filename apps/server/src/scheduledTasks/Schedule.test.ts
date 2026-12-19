import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  isOutsideIntervalWindow,
  isSameSchedule,
  makeSlotCorrections,
  nextScheduledRunAt,
  rezonedFixedTimeSlot,
} from "./Schedule.ts";

/** Wall time in Los Angeles, July 2026. July 6 is a Monday. */
const local = (day: number, hour: number, minute: number) =>
  DateTime.makeZonedUnsafe(
    { year: 2026, month: 7, day, hour, minute, second: 0, millisecond: 0 },
    { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
  );
const newYork = (iso: string) => DateTime.makeZonedUnsafe(iso, { timeZone: "America/New_York" });
const isoOf = (next: DateTime.DateTime | null) => (next === null ? null : DateTime.formatIso(next));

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

  it.each([
    { name: "keeps a slot inside the window", from: [6, 15, 0], next: [6, 16, 0] },
    { name: "opens the window that starts later today", from: [6, 8, 30], next: [6, 10, 0] },
    { name: "treats the window end as outside", from: [6, 19, 0], next: [7, 10, 0] },
    { name: "resumes the next morning", from: [6, 19, 30], next: [7, 10, 0] },
    { name: "waits for an allowed weekday", from: [3, 19, 30], next: [6, 10, 0], weekdays: [1, 5] },
    {
      name: "reads an empty weekday list as every day",
      from: [4, 15, 0],
      next: [4, 16, 0],
      weekdays: [],
    },
    {
      name: "opens the window when a long interval lands past it",
      from: [6, 9, 0],
      next: [6, 10, 0],
      everyMs: 12 * 3_600_000,
    },
  ] as const)("$name", ({ from, next, weekdays, everyMs }) => {
    const result = nextScheduledRunAt(
      {
        type: "interval",
        everyMs: everyMs ?? 3_600_000,
        window: { start: "10:00", end: "20:00", ...(weekdays === undefined ? {} : { weekdays }) },
      },
      local(from[0], from[1], from[2]),
    );
    expect(isoOf(result)).toBe(isoOf(local(next[0], next[1], next[2])));
  });

  it("keeps the cadence of the due slot inside a window, and none without one", () => {
    const window = { start: "09:00", end: "17:00" };
    const dueAt = local(6, 10, 0);
    const windowed = (from: DateTime.DateTime) =>
      isoOf(nextScheduledRunAt({ type: "interval", everyMs: 3_600_000, window }, from, dueAt));
    const plain = (from: DateTime.DateTime) =>
      isoOf(nextScheduledRunAt({ type: "interval", everyMs: 3_600_000 }, from, dueAt));
    // A late start and a long delay both stay on the slots counted from 10:00.
    expect(windowed(DateTime.add(dueAt, { seconds: 2 }))).toBe(isoOf(local(6, 11, 0)));
    expect(windowed(local(6, 12, 30))).toBe(isoOf(local(6, 13, 0)));
    // The slot at the window end moves to the next opening; without a window it stays.
    expect(windowed(local(6, 16, 30))).toBe(isoOf(local(7, 9, 0)));
    expect(plain(local(6, 16, 30))).toBe(isoOf(local(6, 17, 0)));
    expect(plain(local(6, 22, 30))).toBe(isoOf(local(6, 23, 0)));
  });

  it("skips window starts that daylight saving moves past the end", () => {
    // March 9 2025 has no 02:30 in New York; its start would land at 03:30.
    const every = (weekdays?: ReadonlyArray<number>) => ({
      type: "interval" as const,
      everyMs: 60_000,
      window: { start: "02:30", end: "03:00", ...(weekdays === undefined ? {} : { weekdays }) },
    });
    expect(isoOf(nextScheduledRunAt(every(), newYork("2025-03-08T17:00:00.000Z")))).toBe(
      "2025-03-10T06:30:00.000Z",
    );
    // A Sunday-only window skips March 9 and opens on March 16.
    expect(isoOf(nextScheduledRunAt(every([0]), newYork("2025-03-02T07:59:00.000Z")))).toBe(
      "2025-03-16T06:30:00.000Z",
    );
  });

  it("opens the later copy of a start in the repeated fall-back hour", () => {
    const window = { start: "01:30", end: "01:45" };
    // 01:50 EDT on November 1 2026; 01:30 comes again at 06:30Z, in EST.
    expect(
      isoOf(
        nextScheduledRunAt(
          { type: "interval", everyMs: 3_600_000, window },
          newYork("2026-11-01T05:50:00.000Z"),
        ),
      ),
    ).toBe("2026-11-01T06:30:00.000Z");
    // Lord Howe falls back by half an hour.
    expect(
      isoOf(
        nextScheduledRunAt(
          { type: "interval", everyMs: 3_600_000, window: { start: "01:35", end: "01:45" } },
          DateTime.makeZonedUnsafe(
            { year: 2026, month: 4, day: 5, hour: 1, minute: 50 },
            { timeZone: "Australia/Lord_Howe", adjustForTimeZone: true },
          ),
        ),
      ),
    ).toBe("2026-04-04T15:05:00.000Z");
  });

  it("finds a due windowed interval outside its window once it closes", () => {
    const schedule = {
      type: "interval" as const,
      everyMs: 3_600_000,
      window: { start: "10:00", end: "20:00" },
    };
    const dueAt = local(6, 19, 30);
    expect(isOutsideIntervalWindow(schedule, dueAt, local(6, 19, 50))).toBe(false);
    expect(isOutsideIntervalWindow(schedule, dueAt, local(6, 21, 0))).toBe(true);
    // Yesterday's tick is not made up in today's window.
    expect(isOutsideIntervalWindow(schedule, dueAt, local(7, 10, 30))).toBe(true);
    expect(
      isOutsideIntervalWindow({ type: "interval", everyMs: 3_600_000 }, dueAt, local(6, 21, 0)),
    ).toBe(false);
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
    const window = { start: "09:00", end: "17:00" };
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 30_000, window: { ...window, weekdays: [1, 5] } },
        {
          type: "interval",
          everyMs: 60_000,
          window: { start: "9:00", end: "17:00", weekdays: [5, 1, 1] },
        },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000, window },
        {
          type: "interval",
          everyMs: 60_000,
          window: { ...window, weekdays: [0, 1, 2, 3, 4, 5, 6] },
        },
      ),
    ).toBe(true);
    for (const other of [undefined, { ...window, end: "18:00" }, { ...window, weekdays: [1] }]) {
      expect(
        isSameSchedule(
          { type: "interval", everyMs: 60_000, window },
          { type: "interval", everyMs: 60_000, ...(other === undefined ? {} : { window: other }) },
        ),
      ).toBe(false);
    }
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
