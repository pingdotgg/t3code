import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { describe, expect, it } from "vite-plus/test";

import {
  canPreviewDiffMarkdown,
  createPreviewFileDiff,
  reconstructMarkdownFromFileDiff,
  selectDiffMarkdownContents,
} from "./diffMarkdownPreview.logic";

function parseSingleFileDiff(patch: string) {
  const file = parsePatchFiles(patch)[0]?.files[0];
  if (!file) throw new Error("Expected patch to parse a single file");
  return file;
}

const CHANGE_MD_PATCH = [
  "diff --git a/docs/README.md b/docs/README.md",
  "index 1111111..2222222 100644",
  "--- a/docs/README.md",
  "+++ b/docs/README.md",
  "@@ -1,1 +1,3 @@",
  "-# Old Title",
  "+# New Title",
  "+",
  "+- Item one",
].join("\n");

const DELETED_MD_PATCH = [
  "diff --git a/docs/old.md b/docs/old.md",
  "deleted file mode 100644",
  "index 1111111..0000000",
  "--- a/docs/old.md",
  "+++ /dev/null",
  "@@ -1,1 +0,0 @@",
  "-# Removed Doc",
].join("\n");

function patchForPath(filePath: string) {
  return parseSingleFileDiff(
    [
      `diff --git a/${filePath} b/${filePath}`,
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      `+++ b/${filePath}`,
      "@@ -0,0 +1,1 @@",
      "+hello",
    ].join("\n"),
  );
}

describe("diffMarkdownPreview", () => {
  it("identifies markdown extensions and rejects non-markdown files", () => {
    expect(canPreviewDiffMarkdown(patchForPath("README.md"))).toBe(true);
    expect(canPreviewDiffMarkdown(patchForPath("docs/guide.markdown"))).toBe(true);
    expect(canPreviewDiffMarkdown(patchForPath("pages/intro.mdx"))).toBe(true);
    expect(canPreviewDiffMarkdown(patchForPath("NOTES.MD"))).toBe(true);

    expect(canPreviewDiffMarkdown(patchForPath("src/index.ts"))).toBe(false);
    expect(canPreviewDiffMarkdown(patchForPath("src/App.tsx"))).toBe(false);
    expect(canPreviewDiffMarkdown(patchForPath("package.json"))).toBe(false);
    expect(canPreviewDiffMarkdown(patchForPath("README"))).toBe(false);
  });

  it("selects newContents for active files and oldContents for deleted files", () => {
    const loaded = { oldContents: "# Old\n", newContents: "# New\n" };
    expect(selectDiffMarkdownContents(parseSingleFileDiff(CHANGE_MD_PATCH), loaded)).toBe(
      "# New\n",
    );
    expect(selectDiffMarkdownContents(patchForPath("added.md"), loaded)).toBe("# New\n");
    expect(selectDiffMarkdownContents(parseSingleFileDiff(DELETED_MD_PATCH), loaded)).toBe(
      "# Old\n",
    );
  });

  it("reconstructs markdown lines from additionLines or deletionLines for deleted files", () => {
    expect(reconstructMarkdownFromFileDiff(parseSingleFileDiff(CHANGE_MD_PATCH))).toBe(
      "# New Title\n\n- Item one",
    );
    expect(reconstructMarkdownFromFileDiff(parseSingleFileDiff(DELETED_MD_PATCH))).toBe(
      "# Removed Doc",
    );
  });

  it("creates a preview file diff with empty hunks without mutating the original", () => {
    const original = parseSingleFileDiff(CHANGE_MD_PATCH);
    const preview = createPreviewFileDiff(original);
    expect(preview.hunks).toEqual([]);
    expect(preview.name).toBe(original.name);
    expect(preview.type).toBe(original.type);
    expect(original.hunks).toHaveLength(1);
  });
});
