import { afterEach, expect, it } from "vite-plus/test";

import {
  isThreadFeedLanded,
  markThreadFeedLanded,
  resetThreadFeedLandingForTests,
} from "./thread-feed-landing";

afterEach(() => {
  resetThreadFeedLandingForTests();
});

// A feed that lost its landed state stays hidden when the user pops back to it.
it("keeps the parent thread landed while a nested thread is pushed and lands", () => {
  const parentKey = "env-1:parent";
  const childKey = "env-1:child";
  expect(isThreadFeedLanded(parentKey)).toBe(false);

  markThreadFeedLanded(parentKey);
  expect(isThreadFeedLanded(childKey)).toBe(false);

  markThreadFeedLanded(childKey);
  expect(isThreadFeedLanded(childKey)).toBe(true);
  expect(isThreadFeedLanded(parentKey)).toBe(true);
});
