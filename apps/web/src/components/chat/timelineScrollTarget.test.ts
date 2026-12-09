import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createUpwardScrollDetector, isTimelineScrollTarget } from "./timelineScrollTarget";

class ScrollElement extends EventTarget {
  readonly nodeType = 1;
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  overflowY = "visible";
  overscrollBehaviorY = "auto";

  constructor(readonly parentElement: ScrollElement | null = null) {
    super();
  }

  contains(target: ScrollElement): boolean {
    return (
      target === this || (target.parentElement !== null && this.contains(target.parentElement))
    );
  }
}

function targetsTimeline(
  target: EventTarget | null,
  timeline: ScrollElement,
  deltaY: number,
  wheel?: { deltaX: number; shiftKey: boolean },
) {
  return isTimelineScrollTarget(target, timeline as unknown as HTMLElement, deltaY, wheel);
}

function setup() {
  const timeline = Object.assign(new ScrollElement(), {
    overflowY: "auto",
    scrollHeight: 1500,
    clientHeight: 500,
    scrollTop: 1000,
  });
  const group = Object.assign(new ScrollElement(timeline), {
    overflowY: "auto",
    scrollHeight: 300,
    scrollTop: 80,
  });
  return { timeline, group, content: new ScrollElement(group) };
}

beforeEach(() => {
  vi.stubGlobal("Element", ScrollElement);
  vi.stubGlobal("Node", { ELEMENT_NODE: 1 });
  vi.stubGlobal("getComputedStyle", (element: ScrollElement) => element);
});
afterEach(() => vi.unstubAllGlobals());

describe("timeline scroll targets", () => {
  it.each([
    { deltaX: 5, deltaY: -30, shiftKey: false, targets: true },
    { deltaX: 80, deltaY: -30, shiftKey: false, targets: false },
    { deltaX: 0, deltaY: -30, shiftKey: true, targets: false },
  ])("leaves sideways wheel gestures out of the timeline: %j", ({ targets, ...wheel }) => {
    const { timeline } = setup();
    const table = new ScrollElement(timeline);
    expect(targetsTimeline(table, timeline, wheel.deltaY, wheel)).toBe(targets);
  });

  it.each([-30])("keeps a nested tool group's scroll out of the timeline: %i", (deltaY) => {
    const { timeline, group, content } = setup();
    expect(targetsTimeline(content, timeline, deltaY)).toBe(false);
    expect(targetsTimeline(group, timeline, deltaY)).toBe(false);
  });

  it.each([
    { scrollTop: 0, deltaY: -30 },
    { scrollTop: 200, deltaY: 30 },
    // Markup parsed in a thread pop-out, such as a highlighted code block, is made by that window.
    { scrollTop: 0, deltaY: -30, otherWindow: true },
  ])("allows chaining only past the matching edge: %j", ({ scrollTop, deltaY, otherWindow }) => {
    if (otherWindow) vi.stubGlobal("Element", class extends EventTarget {});
    const { timeline, group, content } = setup();
    group.scrollTop = scrollTop;
    expect(targetsTimeline(content, timeline, deltaY)).toBe(true);
    expect(targetsTimeline(content, timeline, -deltaY)).toBe(false);
  });
});

describe("timeline scroll follow opt-out", () => {
  it("detects iframe-only upward scrolling after following streaming content", () => {
    const scrolledUp = createUpwardScrollDetector({ top: 1000, height: 1500 });
    expect(scrolledUp({ top: 1000, height: 1800 })).toBe(false);
    expect(scrolledUp({ top: 1300, height: 1800 })).toBe(false);
    expect(scrolledUp({ top: 1200, height: 1700 })).toBe(false);

    // Sandboxed frames deliver no wheel or touch event to the parent timeline.
    expect(scrolledUp({ top: 1199.5, height: 1700 })).toBe(false);
    expect(scrolledUp({ top: 1199, height: 1700 })).toBe(false);
    expect(scrolledUp({ top: 1198.5, height: 1700 })).toBe(true);
  });
});
