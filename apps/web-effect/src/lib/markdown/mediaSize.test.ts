import { assert, it } from "@effect/vitest";

import { authoredMediaSize } from "./mediaSize.ts";

it("sizes chat media from an <img width height> as apps/web's authoredImageSizeStyle", () => {
  assert.deepStrictEqual(authoredMediaSize("837", "400px"), {
    width: "837px",
    height: "auto",
    aspectRatio: "837 / 400",
    maxWidth: "min(100%, 30rem, 62.775rem)",
  });
  assert.deepStrictEqual(authoredMediaSize(" 200px ", null), {
    maxWidth: "min(100%, 30rem, 200px)",
  });
  assert.deepStrictEqual(authoredMediaSize(null, "120"), { maxHeight: "min(30rem, 120px)" });
  assert.strictEqual(authoredMediaSize("50%", "0"), null);
});
