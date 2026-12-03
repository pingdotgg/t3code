import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  connectHomeFirstPaintSignal,
  isHomeFirstPaintReady,
  markHomeFirstPaintReady,
  resetHomeFirstPaintGateForTests,
  scheduleHomeFirstPaintReady,
  subscribeHomeFirstPaintReady,
} from "./home-first-paint-gate";

afterEach(() => {
  resetHomeFirstPaintGateForTests();
  vi.useRealTimers();
});

describe("home-first-paint-gate", () => {
  it("starts false and flips true on the next idle frame after scheduleHomeFirstPaintReady", () => {
    vi.useFakeTimers();
    const listener = vi.fn();
    const unsubscribe = subscribeHomeFirstPaintReady(listener);
    try {
      expect(isHomeFirstPaintReady()).toBe(false);

      scheduleHomeFirstPaintReady();
      scheduleHomeFirstPaintReady();
      expect(isHomeFirstPaintReady()).toBe(false);

      vi.runAllTimers();
      expect(isHomeFirstPaintReady()).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);

      markHomeFirstPaintReady();
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it("integrates with an external readiness signal via connectHomeFirstPaintSignal", () => {
    let externalReady = false;
    const externalListeners = new Set<() => void>();
    const unsubscribeSignal = connectHomeFirstPaintSignal({
      getSnapshot: () => externalReady,
      subscribe: (listener) => {
        externalListeners.add(listener);
        return () => externalListeners.delete(listener);
      },
    });
    expect(isHomeFirstPaintReady()).toBe(false);
    expect(externalListeners.size).toBe(1);

    externalReady = true;
    for (const listener of externalListeners) listener();
    expect(isHomeFirstPaintReady()).toBe(true);
    expect(externalListeners.size).toBe(0);
    unsubscribeSignal();
  });

  it("flips immediately when connecting to an already-ready external signal", () => {
    const subscribe = vi.fn(() => () => {});
    connectHomeFirstPaintSignal({
      getSnapshot: () => true,
      subscribe,
    });
    expect(isHomeFirstPaintReady()).toBe(true);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("defers opening until the next idle frame when connected with mode: 'idle'", () => {
    vi.useFakeTimers();
    let externalReady = false;
    const externalListeners = new Set<() => void>();
    const unsubscribeSignal = connectHomeFirstPaintSignal({
      getSnapshot: () => externalReady,
      subscribe: (listener) => {
        externalListeners.add(listener);
        return () => externalListeners.delete(listener);
      },
      mode: "idle",
    });

    externalReady = true;
    for (const listener of externalListeners) listener();
    expect(isHomeFirstPaintReady()).toBe(false);

    vi.runAllTimers();
    expect(isHomeFirstPaintReady()).toBe(true);
    unsubscribeSignal();
  });
});
