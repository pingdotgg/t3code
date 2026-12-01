import "~/index.css";

import type { ReactNode } from "react";
import { page, type Locator } from "vite-plus/test/browser";

import { LayoutPaneContext, type LayoutPaneState } from "../src/layout/layoutPaneContext";
import { useLayoutBehaviorStore } from "../src/layout/layoutBehavior";
import { useLayoutStore } from "../src/layout/layoutStore";
import { cn } from "../src/lib/utils";
import { render, type RenderOptions, type Screen } from "./render";

const MD_BREAKPOINT_PX = 768;

export interface SplitPaneOptions extends Pick<RenderOptions, "router"> {
  readonly paneWidths?: ReadonlyArray<number>;
  readonly height?: number;
  readonly focusedPane?: number;
}

export interface SplitPaneScreen extends Screen {
  readonly pane: (index: number) => Locator;
  readonly focusPane: (index: number) => Promise<void>;
  readonly overflowingElements: (index: number) => ReadonlyArray<Element>;
}

function toPanes(ui: ReactNode | ReadonlyArray<ReactNode>): ReadonlyArray<ReactNode> {
  return Array.isArray(ui) ? ui : [ui];
}

function clippedBefore(element: Element, pane: Element): boolean {
  for (
    let parent = element.parentElement;
    parent && parent !== pane;
    parent = parent.parentElement
  ) {
    if (getComputedStyle(parent).overflowX !== "visible") return true;
  }
  return false;
}

function SplitPanes({
  panes,
  paneWidths,
  height,
  focusedPane,
}: {
  panes: ReadonlyArray<ReactNode>;
  paneWidths: ReadonlyArray<number>;
  height: number;
  focusedPane: number;
}) {
  const split = panes.length > 1;
  const narrow = paneWidths.reduce((total, width) => total + width, 0) < MD_BREAKPOINT_PX;
  return (
    <div className="flex bg-background" style={{ height }}>
      {panes.map((ui, index) => {
        const tabId = `split-pane-tab-${index}`;
        const state: LayoutPaneState = {
          tabId,
          paneId: `split-pane-${index}`,
          split,
          narrow,
          leadingEdge: index === 0,
          trailingEdge: index === panes.length - 1,
          focused: index === focusedPane,
          related: false,
          visible: true,
        };
        return (
          <div
            key={tabId}
            data-layout-tab-id={tabId}
            data-layout-pane-id={state.paneId}
            data-layout-pane-focused={state.focused ? "true" : undefined}
            data-testid={`split-pane-${index}`}
            className={cn(
              "relative flex min-h-0 min-w-0 shrink-0 flex-col",
              split ? "overflow-clip rounded-pane pane-surface" : "bg-background",
            )}
            style={{ width: paneWidths[index] }}
          >
            <LayoutPaneContext value={state}>{ui}</LayoutPaneContext>
          </div>
        );
      })}
    </div>
  );
}

export async function renderInSplitPane(
  ui: ReactNode | ReadonlyArray<ReactNode>,
  { paneWidths, height = 640, focusedPane = 0, router }: SplitPaneOptions = {},
): Promise<SplitPaneScreen> {
  let panes = toPanes(ui);
  const widths = paneWidths ?? panes.map(() => 420);
  if (widths.length !== panes.length) {
    throw new Error(`renderInSplitPane got ${panes.length} panes but ${widths.length} widths`);
  }
  const windowWidth = widths.reduce((total, width) => total + width, 0);
  if (panes.length > 1 && windowWidth < MD_BREAKPOINT_PX) {
    throw new Error(
      `Panes ${windowWidth}px wide in all: below ${MD_BREAKPOINT_PX}px the app shows only the focused pane`,
    );
  }

  await using stack = new AsyncDisposableStack();
  const layout = useLayoutStore.getState();
  const behavior = useLayoutBehaviorStore.getState();
  stack.defer(() => {
    useLayoutStore.setState(layout, true);
    useLayoutBehaviorStore.setState(behavior, true);
  });
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(windowWidth, height);
  stack.defer(() => page.viewport(previousViewport.width, previousViewport.height));

  let focused = focusedPane;
  const tree = () => (
    <SplitPanes panes={panes} paneWidths={widths} height={height} focusedPane={focused} />
  );
  const screen = stack.use(await render(tree(), router === undefined ? {} : { router }));
  const paneElement = (index: number) => screen.getByTestId(`split-pane-${index}`).element();
  const disposeAll = stack.move();
  return {
    ...screen,
    rerender: (next) => {
      panes = toPanes(next);
      return screen.rerender(tree());
    },
    pane: (index) => screen.getByTestId(`split-pane-${index}`),
    focusPane: (index) => {
      focused = index;
      return screen.rerender(tree());
    },
    overflowingElements: (index) => {
      const pane = paneElement(index);
      const bounds = pane.getBoundingClientRect();
      return [...pane.querySelectorAll("*")].filter((element) => {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        if (rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5) return false;
        return !clippedBefore(element, pane);
      });
    },
    [Symbol.asyncDispose]: () => disposeAll.disposeAsync(),
  };
}
