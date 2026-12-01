import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  state: "active",
  listeners: new Map<string, Set<(state: string) => void>>(),
  releaseIdleAtoms: vi.fn(() => 0),
  clearImageMemory: vi.fn(() => Promise.resolve(true)),
  emit(event: string, state?: string) {
    if (state !== undefined) native.state = state;
    for (const listener of native.listeners.get(event) ?? []) listener(native.state);
  },
}));

vi.mock("react-native", () => ({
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
vi.mock("react-native-worklets", () => ({ scheduleOnUI: vi.fn() }));
vi.mock("expo-image", () => ({ Image: { clearMemoryCache: native.clearImageMemory } }));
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
  beforeEach(() => {
    vi.useFakeTimers();
    native.state = "active";
    native.releaseIdleAtoms.mockClear();
    native.clearImageMemory.mockClear();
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
    vi.setSystemTime(Date.now() + 60_000);
    vi.advanceTimersByTime(8_000);
    expect(native.releaseIdleAtoms).not.toHaveBeenCalled();
  });
});
