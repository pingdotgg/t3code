import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { ComposerHandleContext, useComposerHandleContext } from "../composerHandleContext";
import { useStableCallback } from "../hooks/useStableCallback";
import { cn } from "../lib/utils";
import { useThreadPopout } from "../threadPopoutStore";
import { navigateToTarget } from "./navigateToTarget";
import { SplitPaneFallbackClose } from "./SplitPaneCloseButton";
import { SplitPaneContext } from "./splitPaneContext";
import { findPane, removePane, type SplitPane as SplitPaneModel } from "./splitLayout";
import { useSplitViewStore } from "./splitViewStore";

function useClosePane(paneId: string) {
  const navigate = useNavigate();
  return useStableCallback(() => {
    const { layout, close } = useSplitViewStore.getState();
    if (!findPane(layout, paneId)) return;
    const remaining = removePane(layout, paneId);
    const next = remaining.activePaneId ? findPane(remaining, remaining.activePaneId) : null;
    close(paneId);
    if (layout.activePaneId === paneId && next?.pane.target) {
      void navigateToTarget(navigate, next.pane.target, { replace: true });
    }
  });
}

export function SplitPane({
  pane,
  active,
  hidden,
  zoomed,
  background,
  reserveTitleBarControlInset,
}: {
  pane: SplitPaneModel;
  active: boolean;
  hidden: boolean;
  zoomed: boolean;
  background: boolean;
  reserveTitleBarControlInset: boolean;
}) {
  const navigate = useNavigate();
  const sharedComposerHandle = useComposerHandleContext();
  const onClose = useClosePane(pane.id);
  const { target } = pane;
  const onPromoted = useStableCallback((threadRef: ScopedThreadRef) =>
    useSplitViewStore.getState().promotePane(pane.id, threadRef),
  );
  const threadRef = target?.kind === "server" ? target.threadRef : null;
  const poppedOut = useThreadPopout(threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the popout store is external; a thread that moved to its own window leaves the layout
  useEffect(() => {
    if (poppedOut !== undefined) onClose();
  }, [poppedOut, onClose]);

  const activate = (event: { target: EventTarget }) => {
    // Activating re-renders the header under the press, so the close button's click never lands.
    if (event.target instanceof Element && event.target.closest("[data-split-pane-close]")) return;
    if (!active && target) void navigateToTarget(navigate, target);
  };

  // contain:layout anchors the header's position:fixed titlebar controls to this pane.
  return (
    <div
      data-split-pane={pane.id}
      data-active={active}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-col overflow-hidden bg-background [--background:var(--card)] [contain:layout] after:pointer-events-none after:absolute after:inset-0 after:z-10 after:ring-1 after:ring-border/60 after:ring-inset data-[active=true]:after:ring-ring/40 dark:data-[active=true]:[--background:color-mix(in_oklab,var(--card),var(--foreground)_4%)]",
        hidden && "hidden",
      )}
      style={{ flex: zoomed ? "1 1 0%" : `${pane.size} 1 0%` }}
      onPointerDownCapture={activate}
      onFocusCapture={activate}
    >
      <SplitPaneContext
        value={{ paneId: pane.id, active, onClose, threadRef, reserveTitleBarControlInset }}
      >
        {target ? (
          <ComposerHandleContext value={active ? sharedComposerHandle : null}>
            <ThreadRouteView
              target={target}
              background={background}
              pane={{
                active,
                onMissing: onClose,
                onPromoted,
                reserveTitleBarControlInset,
              }}
            />
          </ComposerHandleContext>
        ) : (
          <>
            <div className="h-full w-full bg-background" />
            <SplitPaneFallbackClose />
          </>
        )}
      </SplitPaneContext>
    </div>
  );
}
