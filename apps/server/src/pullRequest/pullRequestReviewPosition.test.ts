import { describe, expect, it } from "vite-plus/test";

import { reviewPositionsInPatch } from "./pullRequestReviewPosition.ts";

const patch = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,3 +10,3 @@ function a() {",
  " kept",
  "-removed",
  "+added",
  " also kept",
  "diff --git a/gone.ts b/gone.ts",
  "--- a/gone.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-gone",
  "diff --git a/other.ts b/other.ts",
  "--- a/other.ts",
  "+++ b/other.ts",
  "@@ -1 +1,2 @@",
  " first",
  // An added line reading `++ b/src/a.ts`, not a header for src/a.ts.
  "+++ b/src/a.ts",
  "@@ -20 +21 @@",
  " later",
].join("\n");

describe("reviewPositionsInPatch", () => {
  it.each([
    ["an added line", "src/a.ts", 11, "new", { kind: "added", newLine: 11 }],
    ["a removed line", "src/a.ts", 11, "old", { kind: "deleted", oldLine: 11 }],
    [
      "a kept line by its head number",
      "src/a.ts",
      12,
      "new",
      { kind: "context", oldLine: 12, newLine: 12, side: "right" },
    ],
    [
      "a kept line by its base number",
      "src/a.ts",
      10,
      "old",
      { kind: "context", oldLine: 10, newLine: 10, side: "left" },
    ],
    ["a deleted file's line", "gone.ts", 1, "old", { kind: "deleted", oldLine: 1 }],
    ["a line outside every hunk", "src/a.ts", 30, "new", null],
    ["no line from a later file's header-like source", "src/a.ts", 21, "new", null],
    ["a line of a file the patch lacks", "src/b.ts", 11, "new", null],
  ] as const)("places %s", (_name, path, line, side, expected) => {
    for (const page of [patch, patch.replaceAll("\n", "\r\n")]) {
      const locate = reviewPositionsInPatch(page, [{ path, line, side }]);
      expect(locate(path, line, side)).toStrictEqual(expected);
    }
  });

  it("keeps both sides of requested ranges separate on the same page", () => {
    const locate = reviewPositionsInPatch(patch, [
      { path: "src/a.ts", startLine: 10, line: 11 },
      { path: "src/a.ts", startLine: 10, line: 11, side: "old" },
      { path: "other.ts", line: 2 },
    ]);
    expect(locate("src/a.ts", 10, "new")).toMatchObject({ side: "right" });
    expect(locate("src/a.ts", 10, "old")).toMatchObject({ side: "left" });
    expect(locate("src/a.ts", 11, "old")?.kind).toBe("deleted");
    expect(locate("src/a.ts", 11, "new")?.kind).toBe("added");
    expect(locate("other.ts", 2, "new")?.kind).toBe("added");
  });

  it("does not split a file at a line separator inside a source line", () => {
    const page = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1,2 @@",
      "+const s = '\u2028diff --git a/x b/x';",
      " kept",
    ].join("\n");
    const locate = reviewPositionsInPatch(page, [{ path: "src/a.ts", line: 2 }]);
    expect(locate("src/a.ts", 2, "new")?.kind).toBe("context");
  });
});
