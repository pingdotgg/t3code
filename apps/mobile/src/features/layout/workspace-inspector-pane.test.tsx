import * as React from "react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { useSharedValue } from "react-native-reanimated";
import { expect, it, vi } from "vite-plus/test";

import { deriveLayout, deriveWorkspacePaneLayout } from "../../lib/layout";
import { WorkspaceInspectorPane } from "./workspace-inspector-pane";
import { useWorkspaceSettledContentWidth } from "./workspace-content-width";

const gesture = vi.hoisted(() => ({
  onActivate: (_event: { absoluteX: number }) => {},
  onUpdate: (_event: { absoluteX: number }) => {},
  onDeactivate: (_event: { canceled: boolean }) => {},
}));
const platform = vi.hoisted(() =>
  process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
);

vi.mock("react-native", () => ({
  Platform: { OS: platform },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: TestView,
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children }: { children: ReactNode }) => children,
  usePanGesture: (callbacks: typeof gesture) => Object.assign(gesture, callbacks),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: TestView },
  useAnimatedStyle: (style: () => object) => style,
  useSharedValue: <A,>(initial: A) => {
    const [shared] = React.useState(() => {
      let value = initial;
      return {
        get: () => value,
        set: (next: A) => {
          value = next;
        },
      };
    });
    return shared;
  },
  withSpring: (width: number) => width,
  withTiming: (value: number) => value,
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnUI: (worklet: () => void) => worklet(),
  scheduleOnRN: (callback: (width: number) => void, width: number) => callback(width),
}));
vi.mock("./workspace-pane-animation", () => ({
  WORKSPACE_PANE_SPRING: {},
  WORKSPACE_PANE_TIMING: {},
}));
vi.mock("./inspector-host", () => ({
  InspectorPanes: () => <div data-feed-width={useWorkspaceSettledContentWidth()} />,
}));

const viewStyles = new WeakMap<Element, unknown>();

function viewStyle(element: Element | null | undefined) {
  const style = element ? viewStyles.get(element) : undefined;
  return typeof style === "function" ? style() : style;
}

function TestView(props: {
  readonly children?: ReactNode;
  readonly accessibilityLabel?: string;
  readonly style?: unknown;
}) {
  return (
    <div
      aria-label={props.accessibilityLabel}
      ref={(node) => {
        if (node) viewStyles.set(node, props.style);
      }}
    >
      {props.children}
    </div>
  );
}

const width = 704;
const layout = deriveLayout({ width, height: 840 });
const content = { active: "preview", panes: [] };

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const onResizeEnd = vi.fn<(width: number) => void>();

  function Inspector(props: { fraction: number }) {
    const panes = deriveWorkspacePaneLayout({
      layout,
      viewportWidth: width,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: true,
      auxiliaryPaneWidthFraction: props.fraction,
    });
    const renderedInspectorWidth = useSharedValue(panes.auxiliaryPaneRevealedWidth);
    return (
      <WorkspaceInspectorPane
        renderedInspectorWidth={renderedInspectorWidth}
        workspaceWidth={width}
        panes={panes}
        content={content}
        onClose={() => {}}
        onResizeEnd={onResizeEnd}
      />
    );
  }

  let inspectorWidth = 340;
  const render = () => act(() => root.render(<Inspector fraction={inspectorWidth / 680} />));
  render();
  return {
    onResizeEnd,
    commit(width: number) {
      inspectorWidth = width;
      render();
    },
    moveTo(absoluteX: number) {
      act(() => gesture.onUpdate({ absoluteX }));
    },
    get dividerStyle() {
      const target = container.querySelector('[aria-label="Resize detail pane"]')?.parentElement;
      return viewStyle(target);
    },
    get feedContainerStyle() {
      return viewStyle(container.querySelector("[data-feed-width]")?.parentElement);
    },
    get feedWidth() {
      return Number(container.querySelector("[data-feed-width]")?.getAttribute("data-feed-width"));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("translates the divider within both limits and changes the feed width only after release", () => {
  using screen = setup();
  const offset = platform === "android" ? -2 : 0;

  act(() => gesture.onActivate({ absoluteX: 362 }));
  screen.moveTo(600);
  expect(screen.dividerStyle).toEqual({ transform: [{ translateX: offset + 80 }] });
  expect(screen.feedContainerStyle).toEqual({ width: 340 });
  expect(screen.feedWidth).toBe(340);
  screen.moveTo(100);
  expect(screen.dividerStyle).toEqual({ transform: [{ translateX: offset - 80 }] });
  expect(screen.feedWidth).toBe(340);
  expect(screen.onResizeEnd).not.toHaveBeenCalled();

  act(() => gesture.onDeactivate({ canceled: false }));
  expect(screen.onResizeEnd).toHaveBeenCalledExactlyOnceWith(420);
  expect(screen.dividerStyle).toEqual({ transform: [{ translateX: offset - 80 }] });

  screen.commit(420);
  expect(screen.feedWidth).toBe(420);
  expect(screen.feedContainerStyle).toEqual({ width: 420 });
  expect(screen.dividerStyle).toEqual({ transform: [{ translateX: offset }] });
});

it("returns the divider to the committed split when the drag is canceled", () => {
  using screen = setup();
  const initialStyle = screen.dividerStyle;

  act(() => gesture.onActivate({ absoluteX: 362 }));
  screen.moveTo(410);
  act(() => gesture.onDeactivate({ canceled: true }));

  expect(screen.onResizeEnd).not.toHaveBeenCalled();
  expect(screen.feedWidth).toBe(340);
  expect(screen.dividerStyle).toEqual(initialStyle);
});
