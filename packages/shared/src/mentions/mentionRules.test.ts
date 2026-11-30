import { describe, expect, it } from "@effect/vitest";
import fixtures from "./mention-rules.fixtures.json" with { type: "json" };
import {
  canSendWithPendingMentions,
  matchMentionCandidates,
  resolveUniqueAutoSelect,
} from "./mentionRules.ts";

describe("mentionRules (cross-client fixtures)", () => {
  it.each(fixtures.matchCases)("$label", (testCase) => {
    const ids = matchMentionCandidates(testCase.query, fixtures.candidates).map(
      (m) => m.candidate.id,
    );
    expect(ids).toEqual(testCase.expectedIds);
  });

  it.each(fixtures.autoSelectCases)("auto-select: $label", (testCase) => {
    const winner = resolveUniqueAutoSelect(testCase.query, fixtures.candidates);
    expect(winner?.id ?? null).toBe(testCase.expectedId);
  });

  it("blocks send while any pending mention is unresolved", () => {
    expect(canSendWithPendingMentions([{ rawText: "@ghost", resolvedId: null }])).toBe(false);
    expect(canSendWithPendingMentions([{ rawText: "@explorer", resolvedId: "p-explorer" }])).toBe(
      true,
    );
  });
});
