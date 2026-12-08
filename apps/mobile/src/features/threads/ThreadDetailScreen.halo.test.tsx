import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { openUsageLimitsQuickSheet } from "../usage/usageLimitsQuickSheet.halo";
import { useHaloUsageSheetListFreeze } from "./ThreadDetailScreen.halo";

const screenFocus = vi.hoisted(() => ({ focused: true }));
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
  useIsFocused: () => screenFocus.focused,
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
  screenFocus.focused = true;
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
  function Probe(_props: { focused: boolean }) {
    useHaloUsageSheetListFreeze(freeze as never);
    return null;
  }
  const render = (focused: boolean) => {
    screenFocus.focused = focused;
    act(() => root.render(<Probe focused={focused} />));
  };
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
