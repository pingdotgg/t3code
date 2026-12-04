import { assert, it } from "@effect/vitest";

import { followBookmarks } from "./pages.ts";

it("a contents link followed during layout jumps once its page is laid out", async () => {
  let laidOut = false;
  const scrolls: Array<number> = [];
  const bookmarks = followBookmarks({
    find: async () => (laidOut ? { index: 58, y: 0 } : undefined),
    scrollTo: (index) => scrolls.push(index),
  });
  bookmarks.opened(false);
  await bookmarks.follow("_Toc1");
  assert.deepStrictEqual(scrolls, []);
  laidOut = true;
  await bookmarks.laidOut();
  assert.deepStrictEqual(scrolls, [58]);
});
