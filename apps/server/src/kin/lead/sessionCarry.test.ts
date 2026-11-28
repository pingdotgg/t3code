import * as Effect from "effect/Effect";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";

import { CARRY_LIFETIME_MS, type CarryFacts, decideCarry } from "./sessionCarry.ts";

const clean: CarryFacts = {
  enabled: true,
  provider: "claudeAgent",
  ownerThread: true,
  sameChat: true,
  previousCompleted: true,
  marked: false,
  foreignRun: false,
  gapMs: CARRY_LIFETIME_MS,
  companyGapMs: CARRY_LIFETIME_MS,
  sameBoot: true,
  sameModel: true,
  sameInstructions: true,
  sameToolList: true,
  sameLead: true,
  sameMembers: true,
  sameLists: true,
  sameBudgets: true,
  sameRecipes: true,
  sameZone: true,
  paused: false,
  sameStanding: true,
  indexLinesChanged: 40,
  missed: false,
};

describe("decides carry only when every condition holds", () => {
  it.each([
    ["off", { enabled: false, provider: "codex" }],
    ["provider", { provider: "codex", ownerThread: false }],
    ["thread", { ownerThread: false, sameChat: false }],
    ["chat", { sameChat: false, previousCompleted: false }],
    ["marked", { marked: true, previousCompleted: false }],
    ["ended", { previousCompleted: false, foreignRun: true }],
    ["foreign_run", { foreignRun: true, gapMs: null }],
    ["expired", { gapMs: CARRY_LIFETIME_MS + 1, sameBoot: false }],
    ["boot", { sameBoot: false, sameModel: false }],
    ["model", { sameModel: false, sameInstructions: false }],
    ["instructions", { sameInstructions: false, sameToolList: false }],
    ["tool_list", { sameToolList: false, sameLead: false }],
    ["lead", { sameLead: false, sameMembers: false }],
    ["members", { sameMembers: false, sameLists: false }],
    ["lists", { sameLists: false, paused: true }],
    ["paused", { paused: true, sameStanding: false }],
    ["standing", { sameStanding: false, indexLinesChanged: 41 }],
    ["index", { indexLinesChanged: 41, missed: true }],
    ["missed", { missed: true }],
  ] satisfies ReadonlyArray<readonly [string, Partial<CarryFacts>]>)(
    "%s wins over later failures",
    (reason, patch) => {
      expect(decideCarry({ ...clean, ...patch })).toEqual({ carry: false, reason });
    },
  );

  it("a session started under the system layout starts fresh for instructions under the block layout", () => {
    const systemStamp = { instructions: "a".repeat(64) };
    const blockStamp = { instructions: "b".repeat(64) };
    const nextWake = (previous: { instructions: string }) =>
      decideCarry({
        ...clean,
        sameInstructions: previous.instructions === blockStamp.instructions,
      });

    expect(nextWake(systemStamp)).toEqual({ carry: false, reason: "instructions" });
    expect(nextWake(blockStamp)).toEqual({ carry: true });
  });

  const limit = CARRY_LIFETIME_MS;
  it.each([
    ["wall time over", limit + 1, limit - 1, { carry: false, reason: "expired" }],
    ["company time over", limit - 1, limit + 1, { carry: false, reason: "expired" }],
    ["both under", limit - 1, limit - 1, { carry: true }],
  ] as const)(
    "a session idle past the limit by either clock starts fresh for expired (%s)",
    (_, gapMs, companyGapMs, expected) => {
      const facts = { ...clean, gapMs, companyGapMs };
      expect(decideCarry(facts)).toEqual(expected);
      expect(decideCarry({ ...facts, compactedSince: true })).toEqual(
        expected.carry ? { carry: true, refill: true } : expected,
      );
    },
  );

  it("carries at both inclusive limits", () => {
    expect(decideCarry(clean)).toEqual({ carry: true });
  });
});

effectIt.effect("starts fresh when budgets, recipes or the owner time zone changes", () =>
  Effect.sync(() => {
    const unchanged = { ...clean, sameBudgets: true, sameRecipes: true, sameZone: true };
    for (const [key, reason] of [
      ["sameBudgets", "budgets"],
      ["sameRecipes", "recipes"],
      ["sameZone", "zone"],
    ] as const) {
      expect(decideCarry({ ...unchanged, [key]: false })).toEqual({ carry: false, reason });
    }
  }),
);

effectIt.effect("size wins over boot and accepts the inclusive limit", () =>
  Effect.sync(() => {
    const atLimit = { ...clean, contextTokens: 100_000, compactAtTokens: 100_000 };
    expect(decideCarry(atLimit)).toEqual({ carry: true });
    expect(decideCarry({ ...atLimit, contextTokens: 100_001, sameBoot: false })).toEqual({
      carry: false,
      reason: "size",
    });
  }),
);

effectIt.effect("refills the session after compaction", () =>
  Effect.sync(() => {
    const compacted = { ...clean, compactedSince: true };
    expect(decideCarry(compacted)).toEqual({ carry: true, refill: true });
    expect(decideCarry({ ...compacted, missed: true })).toEqual({
      carry: false,
      reason: "missed",
    });
  }),
);
