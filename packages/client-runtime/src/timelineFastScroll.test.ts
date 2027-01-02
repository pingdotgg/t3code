import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createTimelineFastScroll } from "./timelineFastScroll.ts";

const FRAME_MS = 16;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function scroll(
  fastScroll: ReturnType<typeof createTimelineFastScroll>,
  input: { readonly from: number; readonly pxPerMs: number; readonly frames: number },
) {
  let offset = input.from;
  for (let frame = 0; frame < input.frames; frame++) {
    vi.advanceTimersByTime(FRAME_MS);
    offset += input.pxPerMs * FRAME_MS;
    fastScroll.onOffset(offset);
  }
  return offset;
}

it("is fast through a fling and until shortly after it slows down", () => {
  const fastScroll = createTimelineFastScroll();
  const changes: boolean[] = [];
  fastScroll.subscribe(() => changes.push(fastScroll.isFast()));
  fastScroll.onOffset(0);

  const offset = scroll(fastScroll, { from: 0, pxPerMs: 6, frames: 60 });
  expect(changes).toEqual([true]);

  scroll(fastScroll, { from: offset, pxPerMs: 1, frames: 20 });
  expect(changes).toEqual([true, false]);
});

it("stays slow at reading speed and on a single jump", () => {
  const fastScroll = createTimelineFastScroll();
  fastScroll.onOffset(0);
  scroll(fastScroll, { from: 0, pxPerMs: 1.2, frames: 60 });
  expect(fastScroll.isFast()).toBe(false);

  vi.advanceTimersByTime(20_000);
  fastScroll.onOffset(20_000);
  expect(fastScroll.isFast()).toBe(false);
});
