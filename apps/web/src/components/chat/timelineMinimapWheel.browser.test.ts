import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../../test/render";
import { forwardWheelToTimeline } from "./timelineMinimapWheel";

function mountTimeline() {
  const timeline = document.createElement("div");
  timeline.style.cssText = "height: 200px; overflow-y: auto;";
  const content = document.createElement("div");
  content.style.height = "2000px";
  timeline.append(content);
  document.body.append(timeline);
  return Object.assign(timeline, { [Symbol.dispose]: () => timeline.remove() });
}

function wheel(deltaY: number, wheelDeltaY: number): WheelEvent {
  const init = { cancelable: true, deltaY, wheelDeltaY };
  return new WheelEvent("wheel", init);
}

describe("forwardWheelToTimeline", () => {
  it.each([["macOS", -360]])("scrolls %s trackpad deltas immediately", (_platform, wheelDeltaY) => {
    using timeline = mountTimeline();
    forwardWheelToTimeline(wheel(120, wheelDeltaY), timeline);
    expect(timeline.scrollTop).toBe(120);
  });

  it("glides mouse wheel notches and accumulates them", () => {
    using timeline = mountTimeline();
    using _timers = fakeTimers();
    forwardWheelToTimeline(wheel(100, -120), timeline);
    forwardWheelToTimeline(wheel(100, -120), timeline);
    expect(timeline.scrollTop).toBe(0);
    vi.advanceTimersByTime(75);
    expect(timeline.scrollTop).toBeGreaterThan(0);
    expect(timeline.scrollTop).toBeLessThan(200);
    vi.advanceTimersByTime(100);
    expect(timeline.scrollTop).toBe(200);
  });
});

it.each(["pointerdown", "keydown"])(
  "stops gliding on %s in the pop-out, not its opener",
  (type) => {
    using timeline = mountTimeline();
    using _timers = fakeTimers();
    const frame = document.body.appendChild(document.createElement("iframe"));
    try {
      frame.contentDocument!.body.append(timeline);
      forwardWheelToTimeline(wheel(100, -120), timeline);
      window.dispatchEvent(new Event(type));
      vi.advanceTimersByTime(60);
      const midway = timeline.scrollTop;
      expect(midway).toBeGreaterThan(0);
      timeline.dispatchEvent(new Event(type, { bubbles: true }));
      vi.advanceTimersByTime(180);
      expect(timeline.scrollTop).toBe(midway);
    } finally {
      frame.remove();
    }
  },
);
