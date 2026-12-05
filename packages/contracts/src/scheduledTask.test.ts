import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTaskFallbackModelSelections,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
  scheduledTaskFallbackModelIssue,
} from "./scheduledTask.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("keeps legacy sub-minute persisted schedules readable", () => {
    expect(
      decodeSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
      }),
    ).toEqual({
      type: "interval",
      everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
    });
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

it.each([
  "literal",
  " ",
  "\t\n",
  "{{body.bad",
  "{{unknown.field}}",
  "{{body.issue..id}}",
  "{{body.issue. .id}}",
  "{{query.foo.}}",
  "{{query. }}",
])("rejects invalid dedupe template %s", (replayKey) => {
  expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
  expect(() =>
    decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
  ).toThrow();
});
it.each(["replayKey", "coalesceKey"])(
  "explains a %s without a placeholder instead of 'Expected <filter>'",
  (field) => {
    const decode = () => decodeUpsertSchedule({ type: "webhook", dedupe: { [field]: "links" } });
    expect(decode).toThrow(/placeholder/);
    expect(decode).toThrow(/\{\{body\.id\}\}/);
    expect(decode).not.toThrow(/Expected <filter>/);
  },
);
it("accepts dedupe templates whose key names contain spaces", () => {
  const dedupe = {
    replayKey: "{{query.pull request}}",
    coalesceKey: "pr-{{ body.pull request.id }}",
  };
  expect(decodeUpsertSchedule({ type: "webhook", dedupe })).toEqual({ type: "webhook", dedupe });
});
describe("webhook filters", () => {
  const accepts = (filters: unknown) => {
    try {
      decodeUpsertSchedule({ type: "webhook", filters });
      return true;
    } catch {
      return false;
    }
  };

  it("rejects empty or unknown paths, unknown ops, and values that do not fit the op", () => {
    expect(accepts([{ path: "", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "  ", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "request", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "header.x-github-event", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "in", value: "opened" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "in", value: [] }])).toBe(false);
    for (const value of ["", " opened", "opened ", "a,b"]) {
      expect(accepts([{ path: "body.action", op: "in", value: [value] }])).toBe(false);
    }
    expect(accepts([{ path: "body.label.name", op: "in", value: ["needs review"] }])).toBe(true);
    expect(accepts([{ path: "body.action", op: "equals" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "matches", value: "^opened$" }])).toBe(false);
  });
});

describe("ScheduledTaskFallbackModelSelections", () => {
  const decodeFallbacks = Schema.decodeUnknownSync(ScheduledTaskFallbackModelSelections);
  const model = (instance: string, slug: string) => ({
    instanceId: ProviderInstanceId.make(instance),
    model: slug,
  });

  it("accepts up to 6 models across 3 families with up to 2 per family", () => {
    const chain = [
      model("claudeAgent", "claude-opus-5-5"),
      model("claudeAgent", "claude-sonnet-5-5"),
      model("codex", "gpt-6-astra"),
      model("codex", "gpt-5.6-sol"),
      model("antigravity", "gemini-4-neon"),
      model("antigravity", "gemini-4-flash"),
    ];
    expect(decodeFallbacks(chain)).toEqual(chain);
    expect(scheduledTaskFallbackModelIssue(chain, model("claudeAgent", "claude-fable"))).toBeNull();
  });

  it("enforces family, per-family, total, and uniqueness constraints", () => {
    const primary = model("claudeAgent", "claude-fable");
    expect(scheduledTaskFallbackModelIssue([primary], primary)).toBe("duplicate_primary");
    expect(
      scheduledTaskFallbackModelIssue([
        model("codex", "gpt-6-astra"),
        model("codex", "gpt-6-astra"),
      ]),
    ).toBe("duplicate_fallback");
    expect(
      scheduledTaskFallbackModelIssue([
        model("codex", "gpt-6-astra"),
        model("codex", "gpt-5.6-sol"),
        model("codex", "gpt-5.6-terra"),
      ]),
    ).toBe("too_many_in_family");
    expect(
      scheduledTaskFallbackModelIssue([
        model("claudeAgent", "claude-opus-5-5"),
        model("codex", "gpt-6-astra"),
        model("antigravity", "gemini-4-neon"),
        model("cursor", "auto"),
      ]),
    ).toBe("too_many_families");
    expect(() =>
      decodeFallbacks([model("codex", "a"), model("codex", "b"), model("codex", "c")]),
    ).toThrow();
    expect(() =>
      decodeFallbacks([model("a", "1"), model("b", "1"), model("c", "1"), model("d", "1")]),
    ).toThrow();
  });
});
