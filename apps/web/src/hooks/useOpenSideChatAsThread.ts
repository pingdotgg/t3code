import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { canForkFromRun } from "@t3tools/client-runtime/state/thread-workflows";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useRef } from "react";

import { toastManager } from "../components/ui/toast";
import { stackedThreadToast } from "../components/ui/toastHelpers";
import { newThreadId } from "../lib/utils";
import { type ThreadSurface, useRightPanelStore } from "../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";

/** Why a side chat cannot open as a thread yet, or null when it can. */
export function openAsThreadBlocker(shell: Pick<EnvironmentThreadShell, "latestRun"> | null) {
  if (!shell?.latestRun) return msg("Available after the first message.");
  return canForkFromRun(shell.latestRun)
    ? null
    : msg("Available when the side chat finishes replying.");
}

/**
 * Opens a side chat of `panelRef` as a thread of its own: forks it whole into a listed thread, goes
 * there, and closes its tab. The side chat stays with its parent.
 */
export function useOpenSideChatAsThread(panelRef: ScopedThreadRef | null) {
  const m = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const forkFromRun = useAtomCommand(threadEnvironment.forkFromRun, { reportFailure: false });
  const pendingRef = useRef(false);

  const open = async (parentRef: ScopedThreadRef, surface: ThreadSurface) => {
    const { environmentId } = parentRef;
    const sideChat = readThreadShell(scopeThreadRef(environmentId, surface.threadId));
    if (!sideChat?.latestRun || openAsThreadBlocker(sideChat) !== null) return;
    const sourcePathname = router.latestLocation.pathname;
    const targetRef = scopeThreadRef(environmentId, newThreadId());
    const fail = (description: string | null) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not open the side chat as a thread")),
          ...(description === null ? {} : { description }),
        }),
      );
    const fork = await forkFromRun({
      environmentId,
      input: {
        sourceThreadId: surface.threadId,
        targetThreadId: targetRef.threadId,
        runId: sideChat.latestRun.runId,
        title: sideChat.title,
      },
    });
    if (fork._tag === "Failure") {
      if (!isAtomCommandInterrupted(fork)) {
        fail(thrownErrorMessage(squashAtomCommandFailure(fork), m));
      }
      return;
    }
    if (!(await waitForThreadShell(targetRef))) {
      fail(m(msg("The thread was created, but it did not reach this client.")));
      return;
    }
    useRightPanelStore.getState().closeSurface(parentRef, surface.id);
    // The user may have gone elsewhere while the fork was in flight.
    if (router.latestLocation.pathname !== sourcePathname) return;
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetRef),
    });
  };

  return (surface: ThreadSurface) => {
    if (panelRef === null || pendingRef.current) return;
    pendingRef.current = true;
    void open(panelRef, surface).finally(() => {
      pendingRef.current = false;
    });
  };
}
