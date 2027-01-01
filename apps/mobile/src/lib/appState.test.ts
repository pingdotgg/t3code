import { describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  enabled: false,
  listeners: new Set<(enabled: boolean) => void>(),
}));

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: vi.fn() },
  AccessibilityInfo: {
    addEventListener: (_event: string, listener: (enabled: boolean) => void) => {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    },
    isReduceMotionEnabled: () => Promise.resolve(native.enabled),
  },
}));

import { readReduceMotionEnabled, subscribeReduceMotion } from "./appState";

describe("reduce motion store", () => {
  it("reads as reduced until the native seed lands", async () => {
    native.enabled = false;
    const unsubscribe = subscribeReduceMotion(() => undefined);
    expect(readReduceMotionEnabled()).toBe(true);
    await Promise.resolve();
    expect(readReduceMotionEnabled()).toBe(false);
    unsubscribe();
  });

  it("keeps the value current between observers without notifying again", async () => {
    // Seeded by the first test; a later observer starts from the known value.
    const onChange = vi.fn();
    subscribeReduceMotion(onChange)();
    expect(readReduceMotionEnabled()).toBe(false);

    // Changed while nobody listened: the native listener still reports it.
    for (const listener of native.listeners) listener(true);
    const unsubscribe = subscribeReduceMotion(onChange);
    expect(readReduceMotionEnabled()).toBe(true);
    await Promise.resolve();
    expect(onChange).not.toHaveBeenCalled();
    unsubscribe();
  });
});
