import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { PanGesture } from "react-native-gesture-handler";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  nativeConfigs: [] as Array<Record<string, unknown>>,
  detectorGestures: [] as Array<unknown>,
  scrollProps: [] as Array<Record<string, unknown>>,
}));

vi.mock("react-native", () => ({
  ScrollView: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => {
    harness.scrollProps.push(props);
    return <div data-scroll-view="true">{children}</div>;
  },
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ gesture, children }: { gesture: unknown; children?: ReactNode }) => {
    harness.detectorGestures.push(gesture);
    return <div data-gesture-detector="true">{children}</div>;
  },
  useNativeGesture: (config: Record<string, unknown>) => {
    harness.nativeConfigs.push(config);
    return { handlerTag: 99, config };
  },
}));

import { PhoneDrawerOpenGestureContext } from "../features/layout/workspace/phone-workspace-drawer-context";
import { HorizontalScrollView } from "./HorizontalScrollView";

beforeEach(() => {
  harness.nativeConfigs.length = 0;
  harness.detectorGestures.length = 0;
  harness.scrollProps.length = 0;
});

async function render(node: ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
    },
  };
}

it("renders a plain horizontal ScrollView when no phone drawer open gesture is active", async () => {
  const screen = await render(
    <HorizontalScrollView showsHorizontalScrollIndicator={false}>
      <span>chip</span>
    </HorizontalScrollView>,
  );
  try {
    expect(screen.container.querySelector("[data-gesture-detector]")).toBeNull();
    expect(harness.nativeConfigs).toEqual([]);
    expect(harness.scrollProps).toEqual([
      { horizontal: true, showsHorizontalScrollIndicator: false },
    ]);
  } finally {
    await screen.unmount();
  }
});

it("blocks the phone drawer open gesture natively via useNativeGesture when inside the drawer", async () => {
  const openGesture = { handlerTag: 42 } as unknown as PanGesture;
  const screen = await render(
    <PhoneDrawerOpenGestureContext value={openGesture}>
      <HorizontalScrollView bounces={false}>
        <span>code</span>
      </HorizontalScrollView>
    </PhoneDrawerOpenGestureContext>,
  );
  try {
    expect(screen.container.querySelector("[data-gesture-detector]")).not.toBeNull();
    expect(harness.nativeConfigs).toEqual([
      {
        block: openGesture,
        shouldCancelWhenOutside: false,
        delaysChildPressedState: false,
      },
    ]);
    expect(harness.detectorGestures).toHaveLength(1);
    expect(harness.scrollProps).toEqual([{ horizontal: true, bounces: false }]);
  } finally {
    await screen.unmount();
  }
});
