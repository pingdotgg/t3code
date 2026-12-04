import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { visibilityParentKey } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Link, Navigate, useNavigate } from "@tanstack/react-router";
import { T } from "gt-react";
import { Fragment, useEffect, useRef, useState } from "react";

import ChatView, { type ChatViewSplitPaneConfig } from "./ChatView";
import { SplitPaneResizeHandle } from "./SplitPaneResizeHandle";
import { SplitThreadPane } from "./SplitThreadPane";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { useComposerDraftStore } from "../composerDraftStore";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import {
  normalizePaneRatios,
  resizeAdjacentPaneRatios,
  useSplitViewStore,
} from "../splitViewStore";
import {
  useEnvironmentThreadRefs,
  useAnyEnvironmentHiding,
  useQuietThreadShell,
} from "../state/entities";
import { environmentUnreachableAtom } from "../state/presentation";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, threadFamilies, useEnvironmentThread } from "../state/threads";
import {
  buildThreadRouteParams,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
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
  const isMobile = useMediaQuery("(max-width: 767px)");
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const splitPanes = useSplitViewStore((state) => state.panes);
  const focusedPaneKey = useSplitViewStore((state) => state.focusedPaneKey);
  const storedRatios = useSplitViewStore((state) => state.ratios);
  const focusPane = useSplitViewStore((state) => state.focusPane);
  const closeSplitPane = useSplitViewStore((state) => state.closeSplitPane);
  const promoteSplitPane = useSplitViewStore((state) => state.promoteSplitPane);
  const setRatios = useSplitViewStore((state) => state.setRatios);
  const resetRatios = useSplitViewStore((state) => state.resetRatios);
  const draftId = target.kind === "draft" ? target.draftId : null;
  const draftSession = useComposerDraftStore((store) =>
    draftId === null ? null : store.getDraftSession(draftId),
  );
  const draftRedirect = useComposerDraftStore((store) =>
    draftId === null ? null : store.getPromotedDraftRedirect(draftId),
  );
  const serverThreadRef = target.kind === "server" ? target.threadRef : null;
  const serverThreadShell = useQuietThreadShell(serverThreadRef);
  const shellStatus = useEnvironmentShellStatus(serverThreadRef?.environmentId ?? null);
  const environmentThreadRefs = useEnvironmentThreadRefs(serverThreadRef?.environmentId ?? null);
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
  const environmentHasDraftThreads = useComposerDraftStore((store) =>
    serverThreadRef ? store.hasDraftThreadsInEnvironment(serverThreadRef.environmentId) : false,
  );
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
  const environmentHasAnyThreads = environmentThreadRefs.length > 0 || environmentHasDraftThreads;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending file drops and navigates the router home once a server thread is confirmed missing
  useEffect(() => {
    if (target.kind !== "server" || !bootstrapComplete) {
      return;
    }
    if (renderState === "missing") {
      const { clearPendingFileDropsForThread } = useSidebarPendingFileDropStore.getState();
      clearPendingFileDropsForThread(target.threadRef);
      if (environmentHasAnyThreads && !background) {
        void navigate({ to: "/", replace: true });
      }
    }
  }, [background, bootstrapComplete, environmentHasAnyThreads, navigate, renderState, target]);

  const primaryServerKey = serverThreadRef ? scopedThreadKey(serverThreadRef) : null;
  const hasDuplicatePrimaryInSplit =
    primaryServerKey !== null &&
    splitPanes.some((ref) => scopedThreadKey(ref) === primaryServerKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps stored split panes and ratios aligned when navigation lands on a thread already open in a split pane
  useEffect(() => {
    if (hasDuplicatePrimaryInSplit && serverThreadRef !== null) {
      closeSplitPane(serverThreadRef);
    }
  }, [closeSplitPane, hasDuplicatePrimaryInSplit, serverThreadRef]);
  const visibleSplitPanes = isMobile
    ? []
    : splitPanes.filter(
        (ref) => primaryServerKey === null || scopedThreadKey(ref) !== primaryServerKey,
      );
  const splitActive = visibleSplitPanes.length > 0;
  const totalPanes = 1 + visibleSplitPanes.length;
  const paneRatios = splitActive ? normalizePaneRatios(storedRatios, totalPanes) : [];
  const effectiveFocusedKey =
    splitActive &&
    focusedPaneKey !== null &&
    visibleSplitPanes.some((ref) => scopedThreadKey(ref) === focusedPaneKey)
      ? focusedPaneKey
      : null;
  const isPrimaryFocused = effectiveFocusedKey === null;

  const primarySplitConfig: ChatViewSplitPaneConfig | undefined = splitActive
    ? {
        role: "primary",
        focused: isPrimaryFocused,
        isFirst: true,
        isLast: false,
        onFocus: () => focusPane(null),
      }
    : undefined;

  const handleResizeDelta = (leftIndex: number, deltaPx: number) => {
    const containerWidth = splitContainerRef.current?.getBoundingClientRect().width ?? 0;
    if (containerWidth <= 0) return;
    if (hasDuplicatePrimaryInSplit && serverThreadRef !== null) {
      closeSplitPane(serverThreadRef);
    }
    const current = normalizePaneRatios(useSplitViewStore.getState().ratios, totalPanes);
    setRatios(resizeAdjacentPaneRatios(current, leftIndex, deltaPx / containerWidth));
  };

  const handleResizeStep = (leftIndex: number, deltaRatio: number) => {
    if (hasDuplicatePrimaryInSplit && serverThreadRef !== null) {
      closeSplitPane(serverThreadRef);
    }
    const current = normalizePaneRatios(useSplitViewStore.getState().ratios, totalPanes);
    setRatios(resizeAdjacentPaneRatios(current, leftIndex, deltaRatio));
  };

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
          reserveTitleBarControlInset={!splitActive}
          {...(primarySplitConfig ? { splitPane: primarySplitConfig } : {})}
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
          reserveTitleBarControlInset={!splitActive}
          {...(primarySplitConfig ? { splitPane: primarySplitConfig } : {})}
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
  } else if (renderState === "unreachable") {
    view = <UnreachableEnvironmentState />;
  } else if (hiddenByTagFilter) {
    redirect = <Navigate to="/" replace />;
  } else if (offShellBlocked) {
    // Before the shell bootstraps, a listed visible thread can still look off-shell.
    if (bootstrapComplete && unlistedThread !== null) redirect = <Navigate to="/" replace />;
  } else if (renderState === "ready" || (renderState === "loading" && serverThreadShell !== null)) {
    view = (
      <ChatView
        key={nextHandoffKey?.key}
        environmentId={target.threadRef.environmentId}
        threadId={target.threadRef.threadId}
        routeKind="server"
        reserveTitleBarControlInset={!splitActive}
        {...(primarySplitConfig ? { splitPane: primarySplitConfig } : {})}
      />
    );
  }

  return (
    <SidebarInset
      className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      inert={background}
    >
      <div
        ref={splitContainerRef}
        data-split-view-container={splitActive ? "true" : undefined}
        className={
          splitActive
            ? "flex h-full min-h-0 min-w-0 flex-1 overflow-x-auto overflow-y-hidden"
            : "flex h-full min-h-0 min-w-0 flex-1 overflow-hidden"
        }
      >
        <div
          data-split-pane={splitActive ? (primaryServerKey ?? "primary") : undefined}
          data-split-pane-role={splitActive ? "primary" : undefined}
          data-split-pane-focused={splitActive ? (isPrimaryFocused ? "true" : "false") : undefined}
          className={
            splitActive
              ? "relative flex min-h-0 min-w-[340px] flex-col overflow-hidden"
              : "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          }
          style={
            splitActive ? { flexGrow: paneRatios[0] ?? 1, flexShrink: 1, flexBasis: 0 } : undefined
          }
          onPointerDownCapture={splitActive ? () => focusPane(null) : undefined}
          onFocusCapture={splitActive ? () => focusPane(null) : undefined}
        >
          {splitActive ? (
            <div
              aria-hidden
              className={
                isPrimaryFocused
                  ? "pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 bg-primary"
                  : "pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 bg-transparent"
              }
            />
          ) : null}
          <BackgroundThreadContext value={background || (splitActive && !isPrimaryFocused)}>
            <HiddenThreadContext value={background}>{view}</HiddenThreadContext>
          </BackgroundThreadContext>
        </div>
        {visibleSplitPanes.map((paneRef, index) => {
          const paneKey = scopedThreadKey(paneRef);
          const isFocused = effectiveFocusedKey === paneKey;
          const isLast = index === visibleSplitPanes.length - 1;
          return (
            <Fragment key={paneKey}>
              <SplitPaneResizeHandle
                leftIndex={index}
                onResizeDelta={handleResizeDelta}
                onResizeStep={handleResizeStep}
                onResetRatios={resetRatios}
              />
              <div
                className="flex min-h-0 min-w-[340px] flex-col overflow-hidden"
                style={{ flexGrow: paneRatios[index + 1] ?? 1, flexShrink: 1, flexBasis: 0 }}
              >
                <SplitThreadPane
                  threadRef={paneRef}
                  background={background}
                  focused={isFocused}
                  isLast={isLast}
                  onFocus={() => focusPane(paneKey)}
                  onClose={() => closeSplitPane(paneRef)}
                  onMakePrimary={() => {
                    promoteSplitPane(paneRef, serverThreadRef);
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(paneRef),
                    });
                  }}
                />
              </div>
            </Fragment>
          );
        })}
      </div>
      {background ? null : redirect}
    </SidebarInset>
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
