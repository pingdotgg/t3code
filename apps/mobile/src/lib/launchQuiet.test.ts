import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { launchQuiet } from "./launchQuiet";

function launch(initial: string) {
  let current = initial;
  const listeners = new Set<(state: string) => void>();
  const settled = Promise.withResolvers<void>();
  let quiet = false;
  void launchQuiet(settled.promise, {
    current: () => current,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }).then(() => {
    quiet = true;
  });
  return {
    listeners,
    drawFirstFrame: settled.resolve,
    isQuiet: () => quiet,
    moveTo: (state: string) => {
      current = state;
      for (const listener of listeners) listener(state);
    },
  };
}

describe("launchQuiet", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("waits past the first frame, also when the launch starts out in the background", async () => {
    const app = launch("background");
    app.moveTo("active");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(app.isQuiet()).toBe(false);
    app.drawFirstFrame();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(app.isQuiet()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(app.isQuiet()).toBe(true);
    expect(app.listeners.size).toBe(0);
  });

  it("ends at once when the app is left, and for a launch that stays in the background", async () => {
    const left = launch("active");
    left.moveTo("background");
    await vi.advanceTimersByTimeAsync(0);
    expect(left.isQuiet()).toBe(true);

    const hidden = launch("background");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hidden.isQuiet()).toBe(true);
  });
});
