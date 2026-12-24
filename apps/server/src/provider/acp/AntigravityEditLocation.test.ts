import { applyPatch } from "diff";
import { describe, expect, it } from "vite-plus/test";

import {
  ANTIGRAVITY_EDIT_DIFF_OMITTED,
  antigravityEditPatch,
  antigravityWholeFileHunks,
} from "./AntigravityEditLocation.ts";

const path = "/workspace/app.ts";
const file = Array.from({ length: 20 }, (_, i) =>
  i === 9
    ? "const target = 10;"
    : i === 14
      ? "const other = 15;"
      : `const line${i + 1} = ${i + 1};`,
).join("\n");
const replace = { TargetContent: "const target = 10;", ReplacementContent: "const target = 100;" };
const header = `--- ${path}\n+++ ${path}\n`;

describe("antigravityEditPatch", () => {
  it("finds the target inside the announced search range, in either argument casing", () => {
    const expected = `${header}@@ -10,1 +10,1 @@\n-const target = 10;\n+const target = 100;\n`;
    const readPreEditFile = () => file;
    for (const rawInput of [
      { ...replace, StartLine: 5, EndLine: 20 },
      {
        target_content: replace.TargetContent,
        replacement_content: replace.ReplacementContent,
        start_line: 5,
        end_line: 20,
      },
      {
        replacement_chunks: [
          {
            target_content: replace.TargetContent,
            replacement_content: replace.ReplacementContent,
            start_line: 5,
            end_line: 20,
          },
        ],
      },
      // Like the runtime, a present PascalCase value wins, and a 0 line means unspecified.
      { ...replace, target_content: "const other = 15;", StartLine: 5, EndLine: 0 },
    ]) {
      expect(antigravityEditPatch({ path, rawInput, readPreEditFile })).toBe(expected);
    }
    for (const rawInput of [replace, { ReplacementChunks: [replace] }]) {
      expect(
        antigravityEditPatch({ path, rawInput, locations: [{ path, line: 5 }], readPreEditFile }),
      ).toBe(expected);
    }
    // A hunk replaces whole lines, so a match inside a line is not a placement.
    expect(
      antigravityEditPatch({
        path,
        rawInput: { TargetContent: "10", ReplacementContent: "100" },
        readPreEditFile,
      }),
    ).toMatch(/ snippet, line unknown$/m);
    // The range start is not the target's line: without the file, or outside the range, it stays unplaced.
    const snippet = `${header}@@ -1,1 +1,1 @@ snippet, line unknown\n-const target = 10;\n+const target = 100;\n`;
    expect(
      antigravityEditPatch({ path, rawInput: { ...replace, StartLine: 5, EndLine: 20 } }),
    ).toBe(snippet);
    expect(
      antigravityEditPatch({
        path,
        rawInput: { ...replace, StartLine: 11, EndLine: 20 },
        readPreEditFile,
      }),
    ).toBe(snippet);
  });

  it("places each replacement chunk and shifts later chunks by earlier line changes", () => {
    const patch = antigravityEditPatch({
      path,
      rawInput: {
        ReplacementChunks: [
          {
            TargetContent: "const other = 15;\n",
            ReplacementContent: "const other = 150;\n",
            StartLine: 15,
            EndLine: 15,
          },
          {
            TargetContent: "const target = 10;\n",
            ReplacementContent: "const target = 100;\nconst added = 1;\n",
            StartLine: 10,
            EndLine: 10,
          },
        ],
      },
      readPreEditFile: () => file,
    });
    expect(patch).toBe(
      [
        header.trimEnd(),
        "@@ -10,1 +10,2 @@",
        "-const target = 10;",
        "+const target = 100;",
        "+const added = 1;",
        "@@ -15,1 +16,1 @@",
        "-const other = 15;",
        "+const other = 150;",
        "",
      ].join("\n"),
    );
  });

  it("omits the preview once an edit exceeds the shared diff budget", () => {
    const lines = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix} ${index} ${"x".repeat(8)}`).join("\n");
    // A 7,000-line wholesale replacement, as one chunk.
    expect(
      antigravityEditPatch({
        path,
        rawInput: {
          TargetContent: lines("old", 7_000),
          ReplacementContent: lines("new", 7_000),
          StartLine: 1,
        },
      }),
    ).toBe(ANTIGRAVITY_EDIT_DIFF_OMITTED);
    // Chunks that each fit, but not together.
    const chunk = (start: number) => ({
      TargetContent: lines(`old-${start}`, 300),
      ReplacementContent: lines(`new-${start}`, 300),
      StartLine: start,
    });
    expect(
      antigravityEditPatch({
        path,
        rawInput: { ReplacementChunks: [chunk(1), chunk(1_000)] },
      }),
    ).toBe(ANTIGRAVITY_EDIT_DIFF_OMITTED);
    // Text over the size limit is not diffed at all.
    expect(
      antigravityEditPatch({
        path,
        rawInput: {
          TargetContent: "a".repeat(200_000),
          ReplacementContent: "b".repeat(100_000),
          StartLine: 1,
        },
      }),
    ).toBe(ANTIGRAVITY_EDIT_DIFF_OMITTED);
    expect(antigravityEditPatch({ path, rawInput: { ReplacementChunks: [chunk(1)] } })).toMatch(
      /^@@ -1,300 \+1,300 @@/m,
    );
  });
});

describe("antigravityWholeFileHunks", () => {
  const limit = 32 * 1024;
  const numbered = (count: number, tag = "line") =>
    Array.from({ length: count }, (_, i) => `${tag} ${i + 1}`);

  it("places a one-line edit at its line whatever the size of the file around it", () => {
    for (const size of [19_569, 1_048_575, 1_048_576, 4_000_000]) {
      const lines = numbered(400);
      lines[200] = "const target = 10;";
      const head = `${lines.join("\n")}\n`;
      const oldText = head + "x".repeat(size - head.length);
      expect(
        antigravityWholeFileHunks({
          oldText,
          newText: oldText.replace("const target = 10;", "const target = 100;"),
          limit,
        }),
      ).toBe(
        "@@ -198,7 +198,7 @@\n line 198\n line 199\n line 200\n-const target = 10;\n+const target = 100;\n line 202\n line 203\n line 204\n",
      );
    }
  });

  it.each<readonly [string, string | undefined, string]>([
    ["the first line", "a\nb\nc\n", "A\nb\nc\n"],
    ["the last line, without a final line break", "a\nb\nc", "a\nb\nC"],
    ["a final line break added", "a\nb", "a\nb\n"],
    ["a final line break removed", "a\nb\n", "a\nb"],
    ["one of two equal lines removed", "a\na\nb\n", "a\nb\n"],
    ["a line appended", "a\nb\n", "a\nb\nc\n"],
    ["everything removed", "a\nb\n", ""],
    ["an empty file filled", "", "a\nb\n"],
    ["CRLF line endings", "a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n"],
    [
      "two edits far apart",
      numbered(900).join("\n"),
      numbered(900).join("\n").replace("line 5\n", "five\n").replace("line 880\n", ""),
    ],
    [
      "more changed lines than the search allows",
      numbered(300, "old").join("\n"),
      `${numbered(280, "new").join("\n")}\n`,
    ],
    ["a new file", undefined, `${numbered(1_200).join("\n")}\n`],
  ])("gives hunks that turn the old text into the new one: %s", (_, oldText, newText) => {
    const hunks = antigravityWholeFileHunks({ oldText, newText, limit });
    expect(applyPatch(oldText ?? "", `--- a\n+++ b\n${hunks}`)).toBe(newText);
  });

  it("gives nothing for equal texts or hunks over the limit", () => {
    expect(antigravityWholeFileHunks({ oldText: "a\n", newText: "a\n", limit })).toBeUndefined();
    const rewrite = {
      oldText: numbered(3_000, "old").join("\n"),
      newText: numbered(3_000, "new").join("\n"),
    };
    expect(antigravityWholeFileHunks({ ...rewrite, limit })).toBeUndefined();
    expect(
      antigravityWholeFileHunks({ oldText: undefined, newText: "x".repeat(limit), limit }),
    ).toBeUndefined();
  });
});
