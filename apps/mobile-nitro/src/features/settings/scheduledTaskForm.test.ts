import { describe, expect, it } from "@effect/vitest";

import {
  describeSchedule,
  scheduleDraftFor,
  scheduleFromDraft,
  toggleWeekday,
} from "./scheduledTaskForm.ts";

describe("scheduleFromDraft", () => {
  it("saves every day without a weekday list", () => {
    expect(
      scheduleFromDraft({
        mode: "fixed_time",
        timeOfDay: " 9:30 ",
        weekdays: [0, 1, 2, 3, 4, 5, 6],
      }),
    ).toEqual({ schedule: { type: "fixed_time", timeOfDay: "9:30" } });
  });

  it("keeps a partial week and rejects bad times or no days", () => {
    expect(scheduleFromDraft({ mode: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] })).toEqual(
      {
        schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      },
    );
    expect(
      scheduleFromDraft({ mode: "fixed_time", timeOfDay: "25:00", weekdays: [1] }),
    ).toHaveProperty("error");
    expect(
      scheduleFromDraft({ mode: "fixed_time", timeOfDay: "09:00", weekdays: [] }),
    ).toHaveProperty("error");
  });

  it("turns minutes into an interval and rejects non-integers", () => {
    expect(scheduleFromDraft({ mode: "interval", intervalMinutes: "15" })).toEqual({
      schedule: { type: "interval", everyMs: 900_000 },
    });
    expect(scheduleFromDraft({ mode: "interval", intervalMinutes: "1.5" })).toHaveProperty("error");
    expect(scheduleFromDraft({ mode: "interval", intervalMinutes: "0" })).toHaveProperty("error");
  });
});

describe("scheduleDraftFor", () => {
  it("round-trips timer schedules and leaves the others alone", () => {
    expect(
      scheduleDraftFor({ type: "fixed_time", timeOfDay: "08:00", weekdays: [5, 1, 1] }),
    ).toEqual({
      mode: "fixed_time",
      timeOfDay: "08:00",
      weekdays: [1, 5],
    });
    expect(scheduleDraftFor({ type: "interval", everyMs: 3_600_000 })).toEqual({
      mode: "interval",
      intervalMinutes: "60",
    });
    expect(scheduleDraftFor({ type: "once", runAt: "2026-12-01T09:00:00Z" })).toBeNull();
  });
});

describe("describeSchedule", () => {
  it("names common schedules", () => {
    expect(
      describeSchedule({ type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] }),
    ).toBe("Weekdays at 09:00");
    expect(describeSchedule({ type: "fixed_time", timeOfDay: "09:00" })).toBe("Every day at 09:00");
    expect(describeSchedule({ type: "interval", everyMs: 7_200_000 })).toBe("Every 2 hours");
    expect(describeSchedule({ type: "interval", everyMs: 900_000 })).toBe("Every 15 minutes");
  });
});

describe("toggleWeekday", () => {
  it("adds in order and removes", () => {
    expect(toggleWeekday([1, 5], 3)).toEqual([1, 3, 5]);
    expect(toggleWeekday([1, 3, 5], 3)).toEqual([1, 5]);
  });
});
