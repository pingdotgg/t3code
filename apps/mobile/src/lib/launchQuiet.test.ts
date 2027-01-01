import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { afterQuiet, quietOrLeft } from "./launchQuiet";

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

  it("does not wait in an app that is already in the background", async () => {
    await launch("background").wait;
  });
});

describe("afterQuiet", () => {
  it("starts a subscription only once the launch is quiet, and then follows it", () => {
    const registry = AtomRegistry.make();
    const quiet = Atom.make<AsyncResult.AsyncResult<void>>(AsyncResult.initial());
    const updates = Atom.make("first");
    let subscriptions = 0;
    const source = Atom.make((get) => {
      subscriptions += 1;
      return AsyncResult.success(get(updates));
    });
    const gated = afterQuiet(quiet, source);
    const release = registry.mount(gated);
    expect(AsyncResult.isInitial(registry.get(gated))).toBe(true);
    expect(subscriptions).toBe(0);

    registry.set(quiet, AsyncResult.success(undefined));
    expect(registry.get(gated)).toMatchObject({ _tag: "Success", value: "first" });
    expect(subscriptions).toBe(1);
    registry.set(updates, "second");
    expect(registry.get(gated)).toMatchObject({ value: "second" });
    release();
  });
});
