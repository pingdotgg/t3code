import { describe, expect, it } from "vite-plus/test";

import {
  isThreadFeedNearEndForButton,
  THREAD_FEED_SCROLL_TO_END_BUTTON_THRESHOLD,
} from "./threadFeedEndFollow";

describe("patched LegendList end detection in the thread feed", () => {
  it("hides the scroll-to-end button until scrolled meaningfully past the bottom", () => {
    expect(
      isThreadFeedNearEndForButton({
        settling: false,
        isAtEnd: false,
        isFollowingEnd: false,
        distanceFromEnd: THREAD_FEED_SCROLL_TO_END_BUTTON_THRESHOLD,
      }),
    ).toBe(true);
    expect(
      isThreadFeedNearEndForButton({
        settling: false,
        isAtEnd: false,
        isFollowingEnd: false,
        distanceFromEnd: THREAD_FEED_SCROLL_TO_END_BUTTON_THRESHOLD + 1,
      }),
    ).toBe(false);
    expect(
      isThreadFeedNearEndForButton({
        settling: false,
        isAtEnd: false,
        isFollowingEnd: true,
        distanceFromEnd: 400,
      }),
    ).toBe(true);
  });
});
