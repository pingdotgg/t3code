import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  buildReviewDiffTokensResetKey,
  getCachedNativeReviewDiffData,
} from "../review/nativeReviewDiffAdapter.ts";
import { buildReviewParsedDiff } from "../review/reviewModel.ts";
import { advanceSourceContentsRevision, sourceContentResetKey } from "./sourceView.logic.ts";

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

describe("SourceView token reset revision", () => {
  it("invalidates tokens on same-length source edits without changing contentResetKey", () => {
    const initial = { contents: "const a = 1;", revision: 0 };
    const edited = advanceSourceContentsRevision(initial, "const b = 2;");

    expect(edited.contents.length).toBe(initial.contents.length);
    expect(edited.revision).toBe(1);

    const beforeContentResetKey = sourceContentResetKey("src/example.ts", initial.contents);
    const afterContentResetKey = sourceContentResetKey("src/example.ts", edited.contents);
    expect(afterContentResetKey).toBe(beforeContentResetKey);

    const beforeTokensResetKey = buildReviewDiffTokensResetKey({
      contentResetKey: beforeContentResetKey,
      tokensKey: String(initial.revision),
      scheme: "dark",
      fileCount: 1,
      rowCount: 1,
    });
    const afterTokensResetKey = buildReviewDiffTokensResetKey({
      contentResetKey: afterContentResetKey,
      tokensKey: String(edited.revision),
      scheme: "dark",
      fileCount: 1,
      rowCount: 1,
    });

    expect(afterTokensResetKey).not.toBe(beforeTokensResetKey);
  });

  it("keeps the same revision and token key across identical refreshes", () => {
    const initial = { contents: "const a = 1;", revision: 0 };
    const unchanged = advanceSourceContentsRevision(initial, "const a = 1;");

    expect(unchanged).toBe(initial);
    expect(
      buildReviewDiffTokensResetKey({
        contentResetKey: sourceContentResetKey("src/example.ts", unchanged.contents),
        tokensKey: String(unchanged.revision),
        scheme: "light",
        fileCount: 1,
        rowCount: 1,
      }),
    ).toBe("source:src/example.ts:12:light:1:1:0");
  });

  it("omits extra token keys for parsed diffs whose row ids already change with patch text", () => {
    const before = buildDiffData("const value = 1;");
    const after = buildDiffData("const value = 2;");

    expect(before.files.length).toBe(after.files.length);
    expect(before.rows.length).toBe(after.rows.length);
    expect(before.rows.map((row) => row.id)).not.toEqual(after.rows.map((row) => row.id));
    expect(
      buildReviewDiffTokensResetKey({
        contentResetKey: "/repo:working-tree",
        scheme: "dark",
        fileCount: before.files.length,
        rowCount: before.rows.length,
      }),
    ).toBe(`/repo:working-tree:dark:${before.files.length}:${before.rows.length}`);
  });
});
