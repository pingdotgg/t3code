import type { LanGroupJobQuestion } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { answersOf, canSettle } from "./jobRequests.logic";
import { jobRequest, LISI, XIAOWANG } from "./jobRequests.testkit";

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
