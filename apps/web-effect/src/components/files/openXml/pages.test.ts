import { assert, it } from "@effect/vitest";

import { followBookmarks, pageJumps } from "./pages.ts";

it("a contents link followed during layout jumps once its page is laid out", async () => {
  let laidOut = false;
  const scrolls: Array<number> = [];
  const bookmarks = followBookmarks({
    find: async () => (laidOut ? { index: 58, y: 0 } : undefined),
    scrollTo: (index) => scrolls.push(index),
    scrollTop: () => 0,
  });
  bookmarks.opened(false);
  await bookmarks.follow("_Toc1");
  assert.deepStrictEqual(scrolls, []);
  laidOut = true;
  await bookmarks.laidOut();
  assert.deepStrictEqual(scrolls, [58]);
});

it("scrolling away cancels a contents link still waiting for layout", async () => {
  let laidOut = false;
  let top = 0;
  const scrolls: Array<number> = [];
  const bookmarks = followBookmarks({
    find: async () => (laidOut ? { index: 58, y: 0 } : undefined),
    scrollTo: (index) => scrolls.push(index),
    scrollTop: () => top,
  });
  bookmarks.opened(false);
  await bookmarks.follow("_Toc1");
  top = 400;
  laidOut = true;
  await bookmarks.laidOut();
  assert.deepStrictEqual(scrolls, []);
});

it("scrolling cancels a delayed contents link even after returning", async () => {
  let laidOut = false;
  let top = 0;
  const scrolls: Array<number> = [];
  const bookmarks = followBookmarks({
    find: async () => (laidOut ? { index: 58, y: 0 } : undefined),
    scrollTo: (index) => scrolls.push(index),
    scrollTop: () => top,
  });
  bookmarks.opened(false);
  await bookmarks.follow("_Toc1");
  top = 400;
  bookmarks.scrolled();
  top = 0;
  bookmarks.scrolled();
  laidOut = true;
  await bookmarks.laidOut();
  assert.deepStrictEqual(scrolls, []);
});

it("a slide jump clamped at the bottom is not read as the last slide, and a jump that did not move swallows no scroll", () => {
  const jumps = pageJumps();
  jumps.jumped(720, 760);
  assert.isTrue(jumps.fromJump(760));
  jumps.jumped(760, 760);
  assert.isFalse(jumps.fromJump(10));
  jumps.jumped(10, 500);
  assert.isFalse(jumps.fromJump(200));
});
