import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => {
  type HoverHandlers = {
    onBegin?: (event: { pointerType: number }) => void;
    onFinalize?: () => void;
    enabled?: boolean;
  };
  const created: Array<HoverHandlers> = [];
  const createHover = vi.fn(() => {
    const entry: HoverHandlers = {};
    const chain = {
      manualActivation: () => chain,
      enabled: (value: boolean) => {
        entry.enabled = value;
        return chain;
      },
      cancelsTouchesInView: () => chain,
      runOnJS: () => chain,
      onBegin: (cb: (event: { pointerType: number }) => void) => {
        entry.onBegin = cb;
        return chain;
      },
      onFinalize: (cb: () => void) => {
        entry.onFinalize = cb;
        return chain;
      },
      _entry: entry,
    };
    created.push(entry);
    return chain;
  });
  return { created, createHover };
});

vi.mock("react-native-gesture-handler", () => ({
  Gesture: { Hover: mocks.createHover },
  PointerType: { TOUCH: 0, STYLUS: 1, MOUSE: 2 },
}));

import { useHoverGesture } from "./useHoverGesture";

describe("useHoverGesture", () => {
  it("memoizes the hover gesture across re-renders until disabled changes", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.createHover.mockClear();
    mocks.created.length = 0;

    const gestures: unknown[] = [];
    const hoveredValues: boolean[] = [];

    function Harness(props: { readonly disabled?: boolean; readonly tick: number }) {
      const { hovered, hoverGesture } = useHoverGesture(props.disabled);
      gestures.push(hoverGesture);
      hoveredValues.push(hovered);
      return <div>{props.tick}</div>;
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(<Harness disabled={false} tick={1} />));
      act(() => root.render(<Harness disabled={false} tick={2} />));

      expect(mocks.createHover).toHaveBeenCalledTimes(1);
      expect(gestures[0]).toBe(gestures[1]);

      // Mouse hover sets hovered=true; touch does not.
      act(() => mocks.created[0]?.onBegin?.({ pointerType: 2 }));
      expect(hoveredValues.at(-1)).toBe(true);
      act(() => mocks.created[0]?.onFinalize?.());
      expect(hoveredValues.at(-1)).toBe(false);

      // Toggling disabled rebuilds the gesture with enabled=false.
      act(() => root.render(<Harness disabled={true} tick={3} />));
      expect(mocks.createHover).toHaveBeenCalledTimes(2);
      expect(gestures.at(-1)).not.toBe(gestures[0]);
      expect(mocks.created[1]?.enabled).toBe(false);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
