import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { describe, expect, it } from "vite-plus/test";

import {
  excerptExpansionOldContents,
  excerptRows,
  fileDiffExcerpt,
  fileDiffRows,
  guideDiffFiles,
  rowsToPatch,
} from "./reviewGuideTour.js";

const PATCH = `diff --git a/src/tray.ts b/src/tray.ts
--- a/src/tray.ts
+++ b/src/tray.ts
@@ -10,5 +10,6 @@ function tray()
 const a = 1;
-const size = pick();
+const size = "xs";
+const variant = "tray";
 const b = 2;
 const c = 3;
 const d = 4;
@@ -40,3 +41,2 @@ function footer()
 keep();
-dropped();
 tail();
`;

function parse(patch: string) {
  const file = parsePatchFiles(patch, { cacheKeyPrefix: `test:${patch.length}` })[0]?.files[0];
  if (file === undefined) throw new Error("patch did not parse");
  return file;
}

const rows = fileDiffRows(parse(PATCH));

const LINE_ENDING_CASES = [
  {
    name: "adding the final newline",
    body: "@@ -1 +1 @@\n-same\n\\ No newline at end of file\n+same\n",
    oldContents: "same",
    newContents: "same\n",
  },
  {
    name: "removing the final newline",
    body: "@@ -1 +1 @@\n-same\n+same\n\\ No newline at end of file\n",
    oldContents: "same\n",
    newContents: "same",
  },
  {
    name: "neither side having a final newline",
    body: "@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
    oldContents: "old",
    newContents: "new",
  },
  {
    name: "CRLF lines",
    body: "@@ -1 +1 @@\n-old\r\n+new\r\n",
    oldContents: "old\r\n",
    newContents: "new\r\n",
  },
  {
    name: "changing CRLF to LF",
    body: "@@ -1 +1 @@\n-same\r\n+same\n",
    oldContents: "same\r\n",
    newContents: "same\n",
  },
  {
    name: "context without a final newline",
    body: "@@ -1,2 +1,2 @@\n-old\n+new\n tail\n\\ No newline at end of file\n",
    oldContents: "old\ntail",
    newContents: "new\ntail",
  },
  {
    name: "CRLF context",
    body: "@@ -1,2 +1,2 @@\n-old\r\n+new\r\n tail\r\n",
    oldContents: "old\r\ntail\r\n",
    newContents: "new\r\ntail\r\n",
  },
].map(({ body, ...testCase }) => ({
  ...testCase,
  patch: `diff --git a/src/tray.ts b/src/tray.ts\n--- a/src/tray.ts\n+++ b/src/tray.ts\n${body}`,
  start: 1,
  end: 2,
}));

describe("fileDiffRows", () => {
  it("numbers both sides through context, deletions and additions", () => {
    expect(rows.map((row) => [row.kind, row.oldLine, row.newLine])).toEqual([
      ["context", 10, 10],
      ["deletion", 11, null],
      ["addition", null, 11],
      ["addition", null, 12],
      ["context", 12, 13],
      ["context", 13, 14],
      ["context", 14, 15],
      ["context", 40, 41],
      ["deletion", 41, null],
      ["context", 42, 42],
    ]);
  });
});

describe("excerptRows", () => {
  it("brings the replaced lines along with an excerpt that starts on an addition", () => {
    const shown = excerptRows(rows, { side: "new", start: 11, end: 12 });
    expect(shown.map((row) => row.kind)).toEqual(["deletion", "addition", "addition"]);
  });
});

describe("fileDiffExcerpt", () => {
  const mixed = `diff --git a/routes.ts b/routes.ts
--- a/routes.ts
+++ b/routes.ts
@@ -2 +2 @@
-old
+new
@@ -5,0 +6,2 @@
+inserted
+also inserted
@@ -9,2 +10,0 @@
-removed
-also removed
@@ -15,2 +15,2 @@
-before
-before again
+after
+after again
`;

  it.each([
    { name: "context and gaps", patch: PATCH },
    { name: "one-sided hunks between replacements", patch: mixed },
    ...LINE_ENDING_CASES,
  ])("matches a slice of the full diff for $name", ({ patch }) => {
    const file = parse(patch);
    const all = fileDiffRows(file);
    for (const side of ["old", "new"] as const) {
      for (const [start, end] of [
        [1, 1],
        [1, 2],
        [2, 15],
        [6, 9],
        [11, 12],
        [15, 15],
        [16, 16],
        [20, 30],
        [41, 42],
      ] as const) {
        const range = { side, start, end };
        expect(fileDiffExcerpt(file, range)).toEqual({
          rows: excerptRows(all, range),
          total: all.length,
        });
      }
    }
  });
});

describe("rowsToPatch", () => {
  it.each([{ name: "LF slice", patch: PATCH, start: 10, end: 13 }, ...LINE_ENDING_CASES])(
    "cuts a slice that parses back to the same lines and numbers: $name",
    ({ patch, start, end }) => {
      const original = parse(patch);
      const shown = excerptRows(fileDiffRows(original), { side: "new", start, end });
      const slice = parse(rowsToPatch("src/tray.ts", "src/tray.ts", shown));
      expect(fileDiffRows(slice)).toEqual(shown);
      expect(slice.hunks.map((hunk) => [hunk.noEOFCRDeletions, hunk.noEOFCRAdditions])).toEqual(
        original.hunks
          .filter((_, index) => shown.some((row) => row.hunk === index))
          .map((hunk) => [hunk.noEOFCRDeletions, hunk.noEOFCRAdditions]),
      );
    },
  );

  it("starts a hunk per source hunk so separate hunks stay separate", () => {
    const shown = excerptRows(rows, { side: "old", start: 14, end: 42 });
    const patch = rowsToPatch("src/tray.ts", "src/tray.ts", shown);
    expect(patch.match(/^@@ /gm)).toHaveLength(2);
    expect(patch).toContain("@@ -14,1 +15,1 @@");
    expect(patch).toContain("@@ -40,3 +41,2 @@");
  });
});

describe("excerptExpansionOldContents", () => {
  const newFile = Array.from({ length: 50 }, (_, index) => `line ${index + 1}\n`);
  newFile.splice(
    9,
    6,
    "const a = 1;\n",
    'const size = "xs";\n',
    'const variant = "tray";\n',
    "const b = 2;\n",
    "const c = 3;\n",
    "const d = 4;\n",
  );
  newFile.splice(40, 2, "keep();\n", "tail();\n");
  const newContents = newFile.join("");

  it.each([
    {
      name: "LF slice",
      patch: PATCH,
      start: 11,
      end: 12,
      newContents,
      oldContents: [...newFile.slice(0, 10), "const size = pick();\n", ...newFile.slice(12)].join(
        "",
      ),
    },
  ])(
    "puts back only the excerpt's lines and keeps both sides numbered as in the file: $name",
    ({ patch, start, end, newContents, oldContents }) => {
      const shown = excerptRows(fileDiffRows(parse(patch)), { side: "new", start, end });
      expect(excerptExpansionOldContents(newContents, shown)).toBe(oldContents);
    },
  );
});

describe("guideDiffFiles", () => {
  it("finds files by both names and keeps earlier pages' files as more load", () => {
    const page = (patch: string) => ({ result: { patch, truncated: false, nextCursor: null } });
    const first = page(PATCH);
    const renamed = page(`diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
--- a/old.ts
+++ b/new.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`);
    const before = guideDiffFiles([first]);
    const after = guideDiffFiles([first, page("not a diff"), renamed]);
    expect([...after.keys()]).toEqual(["src/tray.ts", "new.ts", "old.ts"]);
    expect(after.get("old.ts")).toBe(after.get("new.ts"));
    expect(after.get("src/tray.ts")).toBe(before.get("src/tray.ts"));
  });
});
