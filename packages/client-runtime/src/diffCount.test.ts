import { expect, it } from "vite-plus/test";

import { changedFileTotals } from "./diffCount.ts";

it("counts the whole pull request while fewer of its files are loaded than it reports", () => {
  const reported = { changedFiles: 300, additions: 900, deletions: 40 };
  const loaded = { fileCount: 3, additions: 5, deletions: 1 };
  const shown = { changedFiles: 3, additions: 5, deletions: 1 };
  expect(changedFileTotals(loaded, reported)).toEqual(reported);
  expect(changedFileTotals(loaded, { ...reported, changedFiles: 3 })).toEqual(shown);
  expect(changedFileTotals(loaded, { ...reported, changedFiles: 2 })).toEqual(shown);
  expect(changedFileTotals(loaded, null)).toEqual(shown);
});
