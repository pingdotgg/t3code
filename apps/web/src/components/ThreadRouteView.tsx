import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  threadErrorText,
  threadFamilyRead,
  ThreadSyncError,
  visibilityParentKey,
} from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { Link, Navigate, useNavigate, useRouterState } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import ChatView from "./ChatView";
import { PoppedOutThreadState } from "./ThreadPopoutHost";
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
import { isRestoringUpdateThread } from "../desktopUpdateView";
import { isElectron } from "../env";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { useDelayedStatus } from "../hooks/useDelayedStatus";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { useThreadPopout } from "../threadPopoutStore";
import { useAnyEnvironmentHiding, useQuietThreadShell } from "../state/entities";
import { environmentUnreachableAtom } from "../state/presentation";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { environmentShell, useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, threadFamilies, useEnvironmentThread } from "../state/threads";
import {
  buildThreadRouteParams,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
  type ThreadRouteRenderState,
  type ThreadRouteTarget,
} from "../threadRoutes";

const NO_THREAD = Atom.make(undefined);
const PARENT_WAIT_MS = 5_000;

/**
 * Keeps the family of an open thread the shell leaves out (an older settled thread) in the shell
 * rows until the route leaves it, so every reader of its shell row finds it. Returns whether the
 * shell rows include what the family read has brought so far.
 */
export function useOpenThreadFamily(threadRef: ScopedThreadRef | null, missing: boolean) {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  // Sticks to the route thread, so the row the family brings in does not release it.
  const [mountedKey, setMountedKey] = useState<string | null>(null);
  const nextKey = missing || mountedKey === key ? key : null;
  if (nextKey !== mountedKey) setMountedKey(nextKey);
  const [mergedKey, setMergedKey] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the open thread's family in the thread family registry until the route leaves it
  useEffect(() => {
    const ref = mountedKey === null ? null : parseScopedThreadKey(mountedKey);
    if (ref === null) return;
    const release = threadFamilies.mount(appAtomRegistry, ref.environmentId, ref.threadId);
    // oxlint-disable-next-line react/set-state-in-effect -- Records that the family reached the registry, which the effect just did.
    setMergedKey(mountedKey);
    return () => {
      release();
      setMergedKey(null);
    };
  }, [mountedKey]);
  return key !== null && mergedKey === key;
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
 * Unkeyed so navigating between server threads reuses one ChatView. Rendered by the `_chat`
 * layout, since an element only survives a route swap when the same parent renders it. Draft
 * promotion runs in the draft store; this only follows the redirect it leaves behind.
 * `background` keeps the thread mounted, inert and in place under Settings or Usage.
 */
export function ThreadRouteView({
  target,
  background = false,
}: {
  target: ThreadRouteTarget;
  background?: boolean;
}) {
  const navigate = useNavigate();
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
  // Until the shell lists the thread, its own load (HTTP, then the socket)
  // decides whether it exists. Read only then: once listed, ChatView keeps
  // this stream open and its updates need not re-render the route.
  const unlistedThreadRef =
    target.kind === "server" && serverThreadShell === null && draftThread === null
      ? target.threadRef
      : null;
  const unlistedThreadDetail = useEnvironmentThread(
    unlistedThreadRef?.environmentId ?? null,
    unlistedThreadRef?.threadId ?? null,
  );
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
  // A saved shell can list a subagent without its older settled parent, which hides the subagent
  // until its family brings the parent in.
  const listedParentKey =
    hiddenByTagFilter && serverThreadShell !== null
      ? visibilityParentKey(serverThreadRef.environmentId, {
          lineage: serverThreadShell.lineage,
          delegatedFrom: serverThreadShell.delegatedFrom ?? undefined,
        })
      : null;
  const listedParentShell = useQuietThreadShell(
    listedParentKey === null ? null : parseThreadKey(listedParentKey),
  );
  const listedParentMissing = listedParentKey !== null && listedParentShell === null;
  const familyMerged = useOpenThreadFamily(
    serverThreadRef,
    bootstrapComplete && (unlistedThreadRef !== null || listedParentMissing),
  );
  // A new visit cannot rely on cached detail to decide whether a root is visible.
  const needsVisibilityCheck =
    hidingAnywhere &&
    unlistedThreadRef !== null &&
    !(
      unlistedParentKey !== null &&
      unlistedParentShell !== null &&
      !hiddenKeys.has(unlistedParentKey)
    );
  const checkingVisibility = useAtomValue(
    serverThreadRef !== null && (needsVisibilityCheck || listedParentMissing)
      ? threadFamilies.familyAtom(serverThreadRef.environmentId, serverThreadRef.threadId)
      : NO_THREAD,
    (family) => family !== undefined && threadFamilyRead(family) === "pending",
  );
  // An answer read before the shell is live, or kept from an earlier visit, is not in the rows yet.
  const awaitingParent = listedParentMissing && (!familyMerged || checkingVisibility);
  const removedAt = useAtomValue(
    unlistedThreadRef === null
      ? NO_THREAD
      : environmentShell.stateValueAtom(unlistedThreadRef.environmentId),
    (shell) => shell?.removedAt.get(unlistedThreadRef!.threadId),
  );
  // Only a continuously open route can keep its cached detail through a partial shell.
  const key = serverThreadRef === null ? null : scopedThreadKey(serverThreadRef);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const previouslyOpen = key !== null && openKey === key;
  const blockedByTagFilter = hiddenByTagFilter && !(previouslyOpen && awaitingParent);
  const hiddenTags = useAtomValue(
    needsVisibilityCheck
      ? serverEnvironment.hiddenThreadTagsAtom(unlistedThreadRef.environmentId)
      : NO_THREAD,
  );
  // An already visible thread can stay mounted while its family loads, unless its parent is hidden
  // or, for a root, its detail learned a hidden tag first.
  const offShellBlocked =
    needsVisibilityCheck &&
    !(
      previouslyOpen &&
      checkingVisibility &&
      (unlistedParentKey === null
        ? !hiddenTags?.some((tag) => unlistedThread?.tags?.includes(tag))
        : !hiddenKeys.has(unlistedParentKey))
    );
  const awaitingFamily =
    awaitingParent ||
    (offShellBlocked &&
      unlistedThread !== null &&
      (!bootstrapComplete || !familyMerged || checkingVisibility));
  // An offline or silent server may never answer. The chat still opens if a late answer allows it.
  const parentWaitExpired =
    useDelayedStatus(key ?? "", awaitingFamily ? true : null, PARENT_WAIT_MS) !== null;
  const renderState = resolveThreadRouteRenderState({
    previouslyOpen,
    removedAt,
    bootstrapComplete,
    serverThreadExists: serverThreadShell !== null,
    serverThreadDeleted: serverThreadShell?.deletedAt != null,
    unlistedThreadDetail,
    draftThreadExists: draftThread !== null,
    environmentUnreachable,
  });
  const nextOpenKey =
    renderState === "ready" &&
    !blockedByTagFilter &&
    !offShellBlocked &&
    (bootstrapComplete || openKey === key)
      ? key
      : null;
  if (nextOpenKey !== openKey) setOpenKey(nextOpenKey);
  const loadFailure = useThreadLoadFailure(
    unlistedThreadRef,
    renderState,
    unlistedThreadDetail.error,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending file drops and navigates the router home once a server thread is confirmed missing
  useEffect(() => {
    if (target.kind !== "server" || !bootstrapComplete) {
      return;
    }
    if (renderState === "missing") {
      const { clearPendingFileDropsForThread } = useSidebarPendingFileDropStore.getState();
      clearPendingFileDropsForThread(target.threadRef);
      // A navigation under way, such as archive opening the project's draft, is not replaced.
      if (!background && !navigating) {
        void navigate({ to: "/", replace: true });
      }
    }
  }, [background, bootstrapComplete, navigate, navigating, renderState, target]);

  let view: React.ReactNode = null;
  let redirect: React.ReactNode = null;
  if (target.kind === "draft") {
    if (
      draftSession &&
      hiddenKeys.has(
        threadKey({ environmentId: draftSession.environmentId, threadId: draftSession.threadId }),
      )
    ) {
      // A draft whose thread is already live and hidden (mid-promotion): never mount it.
      redirect = <Navigate to="/" replace />;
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
      // Back to a promoted draft whose thread is now hidden: never mount it.
      redirect = <Navigate to="/" replace />;
    } else if (draftRedirect && hidingAnywhere && draftRedirectShell === null) {
      // While hiding, a thread outside the live list is judged by the server route, unmounted here.
      redirect = (
        <Navigate
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(draftRedirect)}
          replace
        />
      );
    } else if (draftRedirect) {
      // Same slot and key as the server route renders, so the swap keeps this instance.
      view = (
        <ChatView
          key={target.draftId}
          environmentId={draftRedirect.environmentId}
          threadId={draftRedirect.threadId}
          routeKind="server"
        />
      );
      redirect = (
        <Navigate
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(draftRedirect)}
          replace
        />
      );
    } else {
      redirect = <Navigate to="/" replace />;
    }
  } else if (
    renderState === "unreachable" ||
    ((offShellBlocked || (blockedByTagFilter && awaitingParent)) && environmentUnreachable)
  ) {
    view = <UnreachableEnvironmentState />;
  } else if (blockedByTagFilter) {
    if (!awaitingParent) redirect = <Navigate to="/" replace />;
    else if (parentWaitExpired) view = <ThreadLoadFailedState error={new ThreadSyncError()} />;
  } else if (loadFailure !== null) {
    view = <ThreadLoadFailedState error={loadFailure} />;
  } else if (offShellBlocked) {
    // A fresh shell can omit a visible settled root until its family arrives.
    if (unlistedThread !== null && !awaitingFamily) redirect = <Navigate to="/" replace />;
    else if (parentWaitExpired) view = <ThreadLoadFailedState error={new ThreadSyncError()} />;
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
  } else if (
    !background &&
    !bootstrapComplete &&
    renderState === "loading" &&
    isRestoringUpdateThread(scopedThreadKey(target.threadRef))
  ) {
    view = <UpdateThreadSplash />;
  }

  return (
    <SidebarInset
      className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      inert={inert}
    >
      <BackgroundThreadContext value={background}>
        <HiddenThreadContext value={background}>{view}</HiddenThreadContext>
      </BackgroundThreadContext>
      {background ? null : redirect}
    </SidebarInset>
  );
}

// Keep the boot logo in place instead of flashing an empty workspace. A slow or
// offline environment must still leave the sidebar accessible.
function UpdateThreadSplash() {
  const [deadline] = useState(() => Date.now() + 2_000);
  if (useDeadlinePassed(deadline)) return null;
  return (
    <div className="fixed inset-0 z-40 bg-background" aria-hidden="true">
      <div id="boot-shell">
        <img id="boot-shell-logo" src="/apple-touch-icon.png" alt="" />
      </div>
    </div>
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

function UnreachableEnvironmentState() {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyTitle>
          <T>Thread unavailable</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>This thread is on an environment this app is not connected to.</T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button render={<Link to="/settings/connections" />} size="sm">
          <T>Open Environments</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}
