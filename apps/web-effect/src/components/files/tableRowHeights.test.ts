import { assert, it } from "@effect/vitest";

import { collectRowHeightCandidates, estimateUpperLines } from "./tableRowHeights.ts";

// The estimate is an upper bound: the 8-digit population may wrap at 12 px, so the probe measures
// it too; Delhi's short cells are skipped without measuring.
it("finds the cells that may wrap at their column width, off-screen ones included", () => {
  const row = ["Tokyo", "Japan", "37400068", "Largest metro area, by most measures"];
  const { candidates } = collectRowHeightCandidates(row, 4, [128, 128, 128, 128], 12);
  assert.deepStrictEqual(
    candidates.map((candidate) => candidate.column),
    [2, 3],
  );
  assert.isAbove(candidates[1]!.upperLines, 1);
  assert.deepStrictEqual(
    collectRowHeightCandidates(["Delhi", "India", "", ""], 4, [128, 128, 128, 128], 12).candidates,
    [],
  );
  assert.strictEqual(estimateUpperLines("Tokyo", 103, 12), 1);
  assert.strictEqual(estimateUpperLines("a\nb", 103, 12), 2);
});
