import {
  act,
  useImperativeHandle,
  useLayoutEffect,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";

type PanEvent = { readonly translationX: number; readonly translationY: number };
type PanHandlers = {
  onStart?: () => void;
  onUpdate?: (event: PanEvent) => void;
  onFinalize?: (event: PanEvent, success: boolean) => void;
};
type StoredPosition = {
  readonly horizontal: "left" | "right";
  readonly x: number;
  readonly vertical: "top" | "bottom";
  readonly y: number;
} | null;

const state = vi.hoisted(() => ({
  keyboard: { isVisible: true, height: 300 },
  pans: [] as PanHandlers[],
  position: null as StoredPosition,
  positionListeners: new Set<() => void>(),
}));
type NativeNode = {
  measureInWindow: (visit: (x: number, y: number, width: number, height: number) => void) => void;
};
type NativeProps = {
  children?: ReactNode;
  ref?: Ref<NativeNode>;
  onPress?: () => void;
  onLayout?: () => void;
  accessibilityLabel?: string;
  accessible?: boolean;
  importantForAccessibility?: string;
  accessibilityElementsHidden?: boolean;
  style?: CSSProperties;
};
const layoutHandlers = new WeakMap<Element, () => void>();
const node = {
  measureInWindow: (visit: (x: number, y: number, width: number, height: number) => void) =>
    visit(0, 0, 400, 800),
};

vi.mock("react-native", () => ({
  View: (props: NativeProps) => {
    useImperativeHandle(props.ref, () => node, []);
    useLayoutEffect(() => {
      props.onLayout?.();
    }, []);
    return (
      <div
        ref={(element) => {
          if (element && props.onLayout) layoutHandlers.set(element, props.onLayout);
        }}
        data-accessibility={props.importantForAccessibility}
        data-hidden={props.accessibilityElementsHidden || undefined}
      >
        {props.children}
      </div>
    );
  },
  Pressable: (props: NativeProps) => {
    useImperativeHandle(props.ref, () => node, []);
    return (
      <button
        type="button"
        aria-label={props.accessibilityLabel}
        data-backdrop={props.accessible === false || undefined}
        onClick={props.onPress}
      >
        {props.children}
      </button>
    );
  },
  ScrollView: (props: NativeProps) => <div>{props.children}</div>,
  AccessibilityInfo: { setAccessibilityFocus: () => {} },
  findNodeHandle: () => 1,
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children }: { children?: ReactNode }) => children,
  Gesture: {
    Pan: () => {
      const handlers: PanHandlers = {};
      state.pans.push(handlers);
      const pan = {
        minDistance: () => pan,
        shouldCancelWhenOutside: () => pan,
        runOnJS: () => pan,
        onStart: (callback: PanHandlers["onStart"]) => ((handlers.onStart = callback), pan),
        onUpdate: (callback: PanHandlers["onUpdate"]) => ((handlers.onUpdate = callback), pan),
        onFinalize: (callback: PanHandlers["onFinalize"]) => (
          (handlers.onFinalize = callback),
          pan
        ),
      };
      return pan;
    },
  },
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: NativeProps) => {
      useLayoutEffect(() => {
        props.onLayout?.();
      }, []);
      return (
        <div
          ref={(element) => {
            if (element && props.onLayout) layoutHandlers.set(element, props.onLayout);
          }}
          style={props.style}
        >
          {props.children}
        </div>
      );
    },
  },
  useSharedValue: <T,>(initial: T) =>
    useState(() => {
      let current = initial;
      return {
        get: () => current,
        set: (next: T) => {
          current = next;
        },
        get value() {
          return current;
        },
        set value(next: T) {
          current = next;
        },
      };
    })[0],
  useAnimatedStyle: (updater: () => Record<string, unknown>) => updater(),
}));
vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: <T,>(select: (value: typeof state.keyboard) => T) => select(state.keyboard),
  useReanimatedKeyboardAnimation: () => ({
    height: {
      get: () => (state.keyboard.isVisible ? -state.keyboard.height : 0),
      set: () => {},
      get value() {
        return state.keyboard.isVisible ? -state.keyboard.height : 0;
      },
    },
  }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 44, bottom: 34, left: 0, right: 0 }),
}));
vi.mock("../../components/ComposerSurface", () => ({
  useComposerBottomInset: () => 34,
}));
vi.mock("../../components/ui/useBarInset", () => ({ useBarOverlap: () => 44 }));
vi.mock("../layout/workspace-content-width", () => ({ useWorkspaceContentWidth: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: NativeProps) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));
vi.mock("../../components/ui/IconButton", () => ({
  IconButton: (props: NativeProps) => (
    <button type="button" aria-label={props.accessibilityLabel} onClick={props.onPress}>
      Close
    </button>
  ),
}));
vi.mock("../../lib/backHandler", () => ({
  useHardwareBack: () => {},
}));
vi.mock("../../state/quickReplies", async () => {
  const { Atom } = await import("effect/reactivity");
  const readOnly = Atom.make(false);
  return {
    quickReplies: {
      permissionAtom: () => readOnly,
      list: async () => ({
        replies: [{ id: "one", revision: "1", text: "Saved reply" }],
        devices: [],
      }),
      position: () => state.position,
      subscribePosition: (listener: () => void) => {
        state.positionListeners.add(listener);
        return () => {
          state.positionListeners.delete(listener);
        };
      },
      setPosition: (next: StoredPosition) => {
        state.position = next;
        for (const listener of state.positionListeners) listener();
      },
    },
  };
});

import { OverlayPortalHost } from "../../components/ui/OverlayPortal";
import { QuickRepliesButton } from "./QuickReplies";
import type { ThreadDetailScreenProps } from "./ThreadDetailScreen";

function setup(ui: ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.keyboard = { isVisible: true, height: 300 };
  state.pans.length = 0;
  state.position = null;
  state.positionListeners.clear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (next: ReactNode) =>
    act(() => root.render(<OverlayPortalHost>{next}</OverlayPortalHost>));
  render(ui);
  return {
    container,
    remount: render,
    [Symbol.dispose]() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it("opens quick replies without a backdrop and closes them from the same button", async () => {
  const screen = {
    environmentId: EnvironmentId.make("local"),
    canOperateThread: true,
    connectionStateLabel: "connected",
  } as ThreadDetailScreenProps;
  using fixture = setup(<QuickRepliesButton screen={screen} hidden={false} />);
  const trigger = fixture.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Quick replies"]',
  )!;
  await act(async () => trigger.click());
  expect(fixture.container.textContent).toContain("Saved reply");
  expect(fixture.container.querySelector("[data-backdrop]")).toBeNull();
  expect(fixture.container.querySelector('[data-accessibility="auto"]')).not.toBeNull();
  expect(fixture.container.querySelector('[data-hidden="true"]')).toBeNull();
  using measure = vi.spyOn(node, "measureInWindow");
  act(() => layoutHandlers.get(trigger.parentElement!)!());
  expect(fixture.container.textContent).toContain("Saved reply");
  expect(measure).toHaveBeenCalled();
  act(() => trigger.click());
  expect(fixture.container.textContent).not.toContain("Saved reply");
});

it("drags quick replies within bounds, closes an open popover, and persists position across remounts", async () => {
  const screen = {
    environmentId: EnvironmentId.make("local"),
    canOperateThread: true,
    connectionStateLabel: "connected",
  } as ThreadDetailScreenProps;
  using fixture = setup(<QuickRepliesButton screen={screen} hidden={false} />);
  const trigger = fixture.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Quick replies"]',
  )!;
  await act(async () => trigger.click());
  expect(fixture.container.textContent).toContain("Saved reply");

  const pan = state.pans.at(-1)!;
  act(() => {
    pan.onStart?.();
  });
  expect(fixture.container.textContent).not.toContain("Saved reply");

  act(() => {
    pan.onUpdate?.({ translationX: -800, translationY: -800 });
    pan.onFinalize?.({ translationX: -800, translationY: -800 }, true);
  });

  expect(state.position).toEqual({ horizontal: "left", x: 8, vertical: "top", y: 52 });
  expect(trigger.parentElement!.style.left).toBe("8px");
  expect(trigger.parentElement!.style.top).toBe("52px");

  fixture.remount(<QuickRepliesButton key="thread-b" screen={screen} hidden={false} />);
  const remountedTrigger = fixture.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Quick replies"]',
  )!;
  expect(remountedTrigger.parentElement!.style.left).toBe("8px");
  expect(remountedTrigger.parentElement!.style.top).toBe("52px");
});
