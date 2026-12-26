import { describe, expect, it, vi } from "vite-plus/test";
import { CANVAS_MOTION_SCRIPT } from "./canvasMotion.ts";

function motionHarness() {
  const parent = {};
  const schedule = vi.fn();
  const frame = vi.fn();
  const animation = { playState: "running", pause: vi.fn(), play: vi.fn() };
  const win = {
    requestAnimationFrame: frame,
    cancelAnimationFrame: vi.fn(),
    addEventListener: vi.fn(),
  };
  const doc = {
    createElement: () => ({ setAttribute: vi.fn(), remove: vi.fn() }),
    documentElement: { appendChild: vi.fn() },
    addEventListener: vi.fn(),
    getAnimations: () => [animation],
    querySelectorAll: () => [],
  };
  new Function("window", "document", "parent", "setTimeout", "clearTimeout", CANVAS_MOTION_SCRIPT)(
    win,
    doc,
    parent,
    schedule,
    vi.fn(),
  );
  const dispatch = win.addEventListener.mock.calls[0]![1];
  const pause = (on: boolean, source = parent) =>
    dispatch({ source, data: { source: "t3-canvas-host", type: "freeze", on } });
  return { win, schedule, frame, animation, pause };
}

describe("Canvas playback", () => {
  it("only accepts its parent and lets the initial paint settle before pausing", () => {
    const { pause, animation, schedule } = motionHarness();
    pause(true, {});
    expect(schedule).not.toHaveBeenCalled();
    pause(true);
    expect(animation.pause).not.toHaveBeenCalled();
    schedule.mock.calls[0]![0]();
    expect(animation.pause).toHaveBeenCalledTimes(1);
    pause(false);
    expect(animation.play).toHaveBeenCalledTimes(1);
  });
  it("holds callbacks until play and respects cancellation and rapid reselection", () => {
    const { pause, frame, win } = motionHarness();
    pause(false);
    pause(true);
    const tick = vi.fn();
    const cancel = win.requestAnimationFrame(tick);
    win.cancelAnimationFrame(cancel);
    win.requestAnimationFrame(tick);
    expect(frame).not.toHaveBeenCalled();
    pause(false);
    expect(frame).toHaveBeenCalledTimes(1);
    pause(true);
    frame.mock.calls[0]![0](42);
    expect(tick).not.toHaveBeenCalled();
    pause(false);
    frame.mock.calls[1]![0](55);
    expect(tick).toHaveBeenCalledExactlyOnceWith(55);
  });
});

it("bounds queued callbacks from timers during a long pause", () => {
  const { pause, win, frame } = motionHarness();
  pause(false);
  pause(true);
  const latest = vi.fn();
  for (let i = 0; i < 10000; i++) win.requestAnimationFrame(() => {});
  win.requestAnimationFrame(latest);
  expect(frame).not.toHaveBeenCalled();
  pause(false);
  expect(frame.mock.calls.length).toBeLessThanOrEqual(64);
  for (const [callback] of frame.mock.calls) callback(42);
  expect(latest).toHaveBeenCalledExactlyOnceWith(42);
});
