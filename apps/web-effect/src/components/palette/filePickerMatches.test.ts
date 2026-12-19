import { assert, it } from "@effect/vitest";

import { fileMatchRanges } from "./filePickerMatches.ts";

it("highlights Korean and Japanese names across NFC and NFD spellings, as apps/web", () => {
  const japanese = "がっこう.ts".normalize("NFD");
  assert.deepStrictEqual(fileMatchRanges("が".normalize("NFC"))(japanese).name, [[0, 2]]);
  const korean = "한글.md".normalize("NFD");
  assert.deepStrictEqual(fileMatchRanges("한".normalize("NFC"))(korean).name, [[0, 3]]);
  assert.deepStrictEqual(fileMatchRanges("한".normalize("NFD"))("한글.md".normalize("NFC")).name, [
    [0, 1],
  ]);
});

it("highlights a whole skin-tone emoji or Hindi syllable, as apps/web (#57923)", () => {
  assert.deepStrictEqual(fileMatchRanges("👍")("👍🏽.png").name, [[0, 4]]);
  assert.deepStrictEqual(fileMatchRanges("क")("किताबें.md").name, [[0, 2]]);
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
