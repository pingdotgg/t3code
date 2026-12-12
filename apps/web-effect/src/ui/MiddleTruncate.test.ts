import { assert, it } from "@effect/vitest";

import { splitForMiddleTruncate } from "./MiddleTruncate.ts";

it("shortened labels keep joined and skin-tone emoji whole, as apps/web (#52689)", () => {
  assert.deepStrictEqual(splitForMiddleTruncate("readme-file-👨‍👩‍👧", 2), {
    head: "readme-file-",
    tail: "👨‍👩‍👧",
  });
  assert.deepStrictEqual(splitForMiddleTruncate("thumbs-up-👍🏽", 1), {
    head: "thumbs-up-",
    tail: "👍🏽",
  });
  assert.strictEqual(splitForMiddleTruncate("👨‍👩‍👧‍👦", 2), null);
});

it("shortened names keep a Myanmar vowel sign with its letter, as apps/web (#52892)", () => {
  assert.deepStrictEqual(splitForMiddleTruncate("ဈေးဆိုင် အရောင်းစာရင်း"), {
    head: "ဈေးဆိုင် အ",
    tail: "ရောင်းစာရင်း",
  });
});
