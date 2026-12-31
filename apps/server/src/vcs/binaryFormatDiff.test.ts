import { describe, expect, it } from "vite-plus/test";

import { collapseBinaryFormatPatches, isBinaryFormat } from "./binaryFormatDiff.ts";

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

  it("keeps a truncation marker last", () => {
    const patch = [
      "diff --git a/scan.pdf b/scan.pdf",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/scan.pdf",
      "@@ -0,0 +1,9 @@",
      "+%PDF-1.4",
      "",
      "[truncated]",
    ].join("\n");

    expect(collapseBinaryFormatPatches(patch)).toBe(
      [
        "diff --git a/scan.pdf b/scan.pdf",
        "new file mode 100644",
        "index 0000000..1111111",
        "Binary files /dev/null and b/scan.pdf differ",
        "",
        "[truncated]",
      ].join("\n"),
    );
  });
});

describe("isBinaryFormat", () => {
  it("exempts .db while keeping .sqlite and .sqlite3 binary", () => {
    expect(isBinaryFormat("zones/example.com.db")).toBe(false);
    expect(isBinaryFormat("data/app.sqlite")).toBe(true);
    expect(isBinaryFormat("data/app.sqlite3")).toBe(true);
  });
});
