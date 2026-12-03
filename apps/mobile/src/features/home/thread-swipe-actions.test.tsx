import { act, useEffect, useImperativeHandle, useLayoutEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const reanimatedSpies = vi.hoisted(() => ({
  animatedViewActiveCount: 0,
  useSharedValue: vi.fn((initial: unknown) => ({
    value: initial,
    set(next: unknown) {
      this.value = next;
    },
  })),
  useAnimatedStyle: vi.fn(() => ({})),
  cancelAnimation: vi.fn(),
  withTiming: vi.fn(
    (toValue: unknown, _config?: unknown, callback?: (finished: boolean) => void) => {
      callback?.(true);
      return toValue;
    },
  ),
  runOnUI: vi.fn(
    (fn: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) =>
        fn(...args),
  ),
  runOnJS: vi.fn(
    (fn: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) =>
        fn(...args),
  ),
}));

const swipeableHarness = vi.hoisted(() => ({
  reset: vi.fn(),
  close: vi.fn(),
  lastProps: null as Record<string, unknown> | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: (props: { children?: ReactNode }) => <>{props.children}</>,
  View: (props: { children?: ReactNode }) => <>{props.children}</>,
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));

vi.mock("react-native-gesture-handler/ReanimatedSwipeable", () => ({
  default: function MockReanimatedSwipeable(props: {
    ref?: React.Ref<{ reset: () => void; close: () => void }>;
    children?: ReactNode;
    renderRightActions?: (
      progress: { value: number },
      translation: { value: number; set: (v: number) => void },
      methods: { reset: () => void; close: () => void },
    ) => ReactNode;
  }) {
    swipeableHarness.lastProps = props as unknown as Record<string, unknown>;
    const methods = { reset: swipeableHarness.reset, close: swipeableHarness.close };
    useImperativeHandle(props.ref, () => methods);
    const translation = {
      value: 0,
      set(next: number) {
        this.value = next;
      },
    };
    return (
      <>
        {props.children}
        {props.renderRightActions?.({ value: 0 }, translation, methods)}
      </>
    );
  },
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: function MockAnimatedView(props: { children?: ReactNode; ref?: React.Ref<unknown> }) {
      const refProp = props.ref;
      useLayoutEffect(() => {
        reanimatedSpies.animatedViewActiveCount += 1;
        const cleanup = typeof refProp === "function" ? refProp({}) : undefined;
        return () => {
          reanimatedSpies.animatedViewActiveCount -= 1;
          if (typeof cleanup === "function") cleanup();
        };
      }, [refProp]);
      return <>{props.children}</>;
    },
  },
  cancelAnimation: reanimatedSpies.cancelAnimation,
  Easing: { cubic: (x: number) => x, out: (fn: (x: number) => number) => fn },
  Extrapolation: { CLAMP: "clamp" },
  ReduceMotion: { System: "system" },
  interpolate: () => 0,
  runOnJS: reanimatedSpies.runOnJS,
  runOnUI: reanimatedSpies.runOnUI,
  useAnimatedReaction: vi.fn(),
  useAnimatedStyle: reanimatedSpies.useAnimatedStyle,
  useSharedValue: reanimatedSpies.useSharedValue,
  withTiming: reanimatedSpies.withTiming,
}));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Medium: "medium" },
  impactAsync: vi.fn(),
}));

vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return {
    ...gt,
    useMessages: () => gt.mFallback,
  };
});

vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({ lineHeight: 14 }),
}));

import { withThreadDismissal } from "./thread-dismissal";
import { ThreadSwipeable } from "./thread-swipe-actions";

function mountTestRoot() {
  const doc = { nodeType: 9, addEventListener() {}, removeEventListener() {} };
  const container = {
    nodeType: 1,
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: EventTarget });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container as unknown as HTMLElement);
  return {
    root,
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

describe("ThreadSwipeable", () => {
  it("allocates zero Reanimated shared values or animated styles at mount and keeps children mounted across dormant/active and swipe-slide transitions", async () => {
    using mounted = mountTestRoot();
    reanimatedSpies.animatedViewActiveCount = 0;
    reanimatedSpies.useSharedValue.mockClear();
    reanimatedSpies.useAnimatedStyle.mockClear();

    let childMounts = 0;
    let childUnmounts = 0;
    function RowChild() {
      useEffect(() => {
        childMounts += 1;
        return () => {
          childUnmounts += 1;
        };
      }, []);
      return null;
    }

    const baseProps = {
      backgroundColor: "#000",
      fullSwipeWidth: 360,
      listAnimatesLayout: true,
      onDelete: vi.fn(),
      primaryAction: {
        accessibilityLabel: "Archive",
        icon: "archivebox" as const,
        label: "Archive",
        onPress: vi.fn(),
      },
      secondaryAction: null,
      threadKey: "env-1:thread-1",
      threadTitle: "Test thread",
    };

    // Mount dormant (Frame 1).
    await act(async () => {
      mounted.root.render(
        <ThreadSwipeable {...baseProps} dormant>
          {() => <RowChild />}
        </ThreadSwipeable>,
      );
    });

    expect(reanimatedSpies.useSharedValue).not.toHaveBeenCalled();
    expect(reanimatedSpies.useAnimatedStyle).not.toHaveBeenCalled();
    expect(reanimatedSpies.animatedViewActiveCount).toBe(0);
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);

    // Transition dormant -> active: still zero shared values and child never remounts.
    await act(async () => {
      mounted.root.render(
        <ThreadSwipeable {...baseProps} dormant={false}>
          {() => <RowChild />}
        </ThreadSwipeable>,
      );
    });

    expect(reanimatedSpies.useSharedValue).not.toHaveBeenCalled();
    expect(reanimatedSpies.useAnimatedStyle).not.toHaveBeenCalled();
    expect(reanimatedSpies.animatedViewActiveCount).toBe(0);
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);

    // Open swipe actions -> SwipeActionSlot mounts and registers active slot; child stays mounted.
    const onWillOpen = swipeableHarness.lastProps?.onSwipeableWillOpen as (() => void) | undefined;
    await act(async () => {
      onWillOpen?.();
    });
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);

    // Trigger swipe-slide dismissal via withThreadDismissal: child still NEVER remounts.
    let actionRan = false;
    await act(async () => {
      await withThreadDismissal(
        "env-1:thread-1",
        async () => {
          actionRan = true;
          return true;
        },
        (ok) => ok,
      );
    });
    expect(actionRan).toBe(true);
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);
  });

  it("animates programmatic fallback dismissal when row is not swiped open and restores on failure", async () => {
    using mounted = mountTestRoot();
    reanimatedSpies.animatedViewActiveCount = 0;
    reanimatedSpies.useSharedValue.mockClear();
    reanimatedSpies.useAnimatedStyle.mockClear();

    await act(async () => {
      mounted.root.render(
        <ThreadSwipeable
          backgroundColor="#000"
          dormant={false}
          fullSwipeWidth={360}
          listAnimatesLayout={false}
          onDelete={vi.fn()}
          primaryAction={{
            accessibilityLabel: "Archive",
            icon: "archivebox",
            label: "Archive",
            onPress: vi.fn(),
          }}
          secondaryAction={null}
          threadKey="env-1:thread-2"
          threadTitle="Programmatic dismiss"
        >
          {() => null}
        </ThreadSwipeable>,
      );
    });

    expect(reanimatedSpies.useSharedValue).not.toHaveBeenCalled();
    expect(reanimatedSpies.animatedViewActiveCount).toBe(0);

    let dismissalPromise!: Promise<boolean>;
    act(() => {
      dismissalPromise = withThreadDismissal(
        "env-1:thread-2",
        async () => false,
        (result) => result,
      );
    });
    await act(async () => {
      expect(await dismissalPromise).toBe(false);
    });

    // FallbackDismissRow ran its shared values during dismissal, then restore() unmounted it cleanly.
    expect(reanimatedSpies.useSharedValue).toHaveBeenCalled();
    expect(reanimatedSpies.animatedViewActiveCount).toBe(0);
  });
});
