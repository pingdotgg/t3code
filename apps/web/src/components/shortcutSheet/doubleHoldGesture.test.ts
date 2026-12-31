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
    let state: "closed" | "held" | "kept" = "closed";
    let now = 1000;
    const gesture = createDoubleHoldGesture({
      modifier: "ctrlKey",
      onHold: () => {
        state = "held";
        return true;
      },
      onRelease: () => {
        state = "kept";
      },
      onCancel: () => {
        state = "closed";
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
      state: () => state,
      wait: (ms: number) => {
        now += ms;
        vi.advanceTimersByTime(ms);
      },
      down: (key: string) => gesture.keyDown(event(key)),
      up: (key: string) => gesture.keyUp(event(key)),
    };
  }

  it("opens on tap then hold, stays on release, and closes when a shortcut is pressed", () => {
    const keys = setup();
    const tapThenPress = () => {
      keys.down("Control");
      keys.up("Control");
      keys.down("Control");
    };
    tapThenPress();
    keys.wait(300);
    expect(keys.state()).toBe("closed");
    keys.wait(150);
    expect(keys.state()).toBe("held");
    keys.up("Control");
    expect(keys.state()).toBe("kept");

    keys.wait(1000);
    tapThenPress();
    keys.wait(450);
    keys.down("b");
    expect(keys.state()).toBe("closed");
    keys.up("Control");
    expect(keys.state()).toBe("closed");
  });

  it("stays closed for a single hold and for shortcuts pressed in a row", () => {
    const keys = setup();
    keys.down("Control");
    keys.wait(1000);
    expect(keys.state()).toBe("closed");
    keys.down("c");
    keys.up("Control");
    keys.down("Control");
    keys.wait(1000);
    expect(keys.state()).toBe("closed");
  });
});
