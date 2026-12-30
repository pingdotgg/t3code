import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { getCachedNativeReviewDiffData, hashNativeReviewRows } from "./nativeReviewDiffAdapter.ts";
import { buildReviewParsedDiff } from "./reviewModel.ts";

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

describe("hashNativeReviewRows", () => {
  it("changes when an in-place diff refresh edits line text without changing file or row counts", () => {
    const before = buildDiffData("const value = 1;");
    const after = buildDiffData("const value = 2;");

    expect(before.files.length).toBe(after.files.length);
    expect(before.rows.length).toBe(after.rows.length);
    expect(hashNativeReviewRows(JSON.stringify(before.rows))).not.toBe(
      hashNativeReviewRows(JSON.stringify(after.rows)),
    );
  });

  it("stays stable across identical refreshes and detects same-length source line edits", () => {
    const first = JSON.stringify([
      { kind: "line", id: "source-line:0", fileId: "source-file", content: "const a = 1;" },
    ]);
    const same = JSON.stringify([
      { kind: "line", id: "source-line:0", fileId: "source-file", content: "const a = 1;" },
    ]);
    const edited = JSON.stringify([
      { kind: "line", id: "source-line:0", fileId: "source-file", content: "const b = 2;" },
    ]);

    expect(first.length).toBe(edited.length);
    expect(hashNativeReviewRows(first)).toBe(hashNativeReviewRows(same));
    expect(hashNativeReviewRows(first)).not.toBe(hashNativeReviewRows(edited));
  });
});
