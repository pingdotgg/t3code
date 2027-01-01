import { expect, it } from "@effect/vitest";
import { caseResult, type SampleRow } from "./grade.ts";

it("fails a case when half or more of its graded samples fail", () => {
  const row = (pass: boolean | null, value: number): SampleRow => ({
    id: "c",
    device: "phone",
    sample: 1,
    pass,
    failures: [],
    metrics: { backwardPx: value },
  });
  expect(
    caseResult("c", "phone", "backwardPx", [row(true, 1), row(true, 3), row(false, 90)]),
  ).toMatchObject({
    pass: true,
    key: 3,
  });
  expect(caseResult("c", "phone", "backwardPx", [row(true, 1), row(false, 90)]).pass).toBe(false);
  expect(caseResult("c", "phone", "backwardPx", [row(null, 0)]).pass).toBe(null);

  // Errors that outnumber graded samples leave the case incomplete, not passing.
  const errored: SampleRow = { ...row(null, 0), error: "Inspector timed out" };
  expect(caseResult("c", "phone", "backwardPx", [row(true, 1), errored, errored])).toMatchObject({
    pass: null,
    errors: 2,
  });
});
