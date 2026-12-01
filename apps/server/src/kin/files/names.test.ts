import { assert, describe, it } from "@effect/vitest";

import { checkName, fileNameOf, nameKey, numbered, splitPath } from "./names.ts";

describe("Files names", () => {
  it("takes one path part, never a separator, a dot name, a control character or Kin's temp prefix", () => {
    assert.strictEqual(checkName("Brief.md"), "Brief.md");
    for (const name of ["", " a", "a ", ".", "..", "a/b", "a\\b", "a\u0000b", "a\nb", ".kin-x"])
      assert.isObject(checkName(name), JSON.stringify(name));
    // 255 bytes, not characters: four-byte letters run out sooner.
    assert.strictEqual(checkName("x".repeat(255)), "x".repeat(255));
    assert.isObject(checkName("😀".repeat(64)));
    // Stored composed, so the same letters are the same name however they were typed.
    assert.strictEqual(checkName("Cafe\u0301"), "Café");
  });

  it("folds case and composition into one key, so two names a disk could confuse collide", () => {
    assert.strictEqual(nameKey("Café"), nameKey("CAFE\u0301"));
    assert.strictEqual(nameKey("Brief.md"), nameKey("brief.MD"));
    assert.strictEqual(nameKey("ﬁle"), nameKey("file"));
    assert.notStrictEqual(nameKey("Brief"), nameKey("Brief2"));
  });

  it("reads a path from the top of the tree only: never absolute, never up, never empty parts", () => {
    assert.deepStrictEqual(splitPath("Clients/Harbourline/Brief.md"), [
      "Clients",
      "Harbourline",
      "Brief.md",
    ]);
    assert.deepStrictEqual(splitPath("Clients/"), ["Clients"]);
    for (const path of ["/etc", "\\\\host\\share", "C:/x", "a/../b", "a//b", "./a", "a/\u0000"])
      assert.isObject(splitPath(path), path);
    assert.isObject(splitPath(Array.from({ length: 40 }, () => "a").join("/")));
  });

  it("turns a doc's title into a file name, and numbers a name that is taken", () => {
    assert.strictEqual(fileNameOf("Q4 / Q1 plan", ".md"), "Q4 - Q1 plan.md");
    assert.strictEqual(fileNameOf("..hidden", ".md"), "hidden.md");
    assert.strictEqual(fileNameOf("   ", ".md"), "Untitled.md");
    assert.isTrue(new TextEncoder().encode(fileNameOf("é".repeat(300), ".md")).length <= 255);
    assert.strictEqual(numbered("Brief.md", 2), "Brief (2).md");
    assert.strictEqual(numbered("Q4", 3), "Q4 (3)");
  });
});

describe("Files names, the re-check", () => {
  it("numbers a 255-byte name with a long extension within 255 bytes, still a valid name", () => {
    for (const name of [
      `a.${"x".repeat(253)}`,
      `${"é".repeat(120)}.${"y".repeat(14)}`,
      "x".repeat(255),
    ]) {
      assert.strictEqual(checkName(name), name, "accepted as given");
      const next = numbered(name, 12);
      assert.isAtMost(new TextEncoder().encode(next).length, 255, next);
      assert.strictEqual(checkName(next), next);
      assert.notStrictEqual(nameKey(next), nameKey(name));
    }
  });
});
