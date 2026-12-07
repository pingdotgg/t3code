import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { NativeLayoutMetrics } from "../../lib/reserved-regions";
import { openUsageLimitsQuickSheet } from "../usage/usageLimitsQuickSheet.halo";
import {
  useHaloFocusedLayoutMetrics,
  useHaloUsageSheetListFreeze,
} from "./ThreadDetailScreen.halo";

const keyboard = vi.hoisted(() => ({
  visible: false,
  didShow: new Set<() => void>(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "26.0" },
  Keyboard: { dismiss: () => {} },
}));
vi.mock("expo-glass-effect", () => ({ isGlassEffectAPIAvailable: () => true }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { isVisible: () => keyboard.visible },
  KeyboardEvents: {
    addListener: (event: string, listener: () => void) => {
      if (event === "keyboardDidShow") keyboard.didShow.add(listener);
      return { remove: () => keyboard.didShow.delete(listener) };
    },
  },
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => {},
  useNavigation: () => ({}),
}));
vi.mock("../../lib/backHandler", () => ({ useHardwareBack: () => {} }));
vi.mock("../review/reviewState", () => ({ setReviewSelectedSectionId: () => {} }));
vi.mock("./live-activity-dots", () => ({ LiveAccentColorContext: () => null }));
vi.mock("./McpServerIconsContext", () => ({ McpServerIconsProvider: () => null }));
vi.mock("./model-preset-switcher", () => ({ modelAccentColor: () => undefined }));
vi.mock("./ThreadChangesPill", () => ({ ThreadChangesPill: () => null }));

const navigation = {
  getState: () => ({ index: 0, routes: [{ name: "Thread" }] }),
  navigate: () => {},
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  keyboard.visible = false;
  keyboard.didShow.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderFreeze() {
  const root = createRoot(document.createElement("div"));
  const freeze = { value: false, set: vi.fn((next: boolean) => void (freeze.value = next)) };
  function Probe({ focused }: { focused: boolean }) {
    useHaloUsageSheetListFreeze(freeze as never, focused);
    return null;
  }
  const render = (focused: boolean) => act(() => root.render(<Probe focused={focused} />));
  render(true);
  return {
    freeze,
    render,
    open: () => act(() => openUsageLimitsQuickSheet(navigation)),
    frame: () => act(() => vi.advanceTimersToNextFrame()),
    advance: (ms: number) => act(() => vi.advanceTimersByTime(ms)),
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

describe("useHaloUsageSheetListFreeze", () => {
  it("freezes on open and releases on the first frame back when the keyboard was closed", () => {
    using screen = renderFreeze();
    screen.open();
    expect(screen.freeze.value).toBe(true);

    screen.render(false);
    screen.advance(5_000);
    expect(screen.freeze.value).toBe(true);

    screen.render(true);
    expect(screen.freeze.value).toBe(true);
    screen.frame();
    expect(screen.freeze.value).toBe(false);
  });

  it("holds the freeze until the keyboard is back", () => {
    using screen = renderFreeze();
    keyboard.visible = true;
    screen.open();
    screen.render(false);
    keyboard.visible = false;
    screen.render(true);
    screen.frame();
    expect(screen.freeze.value).toBe(true);

    keyboard.visible = true;
    act(() => keyboard.didShow.forEach((listener) => listener()));
    expect(screen.freeze.value).toBe(false);
    expect(keyboard.didShow.size).toBe(0);
  });

  it("releases on the next frame when the keyboard already returned before refocus", () => {
    using screen = renderFreeze();
    keyboard.visible = true;
    screen.open();
    screen.render(false);
    screen.render(true);
    expect(screen.freeze.value).toBe(true);
    screen.frame();
    expect(screen.freeze.value).toBe(false);
    expect(keyboard.didShow.size).toBe(0);
  });

  it("releases after a short wait when the keyboard does not come back", () => {
    using screen = renderFreeze();
    keyboard.visible = true;
    screen.open();
    screen.render(false);
    keyboard.visible = false;
    screen.render(true);
    screen.advance(499);
    expect(screen.freeze.value).toBe(true);
    screen.advance(1);
    expect(screen.freeze.value).toBe(false);
    expect(keyboard.didShow.size).toBe(0);
  });

  it("releases when the sheet never takes focus", () => {
    using screen = renderFreeze();
    screen.open();
    screen.advance(799);
    expect(screen.freeze.value).toBe(true);
    screen.advance(1);
    expect(screen.freeze.value).toBe(false);
  });

  it("ignores the signal while another screen covers the thread", () => {
    using screen = renderFreeze();
    screen.render(false);
    screen.open();
    expect(screen.freeze.set).not.toHaveBeenCalled();
  });

  it("releases a held freeze on unmount", () => {
    const screen = renderFreeze();
    screen.open();
    screen.render(false);
    screen[Symbol.dispose]();
    expect(screen.freeze.value).toBe(false);
  });
});

function metrics(overrides: Partial<NativeLayoutMetrics> = {}): NativeLayoutMetrics {
  return {
    width: 390,
    height: 844,
    horizontalSizeClass: "compact",
    verticalBarEdge: "none",
    safeArea: { top: 47, bottom: 34, left: 0, right: 0 },
    reservedRegions: [],
    ...overrides,
  };
}

function renderMetrics() {
  const root = createRoot(document.createElement("div"));
  let current!: ReturnType<typeof useHaloFocusedLayoutMetrics>;
  let renders = 0;
  function Probe({ focused }: { focused: boolean }) {
    const value = useHaloFocusedLayoutMetrics(focused);
    renders += 1;
    useLayoutEffect(() => {
      current = value;
    });
    return null;
  }
  const render = (focused: boolean) => act(() => root.render(<Probe focused={focused} />));
  render(true);
  return {
    render,
    report: (next: NativeLayoutMetrics) => act(() => current[1](next)),
    get metrics() {
      return current[0];
    },
    get renders() {
      return renders;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

describe("useHaloFocusedLayoutMetrics", () => {
  it("commits metrics while focused and skips equal reports", () => {
    using screen = renderMetrics();
    screen.report(metrics());
    expect(screen.metrics).toEqual(metrics());
    const renders = screen.renders;
    screen.report(metrics());
    expect(screen.renders).toBe(renders);
  });

  it("holds metrics while covered and skips a refocus that changed nothing", () => {
    using screen = renderMetrics();
    const original = metrics();
    screen.report(original);
    screen.render(false);
    const renders = screen.renders;
    screen.report(metrics({ safeArea: { top: 0, bottom: 0, left: 0, right: 0 } }));
    expect(screen.renders).toBe(renders);
    expect(screen.metrics).toBe(original);

    screen.report(metrics());
    screen.render(true);
    expect(screen.metrics).toBe(original);
    expect(screen.renders).toBe(renders + 1);
  });

  it("applies metrics that changed while covered on refocus", () => {
    using screen = renderMetrics();
    screen.report(metrics());
    screen.render(false);
    const rotated = metrics({ width: 844, height: 390 });
    screen.report(rotated);
    expect(screen.metrics).toEqual(metrics());
    screen.render(true);
    expect(screen.metrics).toBe(rotated);
  });

  it("parks transient metrics immediately when the usage sheet starts opening before blur", () => {
    using screen = renderMetrics();
    const original = metrics();
    screen.report(original);
    act(() => openUsageLimitsQuickSheet(navigation));
    screen.report(metrics({ safeArea: { top: 0, bottom: 0, left: 0, right: 0 } }));
    expect(screen.metrics).toBe(original);

    screen.render(false);
    screen.report(metrics());
    screen.render(true);
    expect(screen.metrics).toBe(original);
  });
});
