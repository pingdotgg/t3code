import { describe, expect, it } from "@effect/vitest";
import {
  type CrossReviewDecision,
  type CrossReviewFinding,
  type CrossReviewLoopConfig,
  type CrossReviewMaxRounds,
  type CrossReviewReport,
  type CrossReviewReview,
  ProviderInstanceId,
} from "@t3tools/contracts";

import { afterApply, afterReviews, assignFindingIds } from "./crossReviewLogic.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" };

const finding = (id: string): CrossReviewFinding => ({
  id,
  severity: "minor",
  title: id,
  detail: "",
});

const review = (status: CrossReviewReview["status"], findings: number): CrossReviewReview => ({
  reviewerKey: "codex",
  label: "Codex",
  findingPrefix: "C",
  modelSelection,
  threadId: null,
  runId: null,
  status,
  findings: Array.from({ length: findings }, (_, index) => finding(`C${index + 1}`)),
});

const decision = (verdict: CrossReviewDecision["decision"]): CrossReviewDecision => ({
  findingId: "C1",
  decision: verdict,
  reason: "",
});

describe("afterReviews", () => {
  it.each([
    ["every reviewer failed", [review("failed", 0), review("stopped", 0)], "reviewers_failed"],
    ["nobody found anything", [review("completed", 0), review("failed", 0)], "approved"],
    ["someone found something", [review("completed", 0), review("completed", 2)], null],
  ] as const)("%s", (_, reviews, end) => {
    expect(afterReviews({ reviews }).end).toBe(end);
  });
});

describe("afterApply", () => {
  const loop = (maxRounds: CrossReviewMaxRounds): { config: CrossReviewLoopConfig } => ({
    config: {
      reviewers: [modelSelection],
      maxRounds,
      askEachStep: false,
      files: "off",
      folder: "docs/reviews",
      scope: "changes",
    },
  });

  it.each([
    ["nothing accepted", 2, 1, [decision("rejected")], false, "nothing_accepted"],
    [
      "accepted but the agent changed nothing",
      2,
      1,
      [decision("accepted")],
      true,
      "nothing_accepted",
    ],
    ["accepted below the limit", 2, 1, [decision("accepted")], false, null],
    ["accepted at the limit", 2, 2, [decision("accepted")], false, "max_rounds"],
    ["until clean keeps going", "untilClean", 9, [decision("accepted")], false, null],
    [
      "until clean stops at its ceiling",
      "untilClean",
      10,
      [decision("accepted")],
      false,
      "max_rounds",
    ],
  ] as const)("%s", (_, maxRounds, number, decisions, unchanged, end) => {
    expect(afterApply(loop(maxRounds), { number }, { decisions, unchanged })).toBe(end);
  });
});

describe("assignFindingIds", () => {
  it("keeps the most severe findings when a review runs past the cap", () => {
    const report: CrossReviewReport = {
      verdict: "changes_requested",
      summary: "",
      findings: [
        ...Array.from({ length: 45 }, (_, index) => ({
          severity: "nit" as const,
          title: `nit ${index}`,
          detail: "",
        })),
        { severity: "blocker", title: "data loss", detail: "" },
      ],
    };
    const ids = assignFindingIds(
      { rounds: [] },
      { reviewerKey: "codex", findingPrefix: "C" },
      report,
    );
    expect(ids).toHaveLength(40);
    expect(ids[0]).toMatchObject({ id: "C1", severity: "blocker", title: "data loss" });
  });
});
