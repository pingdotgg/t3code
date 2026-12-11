import { describe, expect, it } from "@effect/vitest";

import { addLiveTurns, liveTurnsOf, sumThreadTotals } from "./threadSpend.ts";

type Turn = Parameters<typeof liveTurnsOf>[0][number] &
  Parameters<typeof sumThreadTotals>[0][number];

const live = {
  usedTokens: 120,
  inputTokens: 100,
  outputTokens: 20,
  updatedAt: "2026-12-10T10:00:00Z",
};
const settled = {
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: false,
  inputTokens: 1_000,
  cachedInputTokens: 600,
  outputTokens: 50,
} as const;

function turn(id: string, fields: Partial<Turn>): Turn {
  return { id, status: "completed", ...fields } as Turn;
}

function spend(turns: ReadonlyArray<Turn>) {
  const totals = addLiveTurns(
    sumThreadTotals(turns, "model-a"),
    liveTurnsOf(turns),
    new Map(),
    "model-a",
  );
  return { partial: totals.partial, turns: totals.turns, input: totals.inputTokens };
}

describe("thread spend totals", () => {
  it.each([
    ["a finished turn with usage", [turn("t", { turnTokenUsage: settled })], [false, 1, 1_000]],
    ["a running turn before any report", [turn("t", { status: "running" })], [false, 0, 0]],
    [
      "a running turn's live snapshot",
      [turn("t", { status: "running", tokenUsage: live })],
      [false, 1, 100],
    ],
    [
      "an interrupted turn that only has a snapshot",
      [turn("t", { status: "interrupted", tokenUsage: live })],
      [false, 1, 100],
    ],
    ["a finished turn that reported nothing", [turn("t", {})], [true, 0, 0]],
    [
      "a turn whose provider could not report usage",
      [turn("t", { turnTokenUsage: { ...settled, usageStatus: "unavailable" } })],
      [true, 0, 0],
    ],
    [
      "a local command, which ran no model",
      [turn("t", { turnTokenUsage: { ...settled, localCommand: true } })],
      [false, 0, 0],
    ],
  ] as const)("counts %s", (_name, turns, [partial, count, input]) => {
    expect(spend(turns)).toEqual({ partial, turns: count, input });
  });

  it.each([
    [
      "the reported cache split",
      { inputTokens: 1_000, cachedInputTokens: 700, cacheCreationTokens: 200, outputTokens: 10 },
      { cached: 1_300, created: 200 },
    ],
    [
      "the main agent's cache mix when no split was reported",
      { inputTokens: 1_000, outputTokens: 10 },
      { cached: 1_200, created: 0 },
    ],
  ] as const)("keeps subagent cache traffic out of fresh input using %s", (_name, other, cache) => {
    const totals = sumThreadTotals(
      [turn("t", { turnTokenUsage: { ...settled, otherUsage: other } })],
      "model-a",
    );
    expect({
      cached: totals.cachedInputTokens,
      created: totals.cacheCreationTokens,
      input: totals.inputTokens,
    }).toEqual({ ...cache, input: 2_000 });
  });
});
