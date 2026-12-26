import { act, createRef, useImperativeHandle, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ScrollViewProps } from "react-native";
import { afterEach, expect, it, vi } from "vite-plus/test";

const nativeScrollView = { scrollTo: vi.fn() };
let renderedProps: ScrollViewProps | undefined;

vi.mock("react-native", () => ({
  Platform: { OS: "android", Version: 36 },
  ScrollView: (props: ScrollViewProps & { readonly ref?: Ref<typeof nativeScrollView> }) => {
    renderedProps = props;
    useImperativeHandle(props.ref, () => nativeScrollView);
    return null;
  },
}));
vi.mock("expo", () => ({
  requireNativeView: () => null,
  requireOptionalNativeModule: () => null,
}));
// The marker wraps the scroll view on iOS, the platform these tests compile for.
vi.mock("react-native-screens", () => ({
  ScrollViewMarker: (props: { readonly children?: React.ReactNode }) => props.children,
}));
vi.mock("../components/ui/sheetScrollRange", () => ({ SHEET_SCROLL_NEEDS_RANGE: true }));
vi.mock("./scrollEdgeEffects", () => ({ nativeHeaderScrollEdgeEffects: () => undefined }));

import { BottomSheetContext } from "../components/ui/BottomSheetContext";
import { NativeScrollView } from "./NativeScrollViewMarker";

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  renderedProps = undefined;
  nativeScrollView.scrollTo.mockClear();
});

function render(element: React.ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  act(() => root.render(element));
}

it("gives a caller's ref the native scroll view inside an Android bottom sheet", () => {
  // LegendList renders its scroll component with a ref of its own and scrolls through it.
  const ref = createRef<typeof nativeScrollView>();
  render(
    <BottomSheetContext value>
      <NativeScrollView ref={ref as never} />
    </BottomSheetContext>,
  );

  expect(ref.current).toBe(nativeScrollView);
});

it("returns short content to the top after a drag ends on the added pixel", () => {
  const onScrollEndDrag = vi.fn();
  render(
    <BottomSheetContext value>
      <NativeScrollView onScrollEndDrag={onScrollEndDrag} />
    </BottomSheetContext>,
  );
  const event = {
    nativeEvent: { contentSize: { height: 501 }, layoutMeasurement: { height: 500 } },
  };

  act(() => renderedProps?.onScrollEndDrag?.(event as never));

  expect(nativeScrollView.scrollTo).toHaveBeenCalledWith({ y: 0, animated: false });
  expect(onScrollEndDrag).toHaveBeenCalledWith(event);
});
