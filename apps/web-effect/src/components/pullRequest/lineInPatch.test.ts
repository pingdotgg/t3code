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
