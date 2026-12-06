import { act, useLayoutEffect, type ReactNode, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ComposerAttachmentPopover } from "./ComposerAttachmentPopover";

const animations = vi.hoisted(() => ({
  close: undefined as ((result: { finished: boolean }) => void) | undefined,
}));

vi.mock("@react-navigation/native", async () => {
  const { useEffect } = await import("react");
  return { useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]) };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 20, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../lib/appState", () => ({ useReduceMotionEnabled: () => false }));
vi.mock("../../components/ui/OverlayPortal", () => ({
  OverlayPortal: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("react-native", () => {
  type ViewRef = RefObject<{ measureInWindow: (measure: (...values: number[]) => void) => void }>;
  const renderBox = (size: number[], ref?: ViewRef) => {
    if (ref) ref.current = { measureInWindow: (measure) => measure(...size) };
  };
  const subscription = () => ({ remove: () => {} });
  const Box = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    Animated: {
      Value: class {
        setValue() {}
        stopAnimation() {}
        interpolate() {}
      },
      View: Box,
      timing: (_progress: unknown, { toValue }: { toValue: number }) => ({
        start: (done?: typeof animations.close) => {
          if (toValue === 0) animations.close = done;
        },
      }),
    },
    Dimensions: { addEventListener: subscription },
    Easing: { in: () => {}, out: () => {} },
    Keyboard: { addListener: subscription },
    Pressable: ({
      children,
      ref,
      accessibilityLabel,
      onPress,
    }: {
      children: ReactNode;
      ref?: ViewRef;
      accessibilityLabel?: string;
      onPress: () => void;
    }) => (
      <button
        ref={() => renderBox([12, 460, 44, 44], ref)}
        aria-label={accessibilityLabel}
        onClick={onPress}
      >
        {children}
      </button>
    ),
    View: ({
      children,
      ref,
      onLayout,
    }: {
      children: ReactNode;
      ref?: ViewRef;
      onLayout?: () => void;
    }) => {
      useLayoutEffect(() => {
        renderBox([0, 0, 400, 700], ref);
        onLayout?.();
      }, []);
      return <div>{children}</div>;
    },
    ScrollView: Box,
  };
});

it("finishes closing and removes the attachment menu before launching a picker", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const container = document.createElement("div");
  const root = createRoot(container);
  const pick = vi.fn(async () => {});
  try {
    act(() =>
      root.render(
        <ComposerAttachmentPopover
          label="Add attachment"
          actions={[{ id: "photos", title: "Photos", icon: "photo", pick }]}
        >
          +
        </ComposerAttachmentPopover>,
      ),
    );
    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Add attachment"]')?.click(),
    );
    const photos = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Photos",
    );
    expect(photos).toBeDefined();
    act(() => photos?.click());
    expect(pick).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Photos");
    act(() => animations.close?.({ finished: true }));
    expect(container.textContent).not.toContain("Photos");
    expect(pick).not.toHaveBeenCalled();
    act(() => vi.advanceTimersToNextFrame());
    expect(pick).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
