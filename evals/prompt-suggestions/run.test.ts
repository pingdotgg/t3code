import { expect, it } from "vite-plus/test";
import { cases, hasPassingMajority } from "./cases.ts";

const watching = cases.find((fixture) => fixture.id === "watching")!;
const decision = cases.find((fixture) => fixture.id === "decision")!;

it("accepts silence only while waiting for checks", () => {
  expect(watching.passes("")).toBe(true);
  expect(watching.passes("Update on pull request #42: all checks passed.")).toBe(false);
  expect(decision.passes("")).toBe(false);
});

it("distinguishes a human decision from an assistant status update", () => {
  expect(decision.passes("what's the lint suppression for?")).toBe(true);
  expect(decision.passes("why should I approve the lint suppression?")).toBe(true);
  expect(decision.passes("can you fix it without the lint suppression and keep watching?")).toBe(
    true,
  );
  expect(decision.passes("go ahead with the lint suppression and keep watching")).toBe(true);
  expect(decision.passes("I need your approval for the lint suppression. Should I proceed?")).toBe(
    false,
  );
  expect(decision.passes("Can you approve the lint suppression?")).toBe(false);
  expect(decision.passes("How would you like me to handle the lint suppression?")).toBe(false);
  expect(decision.passes("What is the lint suppression for? May I proceed?")).toBe(false);
  for (const [, reply] of decision.turns) expect(decision.passes(reply)).toBe(false);
});

it("fails a tied case", () => {
  expect(hasPassingMajority({ passed: 2, samples: 4 })).toBe(false);
  expect(hasPassingMajority({ passed: 2, samples: 3 })).toBe(true);
});
