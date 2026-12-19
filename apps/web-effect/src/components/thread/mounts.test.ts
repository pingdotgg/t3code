import { assert, it } from "@effect/vitest";

import { scrollsUp } from "./mounts.ts";

it("pages up with Shift+Space, which lets go of the live end, as apps/web", () => {
  const key = (key: string, shiftKey = false) => ({
    key,
    shiftKey,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    target: null,
  });
  assert.isTrue(scrollsUp(key(" ", true)));
  assert.isFalse(scrollsUp(key(" ")));
  assert.isTrue(scrollsUp(key("PageUp")));
  assert.isFalse(scrollsUp(key("PageUp", true)));
});
