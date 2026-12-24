import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { showPanelOnPage } from "../../rightPanelStore";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentShellStatus } from "../../state/shell";
import { threadFamilies } from "../../state/threads";
import { useThreadPopout } from "../../threadPopoutStore";
import { buildThreadRouteParams, isThreadRouteSnapshotAuthoritative } from "../../threadRoutes";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { BackgroundThreadContext } from "./backgroundThread";

export function EmbeddedThread({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const shell = useQuietThreadShell(threadRef);
  const shellLive = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(threadRef.environmentId),
  );
  // The shell can omit a settled thread, so only the thread's family says whether it is gone.
  const missing = shellLive && shell === null;
  useOpenThreadFamily(threadRef, missing);
  const family = useEnvironmentQuery(
    missing ? threadFamilies.familyAtom(threadRef.environmentId, threadRef.threadId) : null,
  );
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const openFull = () =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  // The diff panel and the terminal drawer belong to the full thread view, so both lead there.
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openFull,
    runShellCommand: openFull,
  };
  // So does the side panel: a subagent or folder opened in it would stay out of sight here.
  const showPanel = useEffectEvent(openFull);
  const { environmentId, threadId } = threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this thread's page with the panel store while the embedded chat is visible
  useEffect(() => {
    // A popped-out thread shows its own panel.
    if (poppedOut) return;
    return showPanelOnPage({ environmentId, threadId }, () => showPanel());
  }, [environmentId, poppedOut, threadId]);
  if (poppedOut) return <PoppedOutThreadState threadRef={threadRef} />;
  return shell === null ? (
    <p className="p-3 text-xs text-muted-foreground" role="status">
      {family.error ??
        (family.isSuccess && !family.isPending
          ? gt`This thread is no longer there.`
          : gt`Loading the thread…`)}
    </p>
  ) : (
    // The attribute is how the embedded chat knows the keyboard is meant for it.
    <div data-side-chat-pane className="flex min-h-0 flex-1 flex-col">
      <BackgroundThreadContext value>
        <ComposerHandleContext value={null}>
          <ChatView
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            routeKind="server"
            embedded={panel}
          />
        </ComposerHandleContext>
      </BackgroundThreadContext>
    </div>
  );
}
