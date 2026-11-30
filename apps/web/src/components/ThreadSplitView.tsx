import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  Fragment,
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent,
} from "react";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { keepFocusOnThreadEnter } from "../lib/terminalFocus";
import { cn } from "../lib/utils";
import {
  clampSplitRatio,
  resolveSplitPanes,
  type ShownSplitPane,
  type SplitOrientation,
} from "../splitView.logic";
import {
  SPLIT_VIEW_MEDIA_QUERY,
  closeSplitPaneById,
  focusSplitPaneById,
  syncSplitViewToRoute,
  useSplitViewStore,
} from "../splitViewStore";
import type { ThreadRouteTarget } from "../threadRoutes";
import { SplitPaneContext } from "./chat/backgroundThread";
import { ThreadRouteView } from "./ThreadRouteView";
import { SidebarInset } from "./ui/sidebar";

const KEYBOARD_RESIZE_STEP = 0.05;

/**
 * The thread route, alone or split with one more thread. Panes are keyed by a stable id, so
 * moving focus or closing a pane never remounts the thread that stays. The route is always the
 * focused pane's thread, which keeps shortcuts, find, the sidebar, and the right panel on it.
 */
export function ThreadSplitView({
  target,
  background,
}: {
  target: ThreadRouteTarget;
  background: boolean;
}) {
  const layout = useSplitViewStore((state) => state.layout);
  const soloPaneId = useSplitViewStore((state) => state.soloPaneId);
  const ratio = useSplitViewStore((state) => state.ratio);
  const wide = useMediaQuery(SPLIT_VIEW_MEDIA_QUERY);
  const groupRef = useRef<HTMLDivElement>(null);
  const panes = resolveSplitPanes(layout, soloPaneId, target);
  const shownPanes = wide ? panes : panes.filter((pane) => pane.focused);
  const orientation = layout?.orientation ?? "row";
  const split = shownPanes.length > 1;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records a route reached without a split action (sidebar, new thread, draft promotion) in the focused pane's persisted entry
  useEffect(() => {
    if (!background) syncSplitViewToRoute(target);
  }, [background, target]);

  return (
    <SidebarInset
      className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      inert={background}
    >
      <div
        ref={groupRef}
        className={cn("flex min-h-0 min-w-0 flex-1", orientation === "column" && "flex-col")}
      >
        {shownPanes.map((pane, index) => (
          <Fragment key={pane.id}>
            {index === 1 ? (
              <SplitViewResizeHandle orientation={orientation} ratio={ratio} groupRef={groupRef} />
            ) : null}
            <ThreadSplitPane
              pane={pane}
              split={split}
              position={index === 0 ? "leading" : "trailing"}
              orientation={orientation}
              grow={index === 0 ? ratio : 1 - ratio}
              background={background}
            />
          </Fragment>
        ))}
      </div>
    </SidebarInset>
  );
}

function ThreadSplitPane({
  pane,
  split,
  position,
  orientation,
  grow,
  background,
}: {
  pane: ShownSplitPane;
  split: boolean;
  position: "leading" | "trailing";
  orientation: SplitOrientation;
  grow: number;
  background: boolean;
}) {
  const router = useRouter();
  const close = () => {
    void closeSplitPaneById(router, pane.id);
  };
  const focusFromInside = (event: SyntheticEvent) => {
    if (!split || pane.focused || background || pane.target === null) return;
    if (event.target instanceof Element && event.target.closest("[data-split-pane-close]")) return;
    const threadRef =
      pane.target.kind === "server" ? pane.target.threadRef : draftThreadRef(pane.target.draftId);
    if (threadRef) keepFocusOnThreadEnter(threadRef);
    focusSplitPaneById(router, pane.id);
  };
  const splitPane = split ? { focused: pane.focused, close } : null;

  return (
    <div
      data-split-pane={split ? (pane.focused ? "focused" : "unfocused") : undefined}
      // F6 and focus recovery stay in the focused pane; a click moves focus between panes.
      data-workspace-unavailable={split && !pane.focused ? "true" : undefined}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-col",
        // Layout containment scopes the chat's fixed titlebar controls to the pane.
        split ? "basis-0 contain-layout" : "flex-1",
        split && paneChromeClassName(orientation, position),
      )}
      style={split ? { flexGrow: grow } : undefined}
      onPointerDownCapture={focusFromInside}
      onFocusCapture={focusFromInside}
    >
      <SplitPaneContext value={splitPane}>
        {pane.target ? (
          <ThreadRouteView
            target={pane.target}
            background={background}
            unfocused={split && !pane.focused}
            onClosePane={split ? close : undefined}
          />
        ) : null}
      </SplitPaneContext>
      {split && pane.focused ? (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 z-50 h-0.5 bg-primary/70"
        />
      ) : null}
    </div>
  );
}

function draftThreadRef(draftId: DraftId) {
  const session = useComposerDraftStore.getState().getDraftSession(draftId);
  return session ? scopeThreadRef(session.environmentId, session.threadId) : null;
}

/**
 * Window chrome insets belong to the panes at the window's edges: the leading pane of a row
 * leaves the native window controls to the trailing one, and only the top-left pane clears the
 * traffic lights beside a collapsed sidebar.
 */
function paneChromeClassName(orientation: SplitOrientation, position: "leading" | "trailing") {
  if (position === "trailing") {
    return orientation === "row"
      ? "[--workspace-titlebar-content-left:var(--workspace-gutter-start)]"
      : "[--workspace-controls-top:0px] [--workspace-native-controls-inset:0px] [--workspace-titlebar-content-left:var(--workspace-gutter-start)] [--workspace-controls-right:calc(env(safe-area-inset-right)+0.75rem)]";
  }
  return orientation === "row"
    ? "[--workspace-native-controls-inset:0px] [--workspace-controls-right:0.75rem]"
    : "";
}

function SplitViewResizeHandle({
  orientation,
  ratio,
  groupRef,
}: {
  orientation: SplitOrientation;
  ratio: number;
  groupRef: React.RefObject<HTMLDivElement | null>;
}) {
  const gt = useGT();
  const setRatio = useSplitViewStore((state) => state.setRatio);
  const row = orientation === "row";
  // Dragging restyles the panes directly and commits once, so the chats re-render only on release.
  const applyRatio = (next: number) => {
    const panes = groupRef.current?.querySelectorAll<HTMLElement>(":scope > [data-split-pane]");
    if (panes?.length !== 2) return;
    panes[0]!.style.flexGrow = String(next);
    panes[1]!.style.flexGrow = String(1 - next);
  };
  const ratioAt = (event: ReactPointerEvent) => {
    const rect = groupRef.current?.getBoundingClientRect();
    if (!rect) return ratio;
    return clampSplitRatio(
      row ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height,
    );
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    applyRatio(ratioAt(event));
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    setRatio(ratioAt(event));
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const decrease = row ? "ArrowLeft" : "ArrowUp";
    const increase = row ? "ArrowRight" : "ArrowDown";
    if (event.key !== decrease && event.key !== increase) return;
    event.preventDefault();
    setRatio(ratio + (event.key === increase ? KEYBOARD_RESIZE_STEP : -KEYBOARD_RESIZE_STEP));
  };

  return (
    <div
      role="separator"
      aria-label={gt("Resize split view")}
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(ratio * 100)}
      aria-valuemin={20}
      aria-valuemax={80}
      tabIndex={0}
      className={cn(
        "group relative z-50 shrink-0 touch-none select-none bg-border outline-none",
        row ? "w-px cursor-col-resize" : "h-px cursor-row-resize",
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={() => setRatio(0.5)}
      onKeyDown={onKeyDown}
    >
      <span
        aria-hidden
        className={cn(
          "absolute transition-colors duration-150 group-hover:bg-primary/40 group-focus-visible:bg-primary/60 group-active:bg-primary/60",
          row ? "inset-y-0 -left-1 w-2" : "inset-x-0 -top-1 h-2",
        )}
      />
    </div>
  );
}
