import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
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
import { linkedThreadRouteParams, linkedThreadSurface } from "../../linkedThreadSurface";
import { useThreadPopout } from "../../threadPopoutStore";
import { buildThreadRouteParams, isThreadRouteSnapshotAuthoritative } from "../../threadRoutes";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { LinkedThread } from "../chat/LinkedThreadPane";
import { useWorkflowThreadOpen } from "./useWorkflowThreadOpen";

/** Opens the thread as a full thread view; `linked` reads it through `viaEnvironmentId`. */
export function useOpenThreadPage(): (
  threadRef: ScopedThreadRef,
  viaEnvironmentId?: EnvironmentId,
) => void {
  const navigate = useNavigate();
  return (threadRef, viaEnvironmentId) =>
    void (viaEnvironmentId === undefined
      ? navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) })
      : navigate({
          to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
          params: linkedThreadRouteParams({ viaEnvironmentId, ...threadRef }),
        }));
}

/** What a transcript's tab is called: the step its agent did, or the thread's own title. */
export function WorkflowThreadTabLabel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  const step = shell?.workflowRun?.step;
  return step === undefined
    ? (shell?.title ?? gt({ context: "fallback title of a coding agent's thread" })`Agent`)
    : gt({ context: "tab: the agent thread of a workflow step" })`${{ step }} · transcript`;
}

/**
 * An agent step's thread beside its run: the same chat as anywhere, composer included, so a
 * person can read what the agent did and talk to it without leaving the run.
 */
export default function WorkflowThreadPane({
  viaEnvironmentId,
  threadRef,
}: {
  /** The environment running the workflow. */
  readonly viaEnvironmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
}) {
  const threadOpen = useWorkflowThreadOpen(viaEnvironmentId, threadRef.environmentId);
  if (threadOpen.open === "linked" && threadOpen.label !== null) {
    const surface = linkedThreadSurface({
      viaEnvironmentId,
      ...threadRef,
      label: threadOpen.label,
      title: null,
    });
    return <LinkedThread key={surface.id} panelRef={null} surface={surface} visible />;
  }
  return <ConnectedWorkflowThreadPane threadRef={threadRef} />;
}

function ConnectedWorkflowThreadPane({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const openThreadPage = useOpenThreadPage();
  const shell = useQuietThreadShell(threadRef);
  const shellLive = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(threadRef.environmentId),
  );
  // The shell can leave a step out, so only the thread's family says whether it is gone.
  const missing = shellLive && shell === null;
  useOpenThreadFamily(threadRef, missing);
  const family = useEnvironmentQuery(
    missing ? threadFamilies.familyAtom(threadRef.environmentId, threadRef.threadId) : null,
  );
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const openFull = () => openThreadPage(threadRef);
  // The diff panel and the terminal drawer belong to the full thread view, so both lead there.
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openFull,
    runShellCommand: openFull,
  };
  // So does the side panel: a subagent or folder opened in it would stay out of sight here.
  const showPanel = useEffectEvent(openFull);
  const { environmentId, threadId } = threadRef;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- registers this thread's page with the panel store while the run shows the thread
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
