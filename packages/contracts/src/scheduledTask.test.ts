import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ScheduledTaskUpsertSchedule } from "./scheduledTask.ts";
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("accepts a one-time run only with an offset", () => {
    for (const runAt of ["2026-11-03T09:00Z", "2026-11-03T09:00:00.000-08:00"]) {
      expect(decodeUpsertSchedule({ type: "once", runAt })).toEqual({ type: "once", runAt });
    }
    for (const runAt of [
      "2026-11-03T09:00",
      "2026-13-03T09:00Z",
      "2026-02-30T09:00Z",
      "9999-12-31T23:30-01:00",
      "0000-01-01T00:00+00:01",
      "tomorrow",
    ]) {
      expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
    }
  });
});

it.each(["literal", "{{body.bad", "{{unknown.field}}"])(
  "rejects invalid dedupe template %s",
  (replayKey) => {
    expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
    expect(() =>
      decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
    ).toThrow();
  },
);

describe("fixed_time calendar fields", () => {
  it("accepts days of the month limited to chosen months", () => {
    const quarterly = {
      type: "fixed_time",
      timeOfDay: "09:00",
      monthDays: [5],
      months: [1, 4, 7, 10],
    };
    expect(decodeUpsertSchedule(quarterly)).toEqual(quarterly);
  });

  it("rejects weekdays combined with days of the month", () => {
    expect(() =>
      decodeUpsertSchedule({
        type: "fixed_time",
        timeOfDay: "09:00",
        weekdays: [1],
        monthDays: [4],
      }),
    ).toThrow("Choose weekdays or days of the month, not both.");
  });
});
