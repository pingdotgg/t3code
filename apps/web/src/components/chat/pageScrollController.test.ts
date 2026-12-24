import { describe, expect, test } from "vite-plus/test";

import { getTimelinePageScrollKey } from "./pageScrollController";

describe("page scroll helpers", () => {
  const composerPageScrollEvent = (
    overrides: Partial<Parameters<typeof getTimelinePageScrollKey>[0]> = {},
  ) => ({
    altKey: false,
    clientHeight: 200,
    composerEmpty: false,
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

  test.each(["Home", "End"])("leaves %s in the composer unless the draft is empty", (key) => {
    expect(getTimelinePageScrollKey(composerPageScrollEvent({ key }))).toBeNull();
    const empty = { key, composerEmpty: true };
    expect(getTimelinePageScrollKey(composerPageScrollEvent(empty))).toBe(key);
    expect(
      getTimelinePageScrollKey(
        composerPageScrollEvent({ ...empty, scrollHeight: 600, scrollTop: 200 }),
      ),
    ).toBeNull();
    expect(
      getTimelinePageScrollKey(composerPageScrollEvent({ ...empty, shiftKey: true })),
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
});
