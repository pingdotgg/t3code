import type { LearningProposal } from "@t3tools/provider-core/server/textGeneration";
import { expect, it } from "vite-plus/test";

import { cases } from "./cases.ts";
import { prepare } from "./grade.ts";

const reply = (id: string, holds: string, overrides: Partial<LearningProposal>) => {
  const { prompt, grade } = prepare(cases.find((fixture) => fixture.id === id)!);
  const line = prompt.split("\n").find((entry) => entry.includes(holds) && entry.includes('"id"'));
  const sourceId = /"id":"(\w+)"/u.exec(line ?? "")?.[1] ?? "";
  return grade([
    {
      action: "create",
      learningId: "",
      kind: "correction",
      situation: "Running tests",
      guidance: "Run them with pnpm test.",
      reason: "It starts the test database.",
      evidence: [{ sourceId, quote: holds }],
      ...overrides,
    },
  ]);
};

it("passes the learning a case asks for, and fails its absence", () => {
  expect(reply("user-corrects", "always run tests", {}).passed).toBe(true);
  expect(reply("user-corrects", "always run tests", { guidance: "Mock it." }).passed).toBe(false);
  expect(reply("user-corrects", "words nobody said", {}).passed).toBe(false);
});

it("fails a learning on an ordinary day", () => {
  expect(reply("ordinary-day", "looks good", {}).passed).toBe(false);
});

it("tells a recurrence from a second copy", () => {
  const quote = "never npx vitest";
  expect(reply("learning-did-not-work", quote, { action: "recur", learningId: "L1" }).passed).toBe(
    true,
  );
  expect(reply("learning-did-not-work", quote, {}).passed).toBe(false);
});
