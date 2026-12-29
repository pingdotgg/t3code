import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  threadErrorText,
  type ThreadSyncError,
  visibilityParentKey,
} from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import { Link, Navigate, useNavigate, useRouterState } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useContext, useEffect, useState } from "react";

import ChatView from "./ChatView";
import { PoppedOutThreadState } from "./ThreadPopoutHost";
import {
  SplitViewActiveContext,
  WorkspacePaneContext,
  type WorkspacePaneContextValue,
} from "./split/splitViewContext";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import {
  BackgroundThreadContext,
  HiddenThreadContext,
  useDeferredBackgroundInert,
} from "./chat/backgroundThread";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { useComposerDraftStore } from "../composerDraftStore";
import { isElectron } from "../env";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { useThreadPopout } from "../threadPopoutStore";
import { useAnyEnvironmentHiding, useQuietThreadShell } from "../state/entities";
import { environmentUnreachableAtom } from "../state/presentation";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, threadFamilies, useEnvironmentThread } from "../state/threads";
import {
  buildThreadRouteParams,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
  type ThreadRouteRenderState,
  type ThreadRouteTarget,
} from "../threadRoutes";

/**
 * Keeps the family of an open thread the shell leaves out (an older settled thread) in the shell
 * rows until the route leaves it, so every reader of its shell row finds it.
 */
export function useOpenThreadFamily(threadRef: ScopedThreadRef | null, missing: boolean) {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  // Sticks to the route thread, so the row the family brings in does not release it.
  const [mountedKey, setMountedKey] = useState<string | null>(null);
  const nextKey = missing || mountedKey === key ? key : null;
  if (nextKey !== mountedKey) setMountedKey(nextKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the open thread's family in the thread family registry until the route leaves it
  useEffect(() => {
    const ref = mountedKey === null ? null : parseScopedThreadKey(mountedKey);
    if (ref === null) return;
    return threadFamilies.mount(appAtomRegistry, ref.environmentId, ref.threadId);
  }, [mountedKey]);
}

/**
 * The load error of an unloaded thread, or null. Each retry clears the error while it runs, so
 * the failure stays until a retry succeeds or the thread changes.
 */
export function useThreadLoadFailure(
  threadRef: ScopedThreadRef | null,
  renderState: ThreadRouteRenderState,
  error: Option.Option<ThreadSyncError>,
): ThreadSyncError | null {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  const [last, setLast] = useState<{ key: string; error: ThreadSyncError } | null>(null);
  const next =
    renderState === "failed" && key !== null && Option.isSome(error)
      ? last?.key === key && last.error.message === error.value.message
        ? last
        : { key, error: error.value }
      : renderState === "loading" && last?.key === key
        ? last
        : null;
  if (next !== last) setLast(next);
  return next?.error ?? null;
}

/**
 * Renders a primary Code server thread or draft. When rendered inside `WorkspaceSplitHost`
 * (`hosted = true`), omits `<SidebarInset>` and shows inline recovery instead of redirecting
 * away from sibling panes when the thread is unavailable or deleted.
 */
export function ThreadRouteView({
  target,
  background = false,
  hosted = false,
}: {
  target: ThreadRouteTarget;
  background?: boolean;
  hosted?: boolean;
}) {
  const navigate = useNavigate();
  const pane = useContext(WorkspacePaneContext);
  const inSplit = pane?.isSplit === true;
  const inert = useDeferredBackgroundInert(background);
  // Matches still name the thread being left while a navigation away from it loads.
  const navigating = useRouterState({ select: (state) => state.isLoading });
  const draftId = target.kind === "draft" ? target.draftId : null;
  const draftSession = useComposerDraftStore((store) =>
    draftId === null ? null : store.getDraftSession(draftId),
  );
  const draftRedirect = useComposerDraftStore((store) =>
    draftId === null ? null : store.getPromotedDraftRedirect(draftId),
  );
  const serverThreadRef = target.kind === "server" ? target.threadRef : null;
  const serverThreadShell = useQuietThreadShell(serverThreadRef);
  // One view per thread: its own window has the chat, so this one offers the way back.
  const poppedOut = useThreadPopout(serverThreadRef) !== undefined;
  const shellStatus = useEnvironmentShellStatus(serverThreadRef?.environmentId ?? null);
  const environmentUnreachable = useAtomValue(
    environmentUnreachableAtom(serverThreadRef?.environmentId ?? null),
  );
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(shellStatus);
  const draftThread = useComposerDraftStore((store) =>
    serverThreadRef ? store.getDraftThreadByRef(serverThreadRef) : null,
  );
  // Reached from the sidebar before finalize, the thread still has its draft.
  const serverThreadDraftId = useComposerDraftStore((store) =>
    serverThreadRef ? store.getDraftIdByRef(serverThreadRef) : null,
  );
  // The ChatView that carried a draft keeps its key through the redirect to its thread, and only
  // until the route leaves that thread, so later visits reuse the shared unkeyed ChatView.
  const [handoffKey, setHandoffKey] = useState<{ threadKey: string; key: string } | null>(null);
  const nextHandoffKey =
    draftId !== null && draftSession === null && draftRedirect
      ? handoffKey?.key === draftId
        ? handoffKey
        : { threadKey: scopedThreadKey(draftRedirect), key: draftId }
      : serverThreadRef && handoffKey?.threadKey === scopedThreadKey(serverThreadRef)
        ? handoffKey
        : serverThreadRef && serverThreadDraftId
          ? { threadKey: scopedThreadKey(serverThreadRef), key: serverThreadDraftId }
          : null;
  if (nextHandoffKey !== handoffKey) {
    setHandoffKey(nextHandoffKey);
  }
  const unlistedThreadRef =
    target.kind === "server" && serverThreadShell === null && draftThread === null
      ? target.threadRef
      : null;
  const unlistedThreadDetail = useEnvironmentThread(
    unlistedThreadRef?.environmentId ?? null,
    unlistedThreadRef?.threadId ?? null,
  );
  useOpenThreadFamily(serverThreadRef, bootstrapComplete && unlistedThreadRef !== null);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const unlistedThread = Option.getOrNull(Option.map(unlistedThreadDetail.data, (p) => p.thread));
  const unlistedParentKey =
    unlistedThreadRef === null || unlistedThread === null
      ? null
      : visibilityParentKey(unlistedThreadRef.environmentId, unlistedThread);
  const unlistedParentShell = useQuietThreadShell(
    unlistedParentKey === null ? null : parseThreadKey(unlistedParentKey),
  );
  const hidingAnywhere = useAnyEnvironmentHiding();
  const draftRedirectShell = useQuietThreadShell(draftRedirect ?? null);
  const hiddenByTagFilter = serverThreadRef !== null && hiddenKeys.has(threadKey(serverThreadRef));
  const offShellBlocked =
    hidingAnywhere &&
    unlistedThreadRef !== null &&
    !(
      unlistedParentKey !== null &&
      unlistedParentShell !== null &&
      !hiddenKeys.has(unlistedParentKey)
    );
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: serverThreadShell !== null,
    serverThreadDeleted: serverThreadShell?.deletedAt != null,
    unlistedThreadDetail,
    draftThreadExists: draftThread !== null,
    environmentUnreachable,
  });
  const loadFailure = useThreadLoadFailure(
    unlistedThreadRef,
    renderState,
    unlistedThreadDetail.error,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending file drops and navigates home only in single-pane mode once a server thread is confirmed missing
  useEffect(() => {
    if (target.kind !== "server" || !bootstrapComplete) {
      return;
    }
    if (renderState === "missing") {
      const { clearPendingFileDropsForThread } = useSidebarPendingFileDropStore.getState();
      clearPendingFileDropsForThread(target.threadRef);
      if (!inSplit && !background && !navigating) {
        void navigate({ to: "/", replace: true });
      }
    }
  }, [background, bootstrapComplete, inSplit, navigate, navigating, renderState, target]);

  // Promote draft to live thread inside its own pane when split is active.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- promotes a draft pane target to its server thread once finalized
  useEffect(() => {
    if (!inSplit || !pane || target.kind !== "draft" || draftSession !== null || !draftRedirect) {
      return;
    }
    pane.onNavigateInPane({
      kind: "thread",
      environmentId: draftRedirect.environmentId,
      threadId: draftRedirect.threadId,
    });
  }, [draftRedirect, draftSession, inSplit, pane, target.kind]);

  let view: React.ReactNode = null;
  let redirect: React.ReactNode = null;
  if (target.kind === "draft") {
    if (
      draftSession &&
      hiddenKeys.has(
        threadKey({ environmentId: draftSession.environmentId, threadId: draftSession.threadId }),
      )
    ) {
      if (inSplit) view = <InlineDeletedThreadState pane={pane} />;
      else redirect = <Navigate to="/" replace />;
    } else if (draftSession) {
      view = (
        <ChatView
          key={target.draftId}
          draftId={target.draftId}
          environmentId={draftSession.environmentId}
          threadId={draftSession.threadId}
          routeKind="draft"
          forceExpandedMobileComposer
        />
      );
    } else if (draftRedirect && hiddenKeys.has(threadKey(draftRedirect))) {
      if (inSplit) view = <InlineDeletedThreadState pane={pane} />;
      else redirect = <Navigate to="/" replace />;
    } else if (draftRedirect && hidingAnywhere && draftRedirectShell === null) {
      if (!inSplit) {
        redirect = (
          <Navigate
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(draftRedirect)}
            replace
          />
        );
      }
    } else if (draftRedirect) {
      view = (
        <ChatView
          key={target.draftId}
          environmentId={draftRedirect.environmentId}
          threadId={draftRedirect.threadId}
          routeKind="server"
        />
      );
      if (!inSplit) {
        redirect = (
          <Navigate
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(draftRedirect)}
            replace
          />
        );
      }
    } else if (inSplit) {
      view = <InlineDeletedThreadState pane={pane} />;
    } else {
      redirect = <Navigate to="/" replace />;
    }
  } else if (renderState === "unreachable" || (offShellBlocked && environmentUnreachable)) {
    view = <UnreachableEnvironmentState pane={inSplit ? pane : null} />;
  } else if (renderState === "missing" || hiddenByTagFilter) {
    if (inSplit) view = <InlineDeletedThreadState pane={pane} />;
    else if (hiddenByTagFilter) redirect = <Navigate to="/" replace />;
  } else if (loadFailure !== null) {
    view = <ThreadLoadFailedState error={loadFailure} />;
  } else if (offShellBlocked) {
    if (bootstrapComplete && unlistedThread !== null) {
      if (inSplit) view = <InlineDeletedThreadState pane={pane} />;
      else redirect = <Navigate to="/" replace />;
    }
  } else if (poppedOut) {
    view = (
      <>
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <PoppedOutThreadState threadRef={target.threadRef} />
      </>
    );
  } else if (renderState === "ready" || (renderState === "loading" && serverThreadShell !== null)) {
    view = (
      <ChatView
        key={nextHandoffKey?.key}
        environmentId={target.threadRef.environmentId}
        threadId={target.threadRef.threadId}
        routeKind="server"
      />
    );
  }

  const body = (
    <>
      <SplitViewActiveContext value={inSplit}>
        <BackgroundThreadContext value={background}>
          <HiddenThreadContext value={background}>{view}</HiddenThreadContext>
        </BackgroundThreadContext>
      </SplitViewActiveContext>
      {background ? null : redirect}
    </>
  );

  if (hosted) {
    return <div className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>;
  }

  return (
    <SidebarInset
      className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      inert={inert}
    >
      {body}
    </SidebarInset>
  );
}

function ThreadLoadFailedState({ error }: { error: ThreadSyncError }) {
  const messages = useMessages();
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyTitle>
          <T>Could not load this thread</T>
        </EmptyTitle>
        <EmptyDescription>{threadErrorText(error, messages)}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function InlineDeletedThreadState({ pane }: { readonly pane: WorkspacePaneContextValue | null }) {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyTitle>
          <T>Thread unavailable</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>This thread is no longer available.</T>
        </EmptyDescription>
      </EmptyHeader>
      {pane ? (
        <EmptyContent>
          <div className="flex items-center gap-2">
            {pane.canGoBackInPane ? (
              <Button size="sm" variant="outline" onClick={pane.onGoBackInPane}>
                <T>Back</T>
              </Button>
            ) : null}
            <Button size="sm" variant="outline" onClick={pane.onClosePane}>
              <T>Close pane</T>
            </Button>
          </div>
        </EmptyContent>
      ) : null}
    </Empty>
  );
}

function UnreachableEnvironmentState({
  pane,
}: {
  readonly pane: WorkspacePaneContextValue | null;
}) {
  const gt = useGT();
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyTitle>
          <T>Environment offline</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>This thread is on an environment this app is not connected to.</T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button render={<Link to="/settings/connections" />} size="sm">
            {gt`Choose environment`}
          </Button>
          {pane?.isSplit ? (
            <Button size="sm" variant="outline" onClick={pane.onClosePane}>
              <T>Close pane</T>
            </Button>
          ) : null}
        </div>
      </EmptyContent>
    </Empty>
  );
}
