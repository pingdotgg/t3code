import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  ScheduledTaskOutput,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";
const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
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

describe("event triggers and outputs", () => {
  it("refuses a Slack filter regex that does not compile", () => {
    const base = { type: "slack_message", botId: "bot:1", channel: "C0123" };
    expect(decodeUpsertSchedule({ ...base, regex: "deploy (prod|stage)" })).toMatchObject(base);
    expect(() => decodeUpsertSchedule({ ...base, regex: "deploy (prod" })).toThrow();
  });

  it("needs a place for a Slack post and both halves of a PR address", () => {
    const decodeOutput = Schema.decodeUnknownSync(ScheduledTaskOutput);
    expect(decodeOutput({ type: "slack_post", botId: "bot:1", channel: "C0123" })).toBeTruthy();
    expect(decodeOutput({ type: "slack_post", botId: "bot:1", thread: "trigger" })).toBeTruthy();
    expect(() => decodeOutput({ type: "slack_post", botId: "bot:1" })).toThrow();
    expect(decodeOutput({ type: "pr_comment" })).toEqual({ type: "pr_comment" });
    expect(() => decodeOutput({ type: "pr_comment", repo: "o/r" })).toThrow();
  });
});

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
