import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { addScrollEndListener, isImeComposingEnter, yieldToMain } from "./modernWeb";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("isImeComposingEnter", () => {
  it("returns false for plain Enter and non-Enter keys", () => {
    expect(isImeComposingEnter({ key: "Enter" })).toBe(false);
    expect(isImeComposingEnter({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeComposingEnter({ key: "a", isComposing: true, keyCode: 229 })).toBe(false);
  });

  it("detects composition via isComposing, nativeEvent.isComposing, and Safari keyCode 229", () => {
    expect(isImeComposingEnter({ key: "Enter", isComposing: true })).toBe(true);
    expect(isImeComposingEnter({ key: "Enter", nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposingEnter({ key: "Enter", keyCode: 229 })).toBe(true);
    expect(isImeComposingEnter({ key: "Enter", nativeEvent: { keyCode: 229 } })).toBe(true);
  });
});

describe("yieldToMain", () => {
  it("resolves cleanly with fallback setTimeout when scheduler.yield is absent", async () => {
    const original = (globalThis as { scheduler?: unknown }).scheduler;
    Object.defineProperty(globalThis, "scheduler", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      await expect(yieldToMain()).resolves.toBeUndefined();
    } finally {
      Object.defineProperty(globalThis, "scheduler", {
        value: original,
        configurable: true,
        writable: true,
      });
    }
  });

  it("uses scheduler.yield when available", async () => {
    const yieldSpy = vi.fn(() => Promise.resolve());
    const original = (globalThis as { scheduler?: unknown }).scheduler;
    Object.defineProperty(globalThis, "scheduler", {
      value: { yield: yieldSpy },
      configurable: true,
      writable: true,
    });
    try {
      await yieldToMain();
      expect(yieldSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, "scheduler", {
        value: original,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe("addScrollEndListener", () => {
  it("falls back to debounced scroll listener when window.onscrollend is unavailable", () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    const calls = vi.fn();
    const unsubscribe = addScrollEndListener(target, calls, 100);

    target.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(60);
    target.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(60);
    expect(calls).not.toHaveBeenCalled();

    vi.advanceTimersByTime(40);
    expect(calls).toHaveBeenCalledTimes(1);

    unsubscribe();
    target.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(200);
    expect(calls).toHaveBeenCalledTimes(1);
  });
});
