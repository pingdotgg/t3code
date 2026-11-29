import { assert, describe, it } from "@effect/vitest";

import { cutLineNoteStart, hasCutLines } from "./diffCutLines.ts";

describe("cutLineNoteStart", () => {
  it.each(["", "\r"])("finds the note without counting the line ending %j", (ending) => {
    const kept = `😀${"a".repeat(998)}`;
    assert.strictEqual(cutLineNoteStart(`${kept} …[1,000 more characters]${ending}`), 1001);
    assert.isNull(cutLineNoteStart(`${kept}${ending}`));
  });

  it("leaves a short line that only looks cut as code", () => {
    assert.isNull(cutLineNoteStart("Log preview …[42 more characters]"));
  });
});

describe("hasCutLines", () => {
  it("ignores a short line that only looks cut", () => {
    const literal = "@@ -50 +50 @@\n-old\n+Log preview …[42 more characters]\n";
    assert.isFalse(hasCutLines(literal));
    assert.isTrue(hasCutLines(`@@ -1 +1 @@\n+${"x".repeat(1000)} …[100 more characters]\n`));
  });
});
