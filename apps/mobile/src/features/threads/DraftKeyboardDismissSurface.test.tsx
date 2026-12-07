import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const captured = vi.hoisted(() => ({
  scrollProps: null as Record<string, unknown> | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollView: (props: Record<string, unknown>) => {
    captured.scrollProps = props;
    return <div data-testid="draft-dismiss-scroll" />;
  },
}));

import {
  DraftKeyboardDismissSurface,
  shouldDismissKeyboardOnScrollEndDrag,
} from "./DraftKeyboardDismissSurface";

it("configures interactive vertical bounce dismissal and handles downward swipes", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onDismissKeyboard = vi.fn();

  try {
    act(() => root.render(<DraftKeyboardDismissSurface onDismissKeyboard={onDismissKeyboard} />));

    expect(captured.scrollProps?.alwaysBounceVertical).toBe(true);
    expect(captured.scrollProps?.keyboardDismissMode).toBe("interactive");
    expect(captured.scrollProps?.keyboardShouldPersistTaps).toBe("handled");

    const onScrollEndDrag = captured.scrollProps?.onScrollEndDrag as
      | ((event: {
          nativeEvent: { contentOffset: { y: number }; velocity?: { y: number } };
        }) => void)
      | undefined;
    expect(onScrollEndDrag).toBeTypeOf("function");

    // Cancelling back upward should not force-dismiss.
    onScrollEndDrag?.({ nativeEvent: { contentOffset: { y: -32 }, velocity: { y: 0.4 } } });
    expect(onDismissKeyboard).not.toHaveBeenCalled();

    // Small drag below threshold should not dismiss.
    onScrollEndDrag?.({ nativeEvent: { contentOffset: { y: -10 }, velocity: { y: -0.2 } } });
    expect(onDismissKeyboard).not.toHaveBeenCalled();

    // Downward pull past threshold dismisses the keyboard.
    onScrollEndDrag?.({ nativeEvent: { contentOffset: { y: -36 }, velocity: { y: -0.3 } } });
    expect(onDismissKeyboard).toHaveBeenCalledTimes(1);

    // Tapping empty space dismisses the keyboard; dragging horizontally does not trigger tap dismissal.
    const onTouchStart = captured.scrollProps?.onTouchStart as (event: unknown) => void;
    const onTouchMove = captured.scrollProps?.onTouchMove as (event: unknown) => void;
    const onTouchEnd = captured.scrollProps?.onTouchEnd as () => void;

    onTouchStart({ nativeEvent: { pageX: 100, pageY: 200 } });
    onTouchMove({ nativeEvent: { pageX: 130, pageY: 200 } });
    onTouchEnd();
    expect(onDismissKeyboard).toHaveBeenCalledTimes(1);

    onTouchStart({ nativeEvent: { pageX: 100, pageY: 200 } });
    onTouchEnd();
    expect(onDismissKeyboard).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("evaluates scroll-end drag dismissal thresholds", () => {
  expect(shouldDismissKeyboardOnScrollEndDrag({ contentOffsetY: -24, velocityY: 0 })).toBe(true);
  expect(shouldDismissKeyboardOnScrollEndDrag({ contentOffsetY: -23, velocityY: -1 })).toBe(false);
  expect(shouldDismissKeyboardOnScrollEndDrag({ contentOffsetY: -40, velocityY: 0.1 })).toBe(false);
});
