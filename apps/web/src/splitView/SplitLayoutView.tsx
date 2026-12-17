import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useLayoutEffect,
  useRef,
} from "react";

import { SidebarInset } from "../components/ui/sidebar";
import { useStableCallback } from "../hooks/useStableCallback";
import { cn } from "../lib/utils";
import type { ThreadRouteTarget } from "../threadRoutes";
import { navigateToTarget } from "./navigateToTarget";
import { SplitPane } from "./SplitPane";
import { findPane, targetKey } from "./splitLayout";
import { useSplitViewStore } from "./splitViewStore";

const MIN_PANE_WIDTH_PX = 280;
const MIN_PANE_HEIGHT_PX = 200;
const KEYBOARD_STEP = 0.02;

type Orientation = "vertical" | "horizontal";

export function SplitResizeHandle({
  orientation,
  firstSize,
  onResize,
}: {
  orientation: Orientation;
  firstSize: () => number;
  onResize: (delta: number, min: number) => void;
}) {
  const gt = useGT();
  const drag = useRef<{ start: number; first: number; total: number; min: number } | null>(null);
  const columns = orientation === "vertical";

  const measure = (element: HTMLElement) => {
    const rect = element.parentElement!.getBoundingClientRect();
    const total = columns ? rect.width : rect.height;
    return { total, min: (columns ? MIN_PANE_WIDTH_PX : MIN_PANE_HEIGHT_PX) / total };
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      start: columns ? event.clientX : event.clientY,
      first: firstSize(),
      ...measure(event.currentTarget),
    };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (!current) return;
    const position = columns ? event.clientX : event.clientY;
    const next = current.first + (position - current.start) / current.total;
    onResize(next - firstSize(), current.min);
  };
  const onPointerEnd = (event: ReactPointerEvent<HTMLElement>) => {
    drag.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const step =
      event.key === (columns ? "ArrowLeft" : "ArrowUp")
        ? -KEYBOARD_STEP
        : event.key === (columns ? "ArrowRight" : "ArrowDown")
          ? KEYBOARD_STEP
          : 0;
    if (step === 0) return;
    event.preventDefault();
    onResize(step, measure(event.currentTarget).min);
  };

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={gt`Resize panes`}
      aria-orientation={orientation}
      className={cn(
        "group relative z-40 shrink-0 touch-none select-none before:absolute after:absolute after:rounded-full after:bg-transparent after:transition-colors hover:after:bg-ring/50 focus-visible:after:bg-ring/60 active:after:bg-ring/60",
        columns
          ? "w-1.5 cursor-col-resize before:inset-y-0 before:-inset-x-0.5 after:inset-y-0 after:left-1/2 after:w-px"
          : "h-1.5 cursor-row-resize before:inset-x-0 before:-inset-y-0.5 after:inset-x-0 after:top-1/2 after:h-px",
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onKeyDown={onKeyDown}
    />
  );
}

export function SplitLayout({
  shownTarget,
  background,
}: {
  shownTarget: ThreadRouteTarget | null;
  background: boolean;
}) {
  const layout = useSplitViewStore((state) => state.layout);
  const zoomedPaneId = useSplitViewStore((state) => state.zoomedPaneId);
  const navigate = useNavigate();
  const shownKey = shownTarget ? targetKey(shownTarget) : null;

  const mirrorRoute = useStableCallback((key: string | null) => {
    const store = useSplitViewStore.getState();
    if (key !== null && shownTarget) return store.syncActiveTarget(shownTarget);
    const active = store.layout.activePaneId
      ? findPane(store.layout, store.layout.activePaneId)
      : null;
    if (active?.pane.target) void navigateToTarget(navigate, active.pane.target, { replace: true });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the router into the active pane; a layout change must not re-run it
  useLayoutEffect(() => {
    if (!background) mirrorRoute(shownKey);
  }, [shownKey, background, mirrorRoute]);

  return (
    <SidebarInset
      className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      inert={background}
    >
      <div className="flex min-h-0 min-w-0 flex-1 bg-background">
        {layout.columns.map((column, columnIndex) => (
          <Fragment key={column.id}>
            {columnIndex > 0 && !zoomedPaneId ? (
              <SplitResizeHandle
                orientation="vertical"
                firstSize={() =>
                  useSplitViewStore.getState().layout.columns[columnIndex - 1]?.size ?? 0
                }
                onResize={(delta, min) =>
                  useSplitViewStore.getState().resizeColumns(columnIndex - 1, delta, min)
                }
              />
            ) : null}
            <div
              className={cn(
                "flex min-h-0 min-w-0 flex-col",
                zoomedPaneId && !column.panes.some((pane) => pane.id === zoomedPaneId) && "hidden",
              )}
              style={{ flex: zoomedPaneId ? "1 1 0%" : `${column.size} 1 0%` }}
            >
              {column.panes.map((pane, rowIndex) => (
                <Fragment key={pane.id}>
                  {rowIndex > 0 && !zoomedPaneId ? (
                    <SplitResizeHandle
                      orientation="horizontal"
                      firstSize={() =>
                        useSplitViewStore
                          .getState()
                          .layout.columns.find((candidate) => candidate.id === column.id)?.panes[
                          rowIndex - 1
                        ]?.size ?? 0
                      }
                      onResize={(delta, min) =>
                        useSplitViewStore.getState().resizeRows(column.id, rowIndex - 1, delta, min)
                      }
                    />
                  ) : null}
                  <SplitPane
                    pane={pane}
                    active={pane.id === layout.activePaneId}
                    hidden={zoomedPaneId !== null && pane.id !== zoomedPaneId}
                    zoomed={pane.id === zoomedPaneId}
                    background={background}
                    reserveTitleBarControlInset={
                      columnIndex === layout.columns.length - 1 && rowIndex === 0
                    }
                  />
                </Fragment>
              ))}
            </div>
          </Fragment>
        ))}
      </div>
    </SidebarInset>
  );
}
