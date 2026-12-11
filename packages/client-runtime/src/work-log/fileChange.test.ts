import { describe, expect, it } from "vite-plus/test";

import { fileChangePathLines, fileChangePatch } from "./fileChange.ts";

describe("fileChangePathLines", () => {
  it("lists each changed path and names renames", () => {
    expect(fileChangePathLines({ fileName: "notes.txt" })).toEqual(["notes.txt"]);
    expect(
      fileChangePathLines({
        fileName: "a.ts",
        changes: [
          { operation: "update", path: "a.ts" },
          { operation: "rename", oldPath: "old.ts", path: "new.ts" },
        ],
      }),
    ).toEqual(["a.ts", "old.ts → new.ts"]);
  });
});

describe("fileChangePatch", () => {
  it("prefers the recorded patch", () => {
    const diffStr = "@@ -1 +1 @@\n-beta\n+BETA\n";
    expect(fileChangePatch({ fileName: "notes.txt", status: "completed", diffStr })).toBe(diffStr);
  });

  it("builds a patch from recorded before and after text", () => {
    expect(
      fileChangePatch({
        fileName: "notes.txt",
        status: "completed",
        oldStr: "alpha\nbeta\ngamma\n",
        newStr: "alpha\nBETA\ngamma\n",
      }),
    ).toBe("--- notes.txt\n+++ notes.txt\n@@\n alpha\n-beta\n+BETA\n gamma\n");
  });

  it("shows a created file's recorded text as added", () => {
    expect(fileChangePatch({ fileName: "new.txt", status: "completed", newStr: "alpha\n" })).toBe(
      "--- new.txt\n+++ new.txt\n@@\n+alpha\n",
    );
  });

  it("builds no patch from text cut for transport", () => {
    expect(
      fileChangePatch({
        fileName: "notes.txt",
        status: "completed",
        oldStr: "alpha",
        newStr: "beta\n… output truncated for transport",
      }),
    ).toBeNull();
  });
});
