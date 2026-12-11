import { describe, expect, it } from "vite-plus/test";

import { collapseBinaryFormatPatches, parseTurnDiffFilesFromNumstat } from "./Diffs.ts";

describe("parseTurnDiffFilesFromNumstat", () => {
  it("sorts files and preserves addition and deletion counts", () => {
    const numstat = ["0\t2\tsrc/b.ts", "2\t1\ta.txt", ""].join("\0");
    expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
      { path: "a.txt", additions: 2, deletions: 1 },
      { path: "src/b.ts", additions: 0, deletions: 2 },
    ]);
  });

  it("preserves both paths for renames and copies", () => {
    const numstat = [
      "0\t0\t",
      "src/old.ts",
      "src/new.ts",
      "2\t1\t",
      "src/source.ts",
      "src/copied.ts",
      "1\t0\tother.ts",
      "",
    ].join("\0");

    expect(parseTurnDiffFilesFromNumstat(numstat)).toEqual([
      { path: "other.ts", additions: 1, deletions: 0 },
      { path: "src/copied.ts", previousPath: "src/source.ts", additions: 2, deletions: 1 },
      { path: "src/new.ts", previousPath: "src/old.ts", additions: 0, deletions: 0 },
    ]);
  });
});

describe("collapseBinaryFormatPatches", () => {
  it("replaces text hunks of a binary format with Git's binary line", () => {
    const patch = [
      "diff --git a/Watch Later.pdf b/Watch Later.pdf",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/Watch Later.pdf\t",
      "@@ -0,0 +1,2 @@",
      "+%PDF-1.4",
      "+diff --git looks like a header only without the plus",
      "diff --git a/notes.txt b/notes.txt",
      "index 2222222..3333333 100644",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");

    expect(collapseBinaryFormatPatches(patch)).toBe(
      [
        "diff --git a/Watch Later.pdf b/Watch Later.pdf",
        "new file mode 100644",
        "index 0000000..1111111",
        "Binary files /dev/null and b/Watch Later.pdf differ",
        "diff --git a/notes.txt b/notes.txt",
        "index 2222222..3333333 100644",
        "--- a/notes.txt",
        "+++ b/notes.txt",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
    );
  });

  it("keeps the final newline when the binary format is the last file", () => {
    const patch = [
      "diff --git a/old.png b/old.png",
      "deleted file mode 100644",
      "index 1111111..0000000",
      "--- a/old.png",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-PNG",
      "",
    ].join("\n");

    expect(collapseBinaryFormatPatches(patch)).toBe(
      [
        "diff --git a/old.png b/old.png",
        "deleted file mode 100644",
        "index 1111111..0000000",
        "Binary files a/old.png and /dev/null differ",
        "",
      ].join("\n"),
    );
  });
});
