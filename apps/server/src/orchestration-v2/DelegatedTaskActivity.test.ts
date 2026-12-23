import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

import {
  deriveDelegatedTaskActivity,
  type DelegatedTaskActivityInput,
} from "./DelegatedTaskActivity.ts";

const MIN = 60_000;
const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const base: DelegatedTaskActivityInput = {
  nowMs: NOW,
  thresholdMs: 15 * MIN,
  lastProgressAtMs: NOW - 20 * MIN,
  blocked: null,
  work: [],
  nestedProgressAtMs: [],
};
const command = { reason: "command", label: "pnpm test", sinceMs: NOW - 30 * MIN } as const;

describe("deriveDelegatedTaskActivity", () => {
  it("keeps the default at fifteen minutes and never treats a timer as process evidence", () => {
    const thresholdMs = Duration.toMillis(DEFAULT_SERVER_SETTINGS.delegatedTaskStallThreshold);
    assert.equal(thresholdMs, 15 * MIN);
    const boundary = { ...base, thresholdMs, lastProgressAtMs: NOW - thresholdMs };
    assert.equal(deriveDelegatedTaskActivity({ ...boundary, nowMs: NOW - 1 }).state, "active");
    assert.equal(deriveDelegatedTaskActivity(boundary).state, "quiet");
    for (const threshold of [MIN, thresholdMs, 60 * MIN, null]) {
      const input = {
        ...base,
        progressSource: "command_output" as const,
        thresholdMs: threshold,
        work: [command],
      };
      const record = deriveDelegatedTaskActivity(input);
      assert.equal(record.evidence.kind, "command_record");
      const live = deriveDelegatedTaskActivity({
        ...input,
        process: { command, sampledAtMs: NOW },
      });
      assert.deepEqual(live.evidence, {
        kind: "command_process",
        firstSeenAt: DateTime.formatIso(DateTime.makeUnsafe(command.sinceMs)),
        sampledAt: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
      });
      assert.equal(live.lastProgressAtMs, base.lastProgressAtMs);
      assert.equal(live.progressSource, "command_output");
    }
  });

  it("identifies progress only when the signal advances between observations, even with alerts off", () => {
    const input = { ...base, thresholdMs: null, previousProgressAtMs: base.lastProgressAtMs };
    assert.equal(deriveDelegatedTaskActivity(input).evidence.kind, "unknown");
    const moved = deriveDelegatedTaskActivity({ ...input, lastProgressAtMs: NOW });
    assert.equal(moved.evidence.kind, "progress");
  });

  it("requires a failed provider response before reporting an unanswered Stop", () => {
    const silent = deriveDelegatedTaskActivity(base);
    assert.equal(silent.evidence.kind, "unknown");
    const stop = { unresponsiveAt: DateTime.makeUnsafe(NOW), answered: false };
    const failed = deriveDelegatedTaskActivity({ ...base, stop });
    assert.equal(failed.evidence.kind, "stop_unresponsive");
    const answered = deriveDelegatedTaskActivity({ ...base, stop: { ...stop, answered: true } });
    assert.equal(answered.evidence.kind, "unknown");
    const pending = deriveDelegatedTaskActivity({
      ...base,
      blocked: { reason: "approval", sinceMs: NOW },
    });
    assert.equal(pending.evidence.kind, "dependency");
  });

  const cases: ReadonlyArray<{
    readonly name: string;
    readonly input: Partial<DelegatedTaskActivityInput>;
    readonly state: "active" | "waiting" | "quiet";
    readonly reason?: string;
  }> = [
    {
      name: "a command with growing output is not quiet",
      input: { work: [command], lastProgressAtMs: NOW - MIN },
      state: "waiting",
      reason: "command",
    },
    {
      name: "no output or events past the threshold is quiet",
      input: { work: [command] },
      state: "quiet",
      reason: "command",
    },
    { name: "idle past the threshold with no work is quiet", input: {}, state: "quiet" },
    {
      name: "a recent event keeps a workless child active",
      input: { lastProgressAtMs: NOW - MIN },
      state: "active",
    },
    {
      name: "an active grandchild's progress keeps the child from going quiet",
      input: {
        work: [{ reason: "child_task", label: "review", sinceMs: NOW - 40 * MIN }],
        nestedProgressAtMs: [NOW - 2 * MIN],
      },
      state: "waiting",
      reason: "child_task",
    },
    {
      name: "a silent grandchild lets the child go quiet",
      input: {
        work: [{ reason: "child_task", label: "review", sinceMs: NOW - 40 * MIN }],
        nestedProgressAtMs: [NOW - 25 * MIN],
      },
      state: "quiet",
      reason: "child_task",
    },
    {
      name: "a question is never quiet",
      input: { blocked: { reason: "question", sinceMs: NOW - 5 * 60 * MIN } },
      state: "waiting",
      reason: "question",
    },
    {
      name: "an approval is never quiet",
      input: { blocked: { reason: "approval", sinceMs: NOW - 5 * 60 * MIN }, work: [command] },
      state: "waiting",
      reason: "approval",
    },
    { name: "an off threshold is never quiet", input: { thresholdMs: null }, state: "active" },
  ];
  it.each(cases)("$name", ({ input, state, reason }) => {
    const result = deriveDelegatedTaskActivity({ ...base, ...input });
    assert.equal(result.state, state);
    assert.equal(result.reason, reason);
  });

  it("quiet since the last progress, including nested progress", () => {
    const result = deriveDelegatedTaskActivity({ ...base, nestedProgressAtMs: [NOW - 16 * MIN] });
    assert.equal(result.state, "quiet");
    assert.equal(result.sinceMs, NOW - 16 * MIN);
  });
});
