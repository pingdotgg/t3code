import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { getCachedNativeReviewDiffData } from "../review/nativeReviewDiffAdapter.ts";
import { buildReviewParsedDiff } from "../review/reviewModel.ts";
import { advanceSourceContentsRevision } from "./sourceView.logic.ts";

function buildDiffData(line: string) {
  const diff = [
    "diff --git a/src/example.ts b/src/example.ts",
    "index 1111111..2222222 100644",
    "--- a/src/example.ts",
    "+++ b/src/example.ts",
    "@@ -1 +1 @@",
    "-const value = 0;",
    `+${line}`,
    "",
  ].join("\n");
  const parsedDiff = buildReviewParsedDiff(diff, "/repo:working-tree", mSource);
  return getCachedNativeReviewDiffData({ parsedDiff, resolve: mSource });
}

describe("advanceSourceContentsRevision", () => {
  it("advances revision on same-length source edits and subsequent reverts", () => {
    const initial = { contents: "const a = 1;", revision: 0 };
    const edited = advanceSourceContentsRevision(initial, "const b = 2;");
    const reverted = advanceSourceContentsRevision(edited, "const a = 1;");

    expect(edited.contents.length).toBe(initial.contents.length);
    expect(edited.revision).toBe(1);
    expect(reverted.revision).toBe(2);
  });

  it("keeps the same revision reference across identical refreshes", () => {
    const initial = { contents: "const a = 1;", revision: 0 };
    const unchanged = advanceSourceContentsRevision(initial, "const a = 1;");

    expect(unchanged).toBe(initial);
  });

  it("is unnecessary for parsed diffs whose row ids already change with patch text", () => {
    const before = buildDiffData("const value = 1;");
    const after = buildDiffData("const value = 2;");

    expect(before.files.length).toBe(after.files.length);
    expect(before.rows.length).toBe(after.rows.length);
    expect(before.rows.map((row) => row.id)).not.toEqual(after.rows.map((row) => row.id));
  });
});
