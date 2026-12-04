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
