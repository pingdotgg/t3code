/* oxlint-disable t3code/no-untranslated-copy -- Device approval copy (fork) builds sentences from parts and stays English until it is rewritten for translation. */
import { useAtomValue } from "@effect/atom-react";
import {
  elevationHeadline,
  elevationNoticeText,
  elevationRequestListedApart,
} from "@t3tools/client-runtime/elevation";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { PendingElevationRequest } from "@t3tools/client-runtime/state/elevation";
import type { ThreadId } from "@t3tools/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import * as Result from "effect/Result";
import { useEffect, useRef } from "react";

import { useQuietThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { revealThreadPopout, useThreadPopoutStore } from "../../threadPopoutStore";
import { useElevationAtoms } from "../../state/elevation";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { ElevationAgentIcon, useElevationAgent } from "./ElevationAgentMark";
import { useElevationSidebarStore } from "./elevationSidebarStore";

type ToastId = ReturnType<typeof toastManager.add>;

function requestKey(entry: PendingElevationRequest) {
  return `${entry.environmentId}\u0000${entry.request.requestId}`;
}

/**
 * One persistent notice per pending request on any connected environment. It closes when the
 * request resolves anywhere, and stays away while the window the user works in shows the thread
 * with its card, or, for a request with no card in a thread, while the sidebar that lists those is
 * open.
 */
export function ElevationPendingNotices() {
  const elevation = useElevationAtoms();
  const pending = useAtomValue(elevation.pendingAcrossEnvironmentsAtom);
  const navigate = useNavigate();
  const openEnvironmentId = useParams({ strict: false, select: (params) => params.environmentId });
  const openThreadId = useParams({ strict: false, select: (params) => params.threadId });
  const respond = useAtomCommand(elevation.respond, "deny device approval");
  const listOnScreen = useElevationSidebarStore((state) => state.listOnScreen);
  const reveal = useElevationSidebarStore((state) => state.reveal);
  const claimed = useElevationSidebarStore((state) => state.claimed);
  const popouts = useThreadPopoutStore((state) => state.popouts);
  const workingPopoutKey = useThreadPopoutStore((state) => state.workingKey);
  // A key maps to null once the user dismissed its notice, so it isn't reopened.
  const shown = useRef(new Map<string, ToastId | null>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens and closes imperative toasts to match the pending requests
  useEffect(() => {
    const poppedOutKeys = new Set(popouts.map((popout) => popout.key));
    // Toasts draw in the window the user works in. The main window has only a placeholder for a
    // popped-out thread, and a pop-out shows its thread's card.
    const cardOnScreen = (entry: PendingElevationRequest, threadId: ThreadId) => {
      const key = scopedThreadKey(scopeThreadRef(entry.environmentId, threadId));
      if (workingPopoutKey !== null) return key === workingPopoutKey;
      return (
        entry.environmentId === openEnvironmentId &&
        threadId === openThreadId &&
        !poppedOutKeys.has(key)
      );
    };
    const shownElsewhere = (entry: PendingElevationRequest) =>
      claimed?.(entry) === true ||
      (elevationRequestListedApart(entry.request)
        ? workingPopoutKey === null && listOnScreen
        : entry.request.threadId !== null && cardOnScreen(entry, entry.request.threadId));
    const live = new Set(pending.filter((entry) => !shownElsewhere(entry)).map(requestKey));
    const stillPending = new Set(pending.map(requestKey));
    for (const [key, id] of shown.current) {
      if (live.has(key)) continue;
      // A dismissed notice stays dismissed when its thread is opened and closed again.
      if (id === null && stillPending.has(key)) continue;
      shown.current.delete(key);
      if (id !== null) toastManager.close(id);
    }
    for (const entry of pending) {
      const key = requestKey(entry);
      if (shown.current.has(key) || !live.has(key)) continue;
      const { threadId } = entry.request;
      const cardThreadId = elevationRequestListedApart(entry.request) ? null : threadId;
      const id: ToastId = toastManager.add({
        type: "info",
        title: <NoticeTitle entry={entry} />,
        description: <NoticeDetail entry={entry} />,
        timeout: 0,
        onClose: () => {
          if (shown.current.get(key) === id) shown.current.set(key, null);
        },
        ...(cardThreadId === null
          ? {
              actionProps: {
                children: "Show",
                onClick: () => {
                  reveal({
                    environmentId: entry.environmentId,
                    requestId: entry.request.requestId,
                  });
                  void window.desktopBridge?.revealWindow().catch(() => undefined);
                },
              },
            }
          : {
              actionProps: {
                children: "Open thread",
                onClick: () => {
                  if (revealThreadPopout(scopeThreadRef(entry.environmentId, cardThreadId))) {
                    return;
                  }
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: { environmentId: entry.environmentId, threadId: cardThreadId },
                  });
                  void window.desktopBridge?.revealWindow().catch(() => undefined);
                },
              },
            }),
        data: {
          leadingIcon: (
            <ElevationAgentIcon
              environmentId={entry.environmentId}
              threadId={threadId}
              driver={entry.request.driver}
            />
          ),
          actionLayout: "stacked-end",
          secondaryActionVariant: "ghost",
          secondaryActionProps: {
            children: "Deny",
            onClick: () =>
              void respond({
                environmentId: entry.environmentId,
                input: { requestId: entry.request.requestId, decision: "deny" },
              }),
          },
        },
      });
      shown.current.set(key, id);
    }
  }, [
    claimed,
    listOnScreen,
    navigate,
    openEnvironmentId,
    openThreadId,
    pending,
    popouts,
    respond,
    reveal,
    workingPopoutKey,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the toasts this component opened when it unmounts
  useEffect(() => {
    const notices = shown.current;
    return () => {
      for (const id of notices.values()) if (id !== null) toastManager.close(id);
      notices.clear();
    };
  }, []);

  return null;
}

// Toasts are added outside render, so their text resolves inside them.
function useNoticeText(entry: PendingElevationRequest) {
  const { environmentId, request } = entry;
  const agent = useElevationAgent(environmentId, request.threadId, request.driver);
  const thread = useQuietThreadShell(
    request.threadId === null ? null : scopeThreadRef(environmentId, request.threadId),
  );
  const machine = useEnvironment(environmentId)?.label ?? "this machine";
  return elevationNoticeText({
    headline: elevationHeadline({
      explanation: request.explanation,
      decoded: entry.decoded,
      agentName: agent?.name ?? null,
    }),
    kind: Result.isSuccess(entry.decoded) ? entry.decoded.success.view.kind : undefined,
    series: request.series,
    threadId: request.threadId,
    threadTitle: thread?.title ?? null,
    raisedByT3: request.raisedByT3,
    machine,
  });
}

function NoticeTitle(props: { readonly entry: PendingElevationRequest }) {
  return <span className="line-clamp-2">{useNoticeText(props.entry).title}</span>;
}

/** "Fix the build · Killian's MacBook Pro": this client's name for the machine, not its hostname. */
function NoticeDetail(props: { readonly entry: PendingElevationRequest }) {
  return useNoticeText(props.entry).detail;
}
