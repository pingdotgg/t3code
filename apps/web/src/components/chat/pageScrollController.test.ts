import { describe, expect, test } from "vite-plus/test";

import { getTimelinePageScrollKey } from "./pageScrollController";

describe("page scroll helpers", () => {
  const composerPageScrollEvent = (
    overrides: Partial<Parameters<typeof getTimelinePageScrollKey>[0]> = {},
  ) => ({
    altKey: false,
    caretAtBoundary: false,
    clientHeight: 200,
    ctrlKey: false,
    defaultPrevented: false,
    isComposing: false,
    key: "PageDown",
    keyCode: 34,
    metaKey: false,
    scrollHeight: 200,
    scrollTop: 0,
    shiftKey: false,
    ...overrides,
  });

  test.each(["Home", "End"])("chains %s only at both the caret and scroll boundary", (key) => {
    expect(getTimelinePageScrollKey(composerPageScrollEvent({ key }))).toBeNull();
    const edge = { key, caretAtBoundary: true };
    expect(getTimelinePageScrollKey(composerPageScrollEvent(edge))).toBe(key);
    expect(
      getTimelinePageScrollKey(
        composerPageScrollEvent({ ...edge, scrollHeight: 600, scrollTop: 200 }),
      ),
    ).toBeNull();
    expect(
      getTimelinePageScrollKey(composerPageScrollEvent({ ...edge, shiftKey: true })),
    ).toBeNull();
  });

  test("leaves page keys to an overflowing composer until it reaches the boundary", () => {
    expect(
      getTimelinePageScrollKey(composerPageScrollEvent({ scrollHeight: 600, scrollTop: 0 })),
    ).toBeNull();
    expect(
      getTimelinePageScrollKey(
        composerPageScrollEvent({
          key: "PageUp",
          keyCode: 33,
          scrollHeight: 600,
          scrollTop: 400,
        }),
      ),
    ).toBeNull();

    expect(
      getTimelinePageScrollKey(
        composerPageScrollEvent({
          key: "PageUp",
          keyCode: 33,
          scrollHeight: 600,
          scrollTop: 0,
        }),
      ),
    ).toBe("PageUp");
    expect(
      getTimelinePageScrollKey(composerPageScrollEvent({ scrollHeight: 600, scrollTop: 400 })),
    ).toBe("PageDown");
  });

  test.each(["Home", "End"])(
    "keeps %s in the composer even at the caret boundary or with an empty draft (#55670)",
    (key) => {
      expect(
        getTimelinePageScrollKey(
          composerPageScrollEvent({
            key,
            caretAtBoundary: true,
            keyCode: key === "Home" ? 36 : 35,
          }),
        ),
      ).toBeNull();
    },
  );
});
