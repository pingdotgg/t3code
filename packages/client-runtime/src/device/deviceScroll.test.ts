import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createScrollSlop, createWheelDrag, deviceWheelScroll } from "./deviceScroll.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("measures wheels in fractions of the frame across wheel units", () => {
  const wheel = { width: 400, height: 800, deltaX: 40, deltaY: 80, deltaMode: 0, x: 0.5, y: 1.4 };
  expect(deviceWheelScroll(wheel)).toEqual({ dx: 0.1, dy: 0.1, x: 0.5, y: 1 });
  expect(deviceWheelScroll({ ...wheel, deltaX: 2.5, deltaY: 5, deltaMode: 1 })).toEqual(
    deviceWheelScroll(wheel),
  );
  expect(deviceWheelScroll({ ...wheel, deltaX: 0, deltaY: 1, deltaMode: 2 })?.dy).toBe(1);
  expect(deviceWheelScroll({ ...wheel, deltaX: 0, deltaY: 0 })).toBeNull();
  expect(deviceWheelScroll({ ...wheel, width: 0 })).toBeNull();
  expect(deviceWheelScroll({ ...wheel, deltaMode: 9 })).toBeNull();
});

it("drags against the scroll once past the slop, and lifts when scrolling goes quiet", () => {
  const touch = vi.fn();
  const drag = createWheelDrag(touch);
  drag.scroll({ dx: 0, dy: 0.01, x: 0.5, y: 0.5 });
  expect(touch).not.toHaveBeenCalled();
  drag.scroll({ dx: 0, dy: 0.02, x: 0.5, y: 0.5 });
  drag.scroll({ dx: 0, dy: 0.05, x: 0.5, y: 0.5 });
  vi.advanceTimersByTime(120);
  expect(touch.mock.calls.map(([phase, { x, y }]) => [phase, x, +y.toFixed(2)])).toEqual([
    ["down", 0.5, 0.5],
    ["move", 0.5, 0.47],
    ["move", 0.5, 0.42],
    ["up", 0.5, 0.42],
  ]);
});

it("never taps for a nudge, lifts and re-presses at an edge, and releases on cancel", () => {
  const touch = vi.fn();
  const drag = createWheelDrag(touch);
  drag.scroll({ dx: 0, dy: 0.01, x: 0.5, y: 0.5 });
  vi.advanceTimersByTime(200);
  expect(touch).not.toHaveBeenCalled();

  for (let i = 0; i < 4; i++) drag.scroll({ dx: 0, dy: 0.3, x: 0.5, y: 0.95 });
  drag.cancel();
  vi.runAllTimers();
  expect(touch.mock.calls.map(([phase, { y }]) => [phase, +y.toFixed(2)])).toEqual([
    ["down", 0.8],
    ["move", 0.5],
    ["move", 0.2],
    ["move", 0.05],
    ["up", 0.05],
    ["down", 0.8],
    ["move", 0.65],
    ["move", 0.35],
    ["up", 0.35],
  ]);
});

it("plays a scroll larger than the room before an edge as several drags", () => {
  const touch = vi.fn();
  const drag = createWheelDrag(touch);
  drag.scroll({ dx: 0, dy: 1, x: 0.5, y: 0.5 });
  vi.runAllTimers();
  const calls = touch.mock.calls.map(([phase, { y }]) => [phase, +y.toFixed(2)]);
  expect(calls).toEqual([
    ["down", 0.5],
    ["move", 0.05],
    ["up", 0.05],
    ["down", 0.5],
    ["move", 0.05],
    ["up", 0.05],
    ["down", 0.5],
    ["move", 0.4],
    ["up", 0.4],
  ]);
});

it("starts a native scroll only past the touch slop, so a nudge never lands as a tap", () => {
  const send = vi.fn();
  const slop = createScrollSlop(send);
  slop.scroll({ dx: 0, dy: 0.005, x: 0.4, y: 0.5 });
  vi.advanceTimersByTime(200);
  expect(send).not.toHaveBeenCalled();

  slop.scroll({ dx: 0, dy: 0.012, x: 0.4, y: 0.5 });
  slop.scroll({ dx: 0, dy: 0.012, x: 0.6, y: 0.7 });
  slop.scroll({ dx: 0, dy: 0.001, x: 0.6, y: 0.7 });
  expect(send.mock.calls).toEqual([
    [{ dx: 0, dy: 0.024, x: 0.4, y: 0.5 }],
    [{ dx: 0, dy: 0.001, x: 0.6, y: 0.7 }],
  ]);

  vi.advanceTimersByTime(120);
  slop.scroll({ dx: 0, dy: 0.005, x: 0.4, y: 0.5 });
  slop.cancel();
  slop.scroll({ dx: 0, dy: 0.005, x: 0.4, y: 0.5 });
  expect(send).toHaveBeenCalledTimes(2);
});
