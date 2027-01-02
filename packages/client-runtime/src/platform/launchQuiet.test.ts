import { describe, expect, it } from "vite-plus/test";

import { quietOrLeft, stayedUntilQuiet } from "./launchQuiet.ts";

function launch<A>(
  initial: string,
  until: (...args: Parameters<typeof quietOrLeft>) => Promise<A>,
) {
  let current = initial;
  const listeners = new Set<(state: string) => void>();
  const launchQuiet = Promise.withResolvers<void>();
  const wait = until(launchQuiet.promise, {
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
    const app = launch("active", quietOrLeft);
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
    const app = launch("active", quietOrLeft);
    app.moveTo("background");
    await app.wait;
    expect(app.listeners.size).toBe(0);
  });

  it("does not take an unknown state for an app that was left", async () => {
    const app = launch("unknown", quietOrLeft);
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
    await launch("background", quietOrLeft).wait;
  });
});

describe("stayedUntilQuiet", () => {
  it("is true for an app that stays on screen, also under a system sheet", async () => {
    const app = launch("active", stayedUntilQuiet);
    app.moveTo("inactive");
    app.moveTo("active");
    app.endLaunch();
    expect(await app.wait).toBe(true);
    expect(app.listeners.size).toBe(0);
  });

  it("is false once the app was left, also when the timer fires there or after a return", async () => {
    const left = launch("active", stayedUntilQuiet);
    left.moveTo("background");
    left.endLaunch();
    expect(await left.wait).toBe(false);
    expect(left.listeners.size).toBe(0);

    const returned = launch("active", stayedUntilQuiet);
    returned.moveTo("background");
    returned.moveTo("active");
    returned.endLaunch();
    expect(await returned.wait).toBe(false);

    const unseen = launch("background", stayedUntilQuiet);
    unseen.endLaunch();
    expect(await unseen.wait).toBe(false);
  });
});
