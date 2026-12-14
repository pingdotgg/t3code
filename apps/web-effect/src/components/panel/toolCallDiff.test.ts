import { assert, describe, it } from "@effect/vitest";

import { toolCallDiff } from "./toolCallDiff.ts";

describe("toolCallDiff", () => {
  it("keeps a truncated multi-file git patch's complete files when cut inside a later file header", () => {
    const firstFile = [
      'diff --git "a/first.ts" "b/first.ts"',
      "--- /dev/null",
      '+++ "b/first.ts"',
      "@@ -0,0 +1,1 @@",
      "+first",
      "",
    ].join("\n");
    const { files, truncated } = toolCallDiff({
      fileName: "first.ts",
      diffStr: `${firstFile}diff --git "a/second.ts" "b/sec\n… output truncated for transport`,
      oldStr: "",
      newStr: "",
    });
    assert.isTrue(truncated);
    assert.deepStrictEqual(
      files.map((file) => [file.path, file.diffStr]),
      [["first.ts", firstFile]],
    );
  });
});

describe("toolCallDiff paths", () => {
  const root = "/Users/me/repo";
  const hunk = "@@ -1,1 +1,1 @@\n-old\n+new\n";
  const paths = (fileName: string, diffStr: string, workspace = root) =>
    toolCallDiff({ fileName, diffStr, oldStr: "", newStr: "" }, workspace).files.map(
      (file) => file.path,
    );

  it("names files under the workspace relative to it, as apps/web (#52565)", () => {
    assert.deepStrictEqual(paths(`${root}/src/a.ts`, hunk), ["src/a.ts"]);
    assert.deepStrictEqual(paths("/elsewhere/b.ts", hunk), ["/elsewhere/b.ts"]);
    // A path that merely contains the root keeps it.
    const twoFiles = [
      `diff --git a/${root}/a.ts b/${root}/a.ts`,
      `--- a/${root}/a.ts`,
      `+++ b/${root}/a.ts`,
      hunk.trimEnd(),
      `diff --git a/backup${root}/b.ts b/backup${root}/b.ts`,
      `--- a/backup${root}/b.ts`,
      `+++ b/backup${root}/b.ts`,
      hunk,
    ].join("\n");
    assert.deepStrictEqual(paths(`${root}/a.ts`, twoFiles), ["a.ts", `backup${root}/b.ts`]);
    // ACP joins files with an empty line, not `diff --git`.
    const acp = `--- ${root}/a.ts\n+++ ${root}/a.ts\n${hunk}\n--- ${root}/b.ts\n+++ ${root}/b.ts\n${hunk}`;
    assert.deepStrictEqual(paths(`${root}/a.ts`, acp), ["a.ts", "b.ts"]);
    // Windows line endings name the same files.
    const crlf = (text: string) => text.replaceAll("\n", "\r\n");
    assert.deepStrictEqual(paths(`${root}/a.ts`, crlf(twoFiles)), ["a.ts", `backup${root}/b.ts`]);
    assert.deepStrictEqual(paths(`${root}/a.ts`, crlf(acp)), ["a.ts", "b.ts"]);
    // Windows paths, compared without case.
    assert.deepStrictEqual(paths("C:\\repo\\src\\a.ts", hunk, "c:\\repo"), ["src\\a.ts"]);
  });
});
