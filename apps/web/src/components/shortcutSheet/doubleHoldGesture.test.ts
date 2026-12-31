import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createDoubleHoldGesture } from "./doubleHoldGesture";

describe("createDoubleHoldGesture", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    let open = false;
    let now = 1000;
    const gesture = createDoubleHoldGesture({
      modifier: "ctrlKey",
      onHold: () => (open = true),
      onRelease: () => {
        open = false;
      },
    });
    const event = (key: string) => ({
      key,
      code: key,
      repeat: false,
      timeStamp: now,
      metaKey: false,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
    });
    return {
      isOpen: () => open,
      wait: (ms: number) => {
        now += ms;
        vi.advanceTimersByTime(ms);
      },
      down: (key: string) => gesture.keyDown(event(key)),
      up: (key: string) => gesture.keyUp(event(key)),
    };
  }

  it("opens on tap then hold, and closes on release", () => {
    const keys = setup();
    keys.down("Control");
    keys.up("Control");
    keys.down("Control");
    keys.wait(250);
    expect(keys.isOpen()).toBe(true);
    keys.up("Control");
    expect(keys.isOpen()).toBe(false);
  });

  it("stays closed for a single hold and for shortcuts pressed in a row", () => {
    const keys = setup();
    keys.down("Control");
    keys.wait(1000);
    expect(keys.isOpen()).toBe(false);
    keys.down("c");
    keys.up("Control");
    keys.down("Control");
    keys.wait(1000);
    expect(keys.isOpen()).toBe(false);
  });
});
