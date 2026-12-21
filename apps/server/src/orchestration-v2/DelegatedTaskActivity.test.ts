import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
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
    {
      name: "a silent turn after a finished command is quiet after two minutes by default",
      input: {
        lastProgressAtMs: NOW - 2 * MIN,
        thresholdMs: Duration.toMillis(DEFAULT_SERVER_SETTINGS.delegatedTaskStallThreshold),
      },
      state: "quiet",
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
