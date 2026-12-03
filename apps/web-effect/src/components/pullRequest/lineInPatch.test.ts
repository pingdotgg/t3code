import { assert, it } from "@effect/vitest";

import { lineInPatch } from "./PullRequestCodeTab.ts";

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
