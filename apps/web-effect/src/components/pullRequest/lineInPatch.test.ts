import { assert, it } from "@effect/vitest";

import { hideWhitespaceChanges } from "./pullRequestRef.ts";

it("hiding whitespace keeps a Unicode space change, as git diff -w does (#53183)", () => {
  const patch = (after: string) => ["@@ -1,1 +1,1 @@", "-  const x = 1;\t", `+${after}`].join("\n");
  assert.strictEqual(
    hideWhitespaceChanges(patch("\tconst x=1;")),
    "@@ -1,1 +1,1 @@\n \tconst x=1;",
  );
  assert.strictEqual(hideWhitespaceChanges(patch("const\u00a0x = 1;")), patch("const\u00a0x = 1;"));
});

it("hiding whitespace in a rewritten file pairs only lines both sides have, as apps/web (#62367)", () => {
  const block = ["@@ -1,4 +1,4 @@", "-  a", "-old 1", "-  b", "-old 2"];
  assert.strictEqual(
    hideWhitespaceChanges([...block, "+a", "+new 1", "+b", "+new 2"].join("\n")),
    ["@@ -1,4 +1,4 @@", " a", "-old 1", "+new 1", " b", "-old 2", "+new 2"].join("\n"),
  );
  // Every line rewritten: no table of lines times lines, which froze the app.
  const count = 20_000;
  const lines = (sign: string, side: string) =>
    Array.from({ length: count }, (_, index) => `${sign}${side} ${index}`);
  const rewrite = [`@@ -1,${count} +1,${count} @@`, ...lines("-", "old"), ...lines("+", "new")];
  assert.strictEqual(hideWhitespaceChanges(rewrite.join("\n")), rewrite.join("\n"));
});
