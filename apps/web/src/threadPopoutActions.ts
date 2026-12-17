import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { type M, msg } from "gt-react";
import { use } from "react";

import { toastManager } from "./components/ui/toast";
import { useOwnerWindow } from "./lib/ownerWindow";
import { popoutDropZoneAt } from "./splitView/splitDrag";
import { SplitPaneContext } from "./splitView/splitPaneContext";
import {
  addThreadToPopoutWindow,
  closeThreadPopout,
  openThreadPopout,
  revealThreadPopout,
  type ScreenPoint,
  useThreadPopoutStore,
} from "./threadPopoutStore";
import { buildThreadRouteParams } from "./threadRoutes";

/** Opens the thread in its own window. A failure leaves the thread where it is and says so. */
export function popOutThread(threadRef: ScopedThreadRef, m: M, at?: ScreenPoint): void {
  const reportFailure = (error?: unknown) => {
    toastManager.add({
      type: "error",
      title: m(msg("Could not open the thread window")),
      ...(error instanceof Error ? { description: error.message } : {}),
    });
  };
  void openThreadPopout(threadRef, () => import("./components/threadPopoutChat"), at).then(
    (opened) => {
      if (!opened) reportFailure();
    },
    reportFailure,
  );
}

/**
 * For a thread dragged out of the main window: splits the pop-out window under the pointer to show
 * it, or opens it in a window of its own there.
 */
export function dropThreadOutside(threadRef: ScopedThreadRef, m: M, at: ScreenPoint): void {
  const zone = popoutDropZoneAt(at, { kind: "thread", threadRef });
  if (zone && addThreadToPopoutWindow(zone.name, threadRef, zone)) {
    revealThreadPopout(threadRef);
    return;
  }
  popOutThread(threadRef, m, at);
}

/**
 * For the chat a thread pop-out shows: closes the window and shows its thread in the main window,
 * which comes to the front. Null in the main window, which has nowhere to return to.
 */
export function useReturnToMainWindow(): (() => void) | null {
  const view = useOwnerWindow();
  // In a pop-out this is the pop-out's router, which brings the main window forward.
  const navigate = useNavigate();
  // A window with several threads: the pane this hook renders in names its thread.
  const paneKey = use(SplitPaneContext)?.threadRef ?? null;
  const threadRef = useThreadPopoutStore(
    (state) =>
      state.popouts.find(
        (popout) =>
          popout.window === view && (paneKey === null || popout.key === scopedThreadKey(paneKey)),
      )?.threadRef,
  );
  if (threadRef === undefined) return null;
  return () => {
    closeThreadPopout(threadRef);
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };
}
