import { assert, it } from "@effect/vitest";

import { fileMatchRanges } from "./filePickerMatches.ts";

it("highlights Korean and Japanese names across NFC and NFD spellings, as apps/web", () => {
  const japanese = "がっこう.ts".normalize("NFD");
  assert.deepStrictEqual(fileMatchRanges("が".normalize("NFC"))(japanese), [[0, 2]]);
  const korean = "한글.md".normalize("NFD");
  assert.deepStrictEqual(fileMatchRanges("한".normalize("NFC"))(korean), [[0, 3]]);
  assert.deepStrictEqual(fileMatchRanges("한".normalize("NFD"))("한글.md".normalize("NFC")), [
    [0, 1],
  ]);
});
