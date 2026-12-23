import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ScheduledTaskSchedule, ScheduledTaskUpsertSchedule } from "./scheduledTask.ts";
const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("accepts an interval window and keeps rows saved without one", () => {
    expect(decodeSchedule({ type: "interval", everyMs: 30_000 })).toEqual({
      type: "interval",
      everyMs: 30_000,
    });
    const schedule = {
      type: "interval",
      everyMs: 60_000,
      window: { start: "9:00", end: "17:30", weekdays: [1, 5] },
    };
    expect(decodeSchedule(schedule)).toEqual(schedule);
    expect(decodeUpsertSchedule(schedule)).toEqual(schedule);
    for (const decode of [decodeSchedule, decodeUpsertSchedule]) {
      for (const window of [
        { start: "10:00", end: "09:00" },
        { start: "10:00", end: "10:00" },
        { start: "10:00", end: "24:00" },
        { start: "10:00", end: "20:00", weekdays: [7] },
      ]) {
        expect(() => decode({ type: "interval", everyMs: 60_000, window })).toThrow();
      }
    }
  });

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

describe("WebhookFilterPath", () => {
  it.each(["body", "headers.x-event", "body.items[].name", "body.[].id"])(
    "accepts valid filter path %s",
    (path) => {
      expect(decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] })).toEqual({
        type: "webhook",
        filters: [{ path, op: "exists" }],
      });
    },
  );

  it.each(["body.", "body..action", "body.action.", "query.", "body.a. .b", "unknown.action"])(
    "rejects invalid filter path %s on save",
    (path) => {
      expect(() =>
        decodeUpsertSchedule({ type: "webhook", filters: [{ path, op: "exists" }] }),
      ).toThrow();
    },
  );

  it.each(["body..action", "body.action."])("keeps legacy filter path %s readable", (path) => {
    expect(
      decodeSchedule({ type: "webhook", signature: null, filters: [{ path, op: "exists" }] }),
    ).toEqual({
      type: "webhook",
      signature: null,
      filters: [{ path, op: "exists" }],
    });
  });
});
