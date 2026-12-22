import { assert, it } from "@effect/vitest";

import { lineInPatch } from "./PullRequestCodeTab.ts";
import { hideWhitespaceChanges } from "./pullRequestRef.ts";

it("a conversation is drawn at its line only while a hunk of the loaded patch shows it", () => {
  const patch = ["@@ -10,3 +10,5 @@", " context", "+added", "@@ -40,0 +42,2 @@", "+tail"].join(
    "\n",
  );
  // apps/web's isLineInFileDiff: a hunk's first line is in, the one past its last is not.
  assert.isTrue(lineInPatch(patch, "right", 10));
  assert.isTrue(lineInPatch(patch, "right", 14));
  assert.isFalse(lineInPatch(patch, "right", 15));
  assert.isFalse(lineInPatch(patch, "left", 9));
  assert.isTrue(lineInPatch(patch, "left", 12));
  assert.isTrue(lineInPatch(patch, "right", 43));
  // An empty side of a hunk holds no line.
  assert.isFalse(lineInPatch(patch, "left", 40));
});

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
