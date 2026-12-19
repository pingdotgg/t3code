import { type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { useGT } from "gt-react";

import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentShellStatus } from "../../state/shell";
import { useEnvironmentThread } from "../../state/threads";
import { linkedThreadRouteParams, linkedThreadSurface } from "../../linkedThreadSurface";
import { useThreadPopout } from "../../threadPopoutStore";
import { buildThreadRouteParams, isThreadRouteSnapshotAuthoritative } from "../../threadRoutes";
import ChatView from "../ChatView";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { LinkedThread } from "../chat/LinkedThreadPane";
import { useWorkflowThreadOpen } from "./useWorkflowThreadOpen";

/** Opens the thread as a full thread view; `linked` reads it through `viaEnvironmentId`. */
function useOpenThreadPage(): (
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
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(threadRef.environmentId),
  );
  // Workflow runs archive agent threads when done, omitting them from the shell snapshot; load detail directly.
  const unlistedDetail = useEnvironmentThread(
    shell === null ? threadRef.environmentId : null,
    shell === null ? threadRef.threadId : null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && shell === null);
  const unlistedProjection = Option.getOrNull(unlistedDetail.data);
  const renderState: "loading" | "ready" | "missing" =
    shell !== null
      ? shell.deletedAt === null
        ? "ready"
        : "missing"
      : !bootstrapComplete
        ? "loading"
        : unlistedDetail.status === "deleted" || Option.isSome(unlistedDetail.error)
          ? "missing"
          : unlistedProjection === null
            ? "loading"
            : unlistedProjection.thread.deletedAt !== null
              ? "missing"
              : "ready";
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const thread = shell ?? projection?.thread ?? unlistedProjection?.thread ?? null;
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  const openFull = () => openThreadPage(threadRef);
  // The diff panel and the terminal drawer belong to the full thread view, so both lead there.
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openFull,
    runShellCommand: openFull,
  };
  if (poppedOut) return <PoppedOutThreadState threadRef={threadRef} />;
  return renderState === "missing" ? (
    <p className="p-3 text-xs text-muted-foreground" role="status">
      {gt`This thread is no longer there.`}
    </p>
  ) : renderState === "loading" && thread === null ? (
    <p className="p-3 text-xs text-muted-foreground" role="status">
      {gt`Loading the thread…`}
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
