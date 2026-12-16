import { botLaneTargetThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { getMessages, msg } from "gt-react";

import { toastManager } from "./components/ui/toast";

import { isBotThread } from "./lib/bot";
import { useOwnerWindow } from "./lib/ownerWindow";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readThreadShell } from "./state/entities";
import { environmentServerConfigsAtom } from "./state/server";
import { closeThreadPopout, openThreadPopout, useThreadPopoutStore } from "./threadPopoutStore";
import { buildThreadRouteParams } from "./threadRoutes";

/** Opens the thread in its own window. A failure leaves the thread where it is and says so. */
export function popOutThread(threadRef: ScopedThreadRef): void {
  void getMessages().then((m) => {
    const reportFailure = (error?: unknown) => {
      toastManager.add({
        type: "error",
        title: m(msg("Could not open the thread window")),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    };
    void openThreadPopout(threadRef, () => import("./components/threadPopoutChat")).then(
      (opened) => {
        if (!opened) reportFailure();
      },
      (error) => reportFailure(error),
    );
  });
}

/** Navigates the main window back to the returned thread (preserving /bot and lane routes). */
export function navigateReturnedThread(
  navigate: ReturnType<typeof useNavigate>,
  threadRef: ScopedThreadRef,
): void {
  const shell = readThreadShell(threadRef);
  const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const isBot = isBotThread(
    {
      environmentId: threadRef.environmentId,
      id: threadRef.threadId,
      archivedAt: shell?.archivedAt ?? null,
    },
    serverConfigs,
  );
  if (isBot) {
    const laneTargetThreadId = botLaneTargetThreadId(threadRef.threadId);
    if (laneTargetThreadId !== null) {
      void navigate({
        to: "/bot",
        search: {
          env: threadRef.environmentId,
          view: "lanes",
          lane: laneTargetThreadId,
        },
      });
      return;
    }
    void navigate({ to: "/bot", search: { env: threadRef.environmentId } });
    return;
  }
  void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
}

/**
 * For the chat a thread pop-out shows: closes the window and shows its thread in the main window,
 * which comes to the front. Null in the main window, which has nowhere to return to.
 */
export function useReturnToMainWindow(): (() => void) | null {
  const view = useOwnerWindow();
  // In a pop-out this is the pop-out's router, which brings the main window forward.
  const navigate = useNavigate();
  const threadRef = useThreadPopoutStore(
    (state) => state.popouts.find((popout) => popout.window === view)?.threadRef,
  );
  if (threadRef === undefined) return null;
  return () => {
    closeThreadPopout(threadRef);
    navigateReturnedThread(navigate, threadRef);
  };
}
