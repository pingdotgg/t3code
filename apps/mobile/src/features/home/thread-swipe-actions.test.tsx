import { act } from "react";
import { createRoot } from "react-dom/client";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("gt-react-native", () => ({ msg: (text: string) => text, useMessages: () => String }));
vi.mock("expo-haptics", () => ({}));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("react-native-gesture-handler/ReanimatedSwipeable", () => ({ default: () => null }));
vi.mock("react-native-reanimated", () => ({
  default: {},
  Easing: { bezier: () => null, out: () => null, in: () => null, cubic: null },
  ReduceMotion: {},
  Extrapolation: {},
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../components/ui/Menu", () => ({ Menu: () => null }));
vi.mock("../settings/appearance/useScaledTextRole", () => ({ useScaledTextRole: () => null }));
vi.mock("./thread-dismissal", () => ({ registerThreadDismissal: () => () => {} }));

import { isListScrolling } from "../../lib/list-scroll-activity";
import { useSwipeableScrollGate } from "./thread-swipe-actions";

const scrolledTo = (y: number) =>
  ({ nativeEvent: { contentOffset: { x: 0, y } } }) as NativeSyntheticEvent<NativeScrollEvent>;

function renderGate() {
  let latest: ReturnType<typeof useSwipeableScrollGate>;
  function Probe() {
    latest = useSwipeableScrollGate();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  return {
    get handlers() {
      return latest.scrollGateHandlers;
    },
    get swipeEnabled() {
      return latest.swipeEnabled;
    },
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
  vi.useRealTimers();
});

it("a drag Android cancels without reporting its end stops counting as scrolling", () => {
  using gate = renderGate();
  act(() => gate.handlers.onScrollBeginDrag(scrolledTo(0)));
  act(() => gate.handlers.onScroll(scrolledTo(40)));
  expect(isListScrolling()).toBe(true);
  expect(gate.swipeEnabled).toBe(false);

  act(() => vi.runOnlyPendingTimers());
  expect(isListScrolling()).toBe(false);
  expect(gate.swipeEnabled).toBe(true);
});

it("a drag that rests and moves on counts as scrolling again until the finger lifts", () => {
  using gate = renderGate();
  act(() => gate.handlers.onScrollBeginDrag(scrolledTo(0)));
  act(() => vi.runOnlyPendingTimers());
  expect(isListScrolling()).toBe(false);

  act(() => gate.handlers.onScroll(scrolledTo(40)));
  expect(isListScrolling()).toBe(true);

  act(() => gate.handlers.onScrollEndDrag());
  act(() => vi.runOnlyPendingTimers());
  expect(isListScrolling()).toBe(false);
  act(() => gate.handlers.onScroll(scrolledTo(80)));
  expect(isListScrolling()).toBe(false);
});
