import { expect, it } from "@effect/vitest";

import { createPageScrollController, getTimelinePageScrollKey } from "./pageScroll.ts";

const press = (overrides: Partial<Parameters<typeof getTimelinePageScrollKey>[0]> = {}) => ({
  altKey: false,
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

it("page keys stay with an overflowing prompt until it reaches its edge, as apps/web", () => {
  expect(getTimelinePageScrollKey(press({ scrollHeight: 600 }))).toBeNull();
  expect(getTimelinePageScrollKey(press({ scrollHeight: 600, scrollTop: 400 }))).toBe("PageDown");
  expect(getTimelinePageScrollKey(press({ key: "PageUp", scrollHeight: 600 }))).toBe("PageUp");
  expect(getTimelinePageScrollKey(press({ shiftKey: true }))).toBeNull();
});

it("holding PageDown never scrolls up on its first frame, as apps/web (#51869)", () => {
  let clock = 0;
  let nextHandle = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, () => void>();
  const container = {
    clientHeight: 400,
    scrollHeight: 10_000,
    scrollTop: 0,
    getBoundingClientRect: () => ({ height: 400 }),
  };
  const controller = createPageScrollController({
    getContainer: () => container,
    getScrollPaddingBottomPx: () => 0,
    env: {
      now: () => clock,
      requestAnimationFrame: (callback) => {
        nextHandle += 1;
        frames.set(nextHandle, callback);
        return nextHandle;
      },
      cancelAnimationFrame: (handle) => void frames.delete(handle),
      setTimeout: (callback) => {
        nextHandle += 1;
        timers.set(nextHandle, callback);
        return nextHandle;
      },
      clearTimeout: (handle) => void timers.delete(handle),
      prefersReducedMotion: () => true,
    },
  });
  const runFrames = (time: number) => {
    const due = [...frames.values()];
    frames.clear();
    for (const frame of due) frame(time);
  };
  controller.handleKeyDown("PageDown");
  const paged = container.scrollTop;
  expect(paged).toBeGreaterThan(0);
  clock = 150;
  for (const timer of timers.values()) timer();
  // A frame's timestamp can come from before the hold started.
  runFrames(140);
  expect(container.scrollTop).toBeGreaterThanOrEqual(paged);
  runFrames(160);
  expect(container.scrollTop).toBeGreaterThan(paged);
});
