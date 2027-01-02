import { assert, it } from "@effect/vitest";

import { fileMatchRanges } from "./filePickerMatches.ts";

it("highlights a whole skin-tone emoji or Hindi syllable, as apps/web (#57923)", () => {
  assert.deepStrictEqual(fileMatchRanges("👍")("👍🏽.png").name, [[0, 4]]);
  assert.deepStrictEqual(fileMatchRanges("क")("किताबें.md").name, [[0, 2]]);
  // A Sinhala conjunct joins across al-lakuna and ZWJ, which the segmenter splits.
  assert.deepStrictEqual(fileMatchRanges("ශ")("ශ්\u200dරී.md").name, [[0, 5]]);
});

it("bolds the file name's match in the path, not scattered folder letters, as apps/web (#57924)", () => {
  assert.deepStrictEqual(fileMatchRanges("app")("src/apple/pages/app.ts"), {
    name: [[0, 3]],
    path: [[16, 19]],
  });
  assert.deepStrictEqual(fileMatchRanges("srcapp")("src/app.ts").path, [
    [0, 3],
    [4, 7],
  ]);
});
