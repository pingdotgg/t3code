import type { LanGroupJobQuestion, LanGroupTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { answersOf, canRetry, canSettle } from "./jobRequests.logic";
import {
  groupSnapshot,
  groupTask,
  jobRequest,
  LISI,
  XIAOWANG,
  ZHANGSAN,
} from "./jobRequests.testkit";

const question = (fields: Partial<LanGroupJobQuestion>): LanGroupJobQuestion => ({
  id: "q",
  question: "Which?",
  options: ["a", "b"],
  multiSelect: false,
  allowCustom: false,
  ...fields,
});

describe("answersOf", () => {
  it("needs an answer to every question, one unless several may be picked", () => {
    const questions = [question({ id: "one" }), question({ id: "many", multiSelect: true })];
    expect(answersOf(questions, { one: { picked: ["a"], typed: "" } })).toBeNull();
    expect(
      answersOf(questions, {
        one: { picked: ["a"], typed: "" },
        many: { picked: ["a", "b"], typed: "" },
      }),
    ).toEqual({ one: ["a"], many: ["a", "b"] });
  });

  it("takes typed text only where the question allows it", () => {
    expect(answersOf([question({})], { q: { picked: [], typed: "c" } })).toBeNull();
    expect(
      answersOf([question({ allowCustom: true })], { q: { picked: [], typed: " c " } }),
    ).toEqual({ q: ["c"] });
  });
});

it("lets only a listed decider settle a pending request", () => {
  expect(canSettle(jobRequest(), LISI)).toBe(true);
  expect(canSettle(jobRequest(), XIAOWANG)).toBe(false);
  expect(canSettle(jobRequest({ status: "approved" }), LISI)).toBe(false);
});

it("offers a retry of a failed current round to its AI's owner, its requester and the owner", () => {
  const failed: LanGroupTask = groupTask({
    requestedBy: XIAOWANG,
    progress: {
      round: 0,
      stage: "failed",
      prUrl: null,
      prTitle: null,
      checks: "none",
      branch: null,
      summary: null,
      screenshots: [],
      updatedAt: "2026-12-04T01:00:00.000Z",
    },
  });
  for (const me of [LISI, XIAOWANG, ZHANGSAN]) {
    expect(canRetry(failed, groupSnapshot({ me }))).toBe(true);
  }
  const outsider = "member-other" as typeof LISI;
  expect(canRetry(failed, groupSnapshot({ me: outsider }))).toBe(false);
  expect(canRetry({ ...failed, round: 1 }, groupSnapshot())).toBe(false);
});
