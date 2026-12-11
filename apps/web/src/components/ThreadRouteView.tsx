import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { threadErrorText, visibilityParentKey } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Link, Navigate, useNavigate, useRouter } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import ChatView from "./ChatView";
import { PoppedOutThreadState } from "./ThreadPopoutHost";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import {
  clearPendingThreadNavigation,
  ensureOptimisticNavigationCancellation,
  threadRouteTargetKey,
  usePendingThreadNavigation,
} from "./optimisticThreadNavigation";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { useComposerDraftStore } from "../composerDraftStore";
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
  error: Option.Option<string>,
): string | null {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  const [last, setLast] = useState<{ key: string; error: string } | null>(null);
  const next =
    renderState === "failed" && key !== null && Option.isSome(error)
      ? last?.key === key && last.error === error.value
        ? last
        : { key, error: error.value }
      : renderState === "loading" && last?.key === key
        ? last
        : null;
  if (next !== last) setLast(next);
  return next?.error ?? null;
}

/**
 * Unkeyed so navigating across server threads, drafts, and draft promotion reuses one ChatView.
 * Rendered by the `_chat` layout, since an element only survives a route swap when the same parent
 * renders it. Draft promotion runs in the draft store; this only follows the redirect it leaves
 * behind. `background` keeps the thread mounted, inert and in place under Settings or Usage.
 */
export function ThreadRouteView({
  target,
  background = false,
}: {
  target: ThreadRouteTarget;
  background?: boolean;
}) {
  const navigate = useNavigate();
  const router = useRouter();
  const currentRouteKey = threadRouteTargetKey(target);
  const pendingDraftNavigation = useComposerDraftStore((store) => store.pendingDraftNavigation);
  const pendingDraftSession = useComposerDraftStore((store) =>
    pendingDraftNavigation === null ? null : store.getDraftSession(pendingDraftNavigation.draftId),
  );
  const pendingDraftRedirect = useComposerDraftStore((store) =>
    pendingDraftNavigation === null
      ? null
      : store.getPromotedDraftRedirect(pendingDraftNavigation.draftId),
  );
  const pendingThreadNavigation = usePendingThreadNavigation();
  const pendingThreadDraftSession = useComposerDraftStore((store) =>
    pendingThreadNavigation?.target.kind === "draft"
      ? store.getDraftSession(pendingThreadNavigation.target.draftId)
      : null,
  );
  const pendingThreadDraftRedirect = useComposerDraftStore((store) =>
    pendingThreadNavigation?.target.kind === "draft"
      ? store.getPromotedDraftRedirect(pendingThreadNavigation.target.draftId)
      : null,
  );
  // A pending navigation outlives other route changes until the route reaches its target, since
  // a navigation started earlier can land first; unrelated navigations cancel it on onBeforeLoad.
  const pendingDraftReached =
    pendingDraftNavigation !== null &&
    (currentRouteKey === `draft:${pendingDraftNavigation.draftId}` ||
      (pendingDraftRedirect !== null &&
        currentRouteKey ===
          threadRouteTargetKey({ kind: "server", threadRef: pendingDraftRedirect })));
  const pendingThreadReached =
    pendingThreadNavigation !== null &&
    (threadRouteTargetKey(pendingThreadNavigation.target) === currentRouteKey ||
      (pendingThreadDraftRedirect !== null &&
        currentRouteKey ===
          threadRouteTargetKey({ kind: "server", threadRef: pendingThreadDraftRedirect })));
  const useOptimisticDraft =
    !background &&
    pendingDraftNavigation !== null &&
    !pendingDraftReached &&
    (pendingDraftSession !== null || pendingDraftRedirect !== null);
  const useOptimisticThread =
    !background &&
    !useOptimisticDraft &&
    pendingThreadNavigation !== null &&
    !pendingThreadReached &&
    (pendingThreadNavigation.target.kind === "server" ||
      pendingThreadDraftSession !== null ||
      pendingThreadDraftRedirect !== null);
  const effectiveTarget: ThreadRouteTarget = useOptimisticDraft
    ? { kind: "draft", draftId: pendingDraftNavigation.draftId }
    : useOptimisticThread
      ? pendingThreadNavigation.target
      : target;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures unrelated router navigations cancel pending optimistic state
  useEffect(() => {
    ensureOptimisticNavigationCancellation(router);
  }, [router]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears optimistic navigation once the router reaches its target
  useEffect(() => {
    if (pendingDraftNavigation !== null && pendingDraftReached) {
      useComposerDraftStore.getState().clearPendingDraftNavigation(pendingDraftNavigation.draftId);
    }
    if (pendingThreadNavigation !== null && pendingThreadReached) {
      clearPendingThreadNavigation(pendingThreadNavigation.id);
    }
  }, [pendingDraftNavigation, pendingDraftReached, pendingThreadNavigation, pendingThreadReached]);
  const draftId = effectiveTarget.kind === "draft" ? effectiveTarget.draftId : null;
  const draftSession = useComposerDraftStore((store) =>
    draftId === null ? null : store.getDraftSession(draftId),
  );
  const draftRedirect = useComposerDraftStore((store) =>
    draftId === null ? null : store.getPromotedDraftRedirect(draftId),
  );
  const serverThreadRef = effectiveTarget.kind === "server" ? effectiveTarget.threadRef : null;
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
  // Until the shell lists the thread, its own load (HTTP, then the socket)
  // decides whether it exists. Read only then: once listed, ChatView keeps
  // this stream open and its updates need not re-render the route.
  const unlistedThreadRef =
    effectiveTarget.kind === "server" && serverThreadShell === null && draftThread === null
      ? effectiveTarget.threadRef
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
  // Cached detail can predate a tag or an archive, so while hiding an off-shell thread opens only
  // as the child of a loaded, visible parent (lineage never changes); anything else stays closed.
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending file drops and navigates the router home once a server thread is confirmed missing
  useEffect(() => {
    if (serverThreadRef === null || !bootstrapComplete) {
      return;
    }
    if (renderState === "missing") {
      const { clearPendingFileDropsForThread } = useSidebarPendingFileDropStore.getState();
      clearPendingFileDropsForThread(serverThreadRef);
      // A navigation under way, such as archive opening the project's draft, is not replaced.
      if (!background && !router.state.isLoading) {
        void navigate({ to: "/", replace: true });
      }
    }
  }, [background, bootstrapComplete, navigate, renderState, router, serverThreadRef]);

  let view: React.ReactNode = null;
  let redirect: React.ReactNode = null;
  if (effectiveTarget.kind === "draft") {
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
          draftId={effectiveTarget.draftId}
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
          replace={!useOptimisticDraft && !useOptimisticThread}
        />
      );
    } else if (draftRedirect) {
      view = (
        <ChatView
          environmentId={draftRedirect.environmentId}
          threadId={draftRedirect.threadId}
          routeKind="server"
        />
      );
      redirect = (
        <Navigate
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(draftRedirect)}
          replace={!useOptimisticDraft && !useOptimisticThread}
        />
      );
    } else {
      redirect = <Navigate to="/" replace />;
    }
  } else if (renderState === "unreachable") {
    view = <UnreachableEnvironmentState />;
  } else if (hiddenByTagFilter) {
    redirect = <Navigate to="/" replace />;
  } else if (loadFailure !== null) {
    view = <ThreadLoadFailedState error={loadFailure} />;
  } else if (offShellBlocked) {
    // Before the shell bootstraps, a listed visible thread can still look off-shell.
    if (bootstrapComplete && unlistedThread !== null) redirect = <Navigate to="/" replace />;
  } else if (poppedOut) {
    view = <PoppedOutThreadState threadRef={effectiveTarget.threadRef} />;
  } else if (renderState === "ready" || (renderState === "loading" && serverThreadShell !== null)) {
    view = (
      <ChatView
        environmentId={effectiveTarget.threadRef.environmentId}
        threadId={effectiveTarget.threadRef.threadId}
        routeKind="server"
      />
    );
  }

  return (
    <SidebarInset
      className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      inert={background}
    >
      <BackgroundThreadContext value={background}>
        <HiddenThreadContext value={background}>{view}</HiddenThreadContext>
      </BackgroundThreadContext>
      {background ? null : redirect}
    </SidebarInset>
  );
}

function ThreadLoadFailedState({ error }: { error: string }) {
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
