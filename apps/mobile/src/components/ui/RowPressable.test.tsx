import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  os: "ios" as "ios" | "android",
  isPad: false,
  hoverFactoryCalls: 0,
  detectorMounts: 0,
  lastBegin: null as ((event: { pointerType: number }) => void) | null,
  lastFinalize: null as (() => void) | null,
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mocks.os;
    },
    get isPad() {
      return mocks.isPad;
    },
  },
  Pressable: (props: {
    readonly children?: ReactNode | (() => ReactNode);
    readonly className?: string;
  }) => (
    <button data-pressable="1" data-class={props.className}>
      {typeof props.children === "function" ? props.children() : props.children}
    </button>
  ),
  View: (props: { readonly className?: string; readonly style?: { opacity?: number } }) => (
    <div data-hover-overlay="1" data-class={props.className} data-opacity={props.style?.opacity} />
  ),
}));

vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: (props: { readonly children?: ReactNode }) => {
    mocks.detectorMounts += 1;
    return <div data-gesture-detector="1">{props.children}</div>;
  },
  Gesture: {
    Hover: () => {
      mocks.hoverFactoryCalls += 1;
      const chain = {
        manualActivation: () => chain,
        enabled: () => chain,
        cancelsTouchesInView: () => chain,
        runOnJS: () => chain,
        onBegin: (cb: (event: { pointerType: number }) => void) => {
          mocks.lastBegin = cb;
          return chain;
        },
        onFinalize: (cb: () => void) => {
          mocks.lastFinalize = cb;
          return chain;
        },
      };
      return chain;
    },
  },
  PointerType: { TOUCH: 0, STYLUS: 1, MOUSE: 2 },
}));

import { RowPressable } from "./RowPressable";

describe("RowPressable", () => {
  it("bypasses hover gesture, GestureDetector, and overlay View completely on iPhone", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.os = "ios";
    mocks.isPad = false;
    mocks.hoverFactoryCalls = 0;
    mocks.detectorMounts = 0;

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <RowPressable className="px-4">
            <span>Row content</span>
          </RowPressable>,
        ),
      );
      expect(mocks.hoverFactoryCalls).toBe(0);
      expect(mocks.detectorMounts).toBe(0);
      expect(container.querySelector("[data-gesture-detector]")).toBeNull();
      expect(container.querySelector("[data-hover-overlay]")).toBeNull();
      expect(container.textContent).toBe("Row content");
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("mounts GestureDetector on iPad and renders the hover overlay lazily while hovered", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.os = "ios";
    mocks.isPad = true;
    mocks.hoverFactoryCalls = 0;
    mocks.detectorMounts = 0;
    mocks.lastBegin = null;
    mocks.lastFinalize = null;

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <RowPressable interactionOpacity={0.6}>
            <span>iPad row</span>
          </RowPressable>,
        ),
      );
      expect(mocks.hoverFactoryCalls).toBe(1);
      expect(mocks.detectorMounts).toBe(1);
      expect(container.querySelector("[data-gesture-detector]")).not.toBeNull();
      expect(container.querySelector("[data-hover-overlay]")).toBeNull();

      act(() => mocks.lastBegin?.({ pointerType: 2 }));
      const overlay = container.querySelector("[data-hover-overlay]");
      expect(overlay).not.toBeNull();
      expect(overlay?.getAttribute("data-opacity")).toBe("0.6");

      act(() => mocks.lastFinalize?.());
      expect(container.querySelector("[data-hover-overlay]")).toBeNull();
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
