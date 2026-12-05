import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createPhoneInteraction, phoneWheelNavigation } from "./phoneInteraction.ts";

it("keeps a captured screen gesture separate from orbit and ends it once on cancellation", () => {
  const touch = vi.fn();
  const orbit = vi.fn();
  const screenPoint = vi
    .fn()
    .mockReturnValueOnce({ x: 0.2, y: 0.3 })
    .mockReturnValueOnce({ x: 1, y: 0.6 });
  const input = createPhoneInteraction({ screenPoint, touch, orbit, zoomBy: vi.fn() });
  expect(input.begin(1, { x: 0.4, y: 0.3 })).toBe(true);
  expect(input.begin(2, { x: 0.2, y: 0.2 })).toBe(false);
  input.move(2, { x: 0.8, y: 0.8 });
  input.move(1, { x: 1.3, y: 0.6 });
  input.end(2);
  input.cancel();
  input.end(1);
  expect(touch.mock.calls).toEqual([
    ["begin", { x: 0.2, y: 0.3 }],
    ["move", { x: 1, y: 0.6 }],
    ["end", { x: 1, y: 0.6 }],
  ]);
  expect(orbit).not.toHaveBeenCalled();
  expect(screenPoint.mock.calls[1]?.[1]).toBe(true);
});

it("blocks navigation during either captured gesture, then resumes without sending device touches", () => {
  const touch = vi.fn();
  const orbit = vi.fn();
  const zoomBy = vi.fn();
  const input = createPhoneInteraction({
    screenPoint: () => ({ x: 0.5, y: 0.5 }),
    touch,
    orbit,
    zoomBy,
  });
  input.begin(1, { x: 0.5, y: 0.5 });
  expect(input.navigate({ type: "zoom", delta: 0.2 })).toBe(false);
  expect(input.navigate({ type: "orbit", x: 0.1, y: 0.2 })).toBe(false);
  input.cancel();
  input.begin(2, { x: 0.5, y: 0.5 }, { forceOrbit: true });
  expect(input.navigate({ type: "zoom", delta: 0.2 })).toBe(false);
  input.cancel();
  expect(input.navigate({ type: "zoom", delta: 0.2 })).toBe(true);
  expect(input.navigate({ type: "orbit", x: 0.1, y: 0.2 })).toBe(true);
  expect(zoomBy.mock.calls).toEqual([[0.2]]);
  expect(orbit.mock.calls).toEqual([[0.1, 0.2]]);
  expect(touch.mock.calls.map(([phase]) => phase)).toEqual(["begin", "end"]);
});

it("ends wheel orbit without ending a captured screen touch", () => {
  const onInteractionActive = vi.fn();
  const input = createPhoneInteraction({
    screenPoint: () => ({ x: 0.5, y: 0.5 }),
    touch: vi.fn(),
    orbit: vi.fn(),
    zoomBy: vi.fn(),
    onInteractionActive,
  });
  input.endWheel();
  expect(onInteractionActive).toHaveBeenCalledWith(false, "orbit");
  input.begin(1, { x: 0.5, y: 0.5 });
  onInteractionActive.mockClear();
  input.endWheel();
  expect(onInteractionActive).not.toHaveBeenCalled();
  input.end(1);
  expect(onInteractionActive).toHaveBeenCalledWith(false, "touch");
});

it("normalizes wheel units, distinguishes pinch, and bounds jumps from coarse scroll wheels", () => {
  const wheel = { width: 400, height: 800, deltaX: 16, deltaY: 32, deltaMode: 0, ctrlKey: false };
  expect(phoneWheelNavigation(wheel)).toEqual({ type: "orbit", x: -0.04, y: -0.04 });
  expect(phoneWheelNavigation({ ...wheel, deltaX: 1, deltaY: 2, deltaMode: 1 })).toEqual(
    phoneWheelNavigation(wheel),
  );
  expect(phoneWheelNavigation({ ...wheel, deltaX: 1, deltaY: 1, deltaMode: 2 })).toEqual({
    type: "orbit",
    x: -0.25,
    y: -0.25,
  });
  expect(phoneWheelNavigation({ ...wheel, ctrlKey: true })).toEqual({ type: "zoom", delta: -0.32 });
  expect(phoneWheelNavigation({ ...wheel, deltaY: -10000, ctrlKey: true })).toEqual({
    type: "zoom",
    delta: 1,
  });
  expect(phoneWheelNavigation({ ...wheel, width: 0 })).toBeNull();
  expect(phoneWheelNavigation({ ...wheel, deltaY: NaN })).toBeNull();
  expect(phoneWheelNavigation({ ...wheel, deltaMode: 9 })).toBeNull();
});

describe("finger input", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const fingers = () => {
    const touch = vi.fn();
    const orbit = vi.fn();
    const onInteractionActive = vi.fn();
    const input = createPhoneInteraction({
      screenPoint: (point) => ({ x: point.x * 2, y: point.y * 2 }),
      touch,
      orbit,
      zoomBy: vi.fn(),
      onInteractionActive,
    });
    return { input, touch, orbit, onInteractionActive };
  };
  const finger = { finger: true };

  it("taps the device once when a finger lifts before it holds or moves", () => {
    const { input, touch } = fingers();
    input.begin(1, { x: 0.25, y: 0.25 }, finger);
    vi.advanceTimersByTime(50);
    expect(touch).not.toHaveBeenCalled();
    input.move(1, { x: 0.252, y: 0.25 });
    input.end(1);
    vi.runAllTimers();
    expect(touch.mock.calls).toEqual([
      ["begin", { x: 0.5, y: 0.5 }],
      ["move", { x: 0.504, y: 0.5 }],
      ["end", { x: 0.504, y: 0.5 }],
    ]);
  });

  it("taps without a move when the finger lifts where it landed", () => {
    const { input, touch } = fingers();
    input.begin(1, { x: 0.25, y: 0.25 }, finger);
    input.move(1, { x: 0.25, y: 0.25 });
    input.end(1);
    expect(touch.mock.calls.map(([phase]) => phase)).toEqual(["begin", "end"]);
  });

  it("presses on hold and drags continuously once a finger moves past the slop", () => {
    const held = fingers();
    held.input.begin(1, { x: 0.25, y: 0.25 }, finger);
    vi.advanceTimersByTime(120);
    expect(held.touch.mock.calls).toEqual([["begin", { x: 0.5, y: 0.5 }]]);
    held.input.end(1);
    expect(held.touch.mock.calls.map(([phase]) => phase)).toEqual(["begin", "end"]);

    const dragged = fingers();
    dragged.input.begin(1, { x: 0.25, y: 0.25 }, finger);
    dragged.input.move(1, { x: 0.25, y: 0.3 });
    dragged.input.move(1, { x: 0.25, y: 0.35 });
    dragged.input.end(1);
    expect(dragged.touch.mock.calls).toEqual([
      ["begin", { x: 0.5, y: 0.5 }],
      ["move", { x: 0.5, y: 0.6 }],
      ["move", { x: 0.5, y: 0.7 }],
      ["end", { x: 0.5, y: 0.7 }],
    ]);
  });

  it("discards a cancelled finger that never reached the device, and ends one that did", () => {
    const pending = fingers();
    pending.input.begin(1, { x: 0.25, y: 0.25 }, finger);
    pending.input.cancel(1);
    vi.runAllTimers();
    expect(pending.touch).not.toHaveBeenCalled();

    const pressed = fingers();
    pressed.input.begin(1, { x: 0.25, y: 0.25 }, finger);
    vi.advanceTimersByTime(120);
    pressed.input.cancel(7);
    pressed.input.cancel(1);
    pressed.input.end(1);
    expect(pressed.touch.mock.calls.map(([phase]) => phase)).toEqual(["begin", "end"]);
  });

  it("turns the device by the moving midpoint of fingers that land together, without a tap", () => {
    const { input, touch, orbit, onInteractionActive } = fingers();
    input.begin(1, { x: 0.2, y: 0.5 }, finger);
    expect(input.begin(2, { x: 0.6, y: 0.5 }, finger)).toBe(true);
    input.move(1, { x: 0.3, y: 0.5 });
    input.move(2, { x: 0.7, y: 0.6 });
    input.end(1);
    input.move(2, { x: 0.8, y: 0.6 });
    expect(input.navigate({ type: "orbit", x: 0.1, y: 0 })).toBe(false);
    input.end(2);
    vi.runAllTimers();
    expect(touch).not.toHaveBeenCalled();
    const [x, y] = orbit.mock.calls.reduce(([sx, sy], [dx, dy]) => [sx + dx, sy + dy], [0, 0]);
    expect(x).toBeCloseTo(0.2);
    expect(y).toBeCloseTo(0.05);
    expect(onInteractionActive.mock.calls).toEqual([
      [true, "touch"],
      [false, "touch"],
      [true, "orbit"],
      [false, "orbit"],
    ]);
    expect(input.navigate({ type: "orbit", x: 0.1, y: 0 })).toBe(true);
  });

  it("ends a device touch once when a second finger arrives late", () => {
    const { input, touch, orbit } = fingers();
    input.begin(1, { x: 0.25, y: 0.25 }, finger);
    vi.advanceTimersByTime(200);
    input.begin(2, { x: 0.5, y: 0.25 }, finger);
    input.move(1, { x: 0.3, y: 0.25 });
    input.end(1);
    input.end(2);
    expect(touch.mock.calls.map(([phase]) => phase)).toEqual(["begin", "end"]);
    expect(orbit).toHaveBeenCalledOnce();
  });

  it("keeps mouse input immediate and never mixes it with fingers", () => {
    const { input, touch } = fingers();
    input.begin(1, { x: 0.25, y: 0.25 });
    expect(touch.mock.calls).toEqual([["begin", { x: 0.5, y: 0.5 }]]);
    expect(input.begin(2, { x: 0.3, y: 0.3 }, finger)).toBe(false);
    input.end(1);
    input.begin(3, { x: 0.25, y: 0.25 }, finger);
    expect(input.begin(4, { x: 0.3, y: 0.3 })).toBe(false);
  });
});
