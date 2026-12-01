import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  state: "active",
  listeners: new Map<string, Set<(state: string) => void>>(),
  releaseIdleAtoms: vi.fn(() => 0),
  clearImageMemory: vi.fn(() => Promise.resolve(true)),
  collectUiRuntime: vi.fn(),
  emit(event: string, state?: string) {
    if (state !== undefined) native.state = state;
    for (const listener of native.listeners.get(event) ?? []) listener(native.state);
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    get currentState() {
      return native.state;
    },
    addEventListener: (event: string, listener: (state: string) => void) => {
      const listeners = native.listeners.get(event) ?? new Set();
      listeners.add(listener);
      native.listeners.set(event, listeners);
      return { remove: () => listeners.delete(listener) };
    },
  },
}));
vi.mock("react-native-worklets", () => ({ scheduleOnUI: native.collectUiRuntime }));
vi.mock("expo-image", () => ({
  Image: { clearMemoryCache: native.clearImageMemory, configureCache: vi.fn() },
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  releaseIdleAtoms: native.releaseIdleAtoms,
}));
vi.mock("../features/files/source-file-document", () => ({
  trimSourceFileDocumentCache: vi.fn(),
}));
vi.mock("../features/review/reviewState", () => ({ trimReviewParsedDiffCache: vi.fn() }));
vi.mock("../state/atom-registry", () => ({ appAtomRegistry: {} }));

import { installMemoryShed } from "./memoryShed";

describe("installMemoryShed", () => {
  let dispose: () => void;
  let now = Date.UTC(2026, 0, 1);
  beforeEach(() => {
    vi.useFakeTimers();
    native.state = "active";
    native.releaseIdleAtoms.mockClear();
    native.clearImageMemory.mockClear();
    native.collectUiRuntime.mockClear();
    // Each case starts past the previous case's burst window.
    now += 3_600_000;
    vi.setSystemTime(now);
    dispose = installMemoryShed();
  });
  afterEach(() => {
    dispose();
    vi.useRealTimers();
  });

  it("keeps everything through a quick app switch", () => {
    native.emit("change", "background");
    vi.advanceTimersByTime(5_000);
    native.emit("change", "active");
    vi.advanceTimersByTime(60_000);
    expect(native.releaseIdleAtoms).not.toHaveBeenCalled();
  });

  it("sheds once the app stays in the background past the grace period", () => {
    native.emit("change", "background");
    vi.advanceTimersByTime(8_000);
    expect(native.releaseIdleAtoms).toHaveBeenCalledTimes(1);
    expect(native.clearImageMemory).toHaveBeenCalledTimes(1);
  });

  it("skips a timer that fires late, after the process was frozen", () => {
    native.emit("change", "background");
    vi.setSystemTime(now + 60_000);
    vi.advanceTimersByTime(8_000);
    expect(native.releaseIdleAtoms).not.toHaveBeenCalled();
  });

  it("keeps images on a foreground memory warning", () => {
    native.emit("memoryWarning");
    expect(native.releaseIdleAtoms).toHaveBeenCalledTimes(1);
    expect(native.collectUiRuntime).toHaveBeenCalledTimes(1);
    expect(native.clearImageMemory).not.toHaveBeenCalled();
  });

  it("sheds everything at once on a background memory warning, once per burst", () => {
    native.emit("change", "background");
    native.emit("memoryWarning");
    native.emit("memoryWarning");
    vi.advanceTimersByTime(8_000);
    expect(native.releaseIdleAtoms).toHaveBeenCalledTimes(1);
    expect(native.clearImageMemory).toHaveBeenCalledTimes(1);
  });

  it("keeps the background timer when a warning falls in a foreground shed's burst", () => {
    native.emit("memoryWarning");
    native.emit("change", "background");
    native.emit("memoryWarning");
    vi.advanceTimersByTime(8_000);
    expect(native.releaseIdleAtoms).toHaveBeenCalledTimes(2);
    expect(native.clearImageMemory).toHaveBeenCalledTimes(1);
  });
});
