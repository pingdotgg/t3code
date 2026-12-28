import { expect, it } from "vite-plus/test";

import { editMaskedSecret } from "./secretMask";

it.each([
  ["types at the end", "ab", '⦁⦁"', 3, 'ab"', 3],
  ["types in the middle", "ab", "⦁x⦁", 2, "axb", 2],
  ["types a common bullet", "ab", "⦁•⦁", 2, "a•b", 2],
  ["replaces a selection", "abcd", "⦁xy⦁", 3, "axyd", 3],
  ["swaps the character before the caret for an accented one", "ae", "⦁é", 2, "aé", 2],
  ["deletes backward", "abc", "⦁⦁", 1, "ac", 1],
  ["deletes a whole emoji", "a😀b", "⦁⦁", 1, "ab", 1],
  ["clears", "abc", "", 0, "", 0],
  ["is filled from outside", "abc", "token", 5, "token", 5],
])("%s", (_name, value, text, caret, expected, nextCaret) => {
  expect(editMaskedSecret(value, text, caret)).toEqual({ value: expected, caret: nextCaret });
});
