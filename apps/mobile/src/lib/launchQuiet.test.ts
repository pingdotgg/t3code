import { describe, expect, it } from "vite-plus/test";

import { quietOrLeft } from "./launchQuiet";

function launch(initial: string) {
  let current = initial;
  const listeners = new Set<(state: string) => void>();
  const launchQuiet = Promise.withResolvers<void>();
  const wait = quietOrLeft(launchQuiet.promise, {
    current: () => current,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    wait,
    listeners,
    endLaunch: launchQuiet.resolve,
    moveTo: (state: string) => {
      current = state;
      for (const listener of listeners) listener(state);
    },
  };
}

describe("quietOrLeft", () => {
  it("waits for the launch through an app that stays on screen", async () => {
    const app = launch("active");
    let ended = false;
    void app.wait.then(() => {
      ended = true;
    });
    app.moveTo("inactive");
    await Promise.resolve();
    expect(ended).toBe(false);
    app.endLaunch();
    await app.wait;
    expect(app.listeners.size).toBe(0);
  });

  // The launch never ends in these, as with Android's timers in the background.
  it("ends when the app is left", async () => {
    const app = launch("active");
    app.moveTo("background");
    await app.wait;
    expect(app.listeners.size).toBe(0);
  });

  it("does not take an unknown state for an app that was left", async () => {
    const app = launch("unknown");
    let ended = false;
    void app.wait.then(() => {
      ended = true;
    });
    app.moveTo("active");
    await Promise.resolve();
    expect(ended).toBe(false);
    app.moveTo("background");
    await app.wait;
    expect(app.listeners.size).toBe(0);
  });

  it("does not wait in an app that is already in the background", async () => {
    await launch("background").wait;
  });
});
