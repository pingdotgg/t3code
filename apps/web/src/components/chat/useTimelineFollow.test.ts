import { describe, expect, it } from "vite-plus/test";
import { shouldScrollTimelineOnSend } from "./useTimelineFollow";

describe("shouldScrollTimelineOnSend", () => {
  it("always scrolls when scrollToBottomOnSend is enabled", () => {
    expect(
      shouldScrollTimelineOnSend({ scrollToBottomOnSend: true, followMode: "following" }),
    ).toBe(true);
    expect(shouldScrollTimelineOnSend({ scrollToBottomOnSend: true, followMode: "released" })).toBe(
      true,
    );
  });

  it("preserves scroll position when scrollToBottomOnSend is disabled and user scrolled up", () => {
    expect(
      shouldScrollTimelineOnSend({ scrollToBottomOnSend: false, followMode: "released" }),
    ).toBe(false);
  });

  it("keeps scrolling when scrollToBottomOnSend is disabled but user is already at the bottom", () => {
    expect(
      shouldScrollTimelineOnSend({ scrollToBottomOnSend: false, followMode: "following" }),
    ).toBe(true);
  });
});
