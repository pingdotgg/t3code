// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { expect, it } from "@effect/vitest";
import { composerMentionFromTreePath } from "./composerMentionDrag.ts";

it("keeps spaces and parentheses in a dragged folder's reference", () => {
  expect(composerMentionFromTreePath("docs/Release (final)/")).toBe(
    "[Release (final)](docs/Release%20%28final%29)",
  );
});
