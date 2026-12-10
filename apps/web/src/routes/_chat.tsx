import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { Activity, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { ChatTerminalDrawerHost } from "../components/chat/ChatTerminalDrawers";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { createOptimisticBlobPreviews } from "../components/chat/optimisticUserMessages";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { OptimisticBlobPreviewsContext } from "../components/chat/useAttachmentPreviewHandoff";
import {
  EMPTY_WARM_THREAD_CACHE,
  reconcileWarmThreadCache,
  warmThreadTargetKey,
  type WarmThreadCacheEntry,
  type WarmThreadCacheState,
} from "../components/chat/warmThreadCache";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { useComposerDraftStore } from "../composerDraftStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { appAtomRegistry, peekMountedAtom } from "../rpc/atomRegistry";
import { useThreadRefs } from "../state/entities";
import { environmentUnreachableAtom } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { environmentThreadShells, environmentThreadStateAtom } from "../state/threads";
import {
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "../threadRoutes";

function readEnvironmentShellState(environmentId: EnvironmentId) {
  const result = Option.getOrNull(peekMountedAtom(environmentShell.stateAtom(environmentId)));
  if (result === null) return null;
  return AsyncResult.getOrElse(result, () => null);
}

// Checks only the server's base shell snapshot so rows temporarily mounted by useOpenThreadFamily
// do not mark older settled threads as live-shell members and evict them when Activity hides.
function isInBaseServerShell(ref: ScopedThreadRef): boolean {
  const shellState = readEnvironmentShellState(ref.environmentId);
  if (shellState === null || Option.isNone(shellState.snapshot)) return false;
  return shellState.snapshot.value.threads.some((thread) => thread.id === ref.threadId);
}

function isCachedServerThreadInvalid(ref: ScopedThreadRef, seenInLiveShell: boolean): boolean {
  const shell = appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(ref));
  if (shell !== null && (shell.deletedAt != null || shell.archivedAt != null)) {
    return true;
  }
  if (appAtomRegistry.get(environmentUnreachableAtom(ref.environmentId))) {
    return true;
  }
  const detailResult = Option.getOrNull(
    peekMountedAtom(environmentThreadStateAtom(ref.environmentId, ref.threadId)),
  );
  if (detailResult !== null && AsyncResult.isSuccess(detailResult)) {
    if (detailResult.value.status === "deleted") return true;
    const projection = Option.getOrNull(detailResult.value.data);
    if (
      projection !== null &&
      (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null)
    ) {
      return true;
    }
  }
  if (shell !== null) {
    return false;
  }
  const shellState = readEnvironmentShellState(ref.environmentId);
  if (shellState !== null) {
    if (shellState.removedAt.has(ref.threadId)) return true;
    if (
      Option.isSome(shellState.snapshot) &&
      shellState.snapshot.value.archivedThreads.some((thread) => thread.id === ref.threadId)
    ) {
      return true;
    }
  }
  if (!seenInLiveShell) {
    return false;
  }
  if (shellState === null || !isThreadRouteSnapshotAuthoritative(shellState.status)) {
    return false;
  }
  return useComposerDraftStore.getState().getDraftThreadByRef(ref) === null;
}

function useWarmThreadCache(shownTarget: ThreadRouteTarget | null): {
  readonly entries: ReadonlyArray<WarmThreadCacheEntry>;
  readonly activeRouteThreadKey: string | null;
  readonly warmThreadIdsKey: string;
} {
  // Stay subscribed to shell updates so deleted or archived cached threads evict promptly.
  useThreadRefs();
  const hiddenThreadKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const draftThreadKeyByDraftId = useComposerDraftStore(
    useShallow((store) => {
      const next: Record<string, string> = {};
      for (const [draftId, draft] of Object.entries(store.draftThreadsByThreadKey)) {
        next[draftId] = scopedThreadKey(scopeThreadRef(draft.environmentId, draft.threadId));
      }
      return next;
    }),
  );
  const promotedDraftRedirects = useComposerDraftStore((store) => store.promotedDraftRedirects);
  const [cacheState, setCacheState] = useState<WarmThreadCacheState>(EMPTY_WARM_THREAD_CACHE);

  const nextCacheState = reconcileWarmThreadCache(cacheState, {
    activeTarget: shownTarget,
    isInLiveServerShell: isInBaseServerShell,
    hiddenThreadKeys,
    draftExists: (draftId) => draftThreadKeyByDraftId[draftId] !== undefined,
    promotedDraftRedirect: (draftId) => promotedDraftRedirects[draftId] ?? null,
    draftIdForServerRef: (ref) => useComposerDraftStore.getState().getDraftIdByRef(ref),
    isServerThreadInvalid: isCachedServerThreadInvalid,
  });
  if (nextCacheState !== cacheState) {
    setCacheState(nextCacheState);
  }

  const activeRouteThreadKey =
    shownTarget === null
      ? null
      : shownTarget.kind === "server"
        ? scopedThreadKey(shownTarget.threadRef)
        : (draftThreadKeyByDraftId[shownTarget.draftId] ??
          (promotedDraftRedirects[shownTarget.draftId]
            ? scopedThreadKey(promotedDraftRedirects[shownTarget.draftId]!)
            : null));

  const warmThreadIds = new Set<ThreadId>();
  for (const entry of nextCacheState.entries) {
    if (entry.target.kind === "server") {
      warmThreadIds.add(entry.target.threadRef.threadId);
    } else {
      const draftKey = draftThreadKeyByDraftId[entry.target.draftId];
      const draftThreadId = draftKey
        ? parseScopedThreadKey(draftKey)?.threadId
        : promotedDraftRedirects[entry.target.draftId]?.threadId;
      if (draftThreadId !== undefined) {
        warmThreadIds.add(draftThreadId);
      }
    }
  }

  return {
    entries: nextCacheState.entries,
    activeRouteThreadKey,
    warmThreadIdsKey: JSON.stringify([...warmThreadIds].toSorted()),
  };
}

function ChatRouteLayout() {
  // Keep recent threads warm inside Activity boundaries so switching avoids DOM teardown and draft promotion keeps ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const {
    entries: warmThreads,
    activeRouteThreadKey,
    warmThreadIdsKey,
  } = useWarmThreadCache(shownTarget);
  const activeTargetKey = shownTarget ? warmThreadTargetKey(shownTarget) : null;
  const [optimisticBlobPreviews] = useState(createOptimisticBlobPreviews);
  const previousWarmThreadIdsRef = useRef<ReadonlySet<ThreadId>>(new Set());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks warm threads and revokes optimistic attachment blob URLs only when a thread leaves the warm Activity cache
  useEffect(() => {
    const current = new Set(JSON.parse(warmThreadIdsKey) as ThreadId[]);
    optimisticBlobPreviews.setRetainedThreads(current);
    for (const previousThreadId of previousWarmThreadIdsRef.current) {
      if (!current.has(previousThreadId)) {
        optimisticBlobPreviews.revokeThread(previousThreadId, current);
      }
    }
    previousWarmThreadIdsRef.current = current;
  }, [optimisticBlobPreviews, warmThreadIdsKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes any remaining optimistic attachment blob URLs when the chat layout unmounts
  useEffect(() => () => optimisticBlobPreviews.revokeAll(), [optimisticBlobPreviews]);

  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      <OptimisticBlobPreviewsContext value={optimisticBlobPreviews}>
        <ChatTerminalDrawerHost expectedActiveThreadKey={activeRouteThreadKey}>
          {warmThreads.map((entry) => {
            const isActive = entry.targetKey === activeTargetKey;
            return (
              <Activity key={entry.instanceKey} mode={isActive ? "visible" : "hidden"}>
                <ThreadRouteView
                  target={entry.target}
                  background={modalOpen || !isActive}
                  isActive={isActive}
                  promotedDraftId={entry.promotedDraftId ?? null}
                />
              </Activity>
            );
          })}
        </ChatTerminalDrawerHost>
      </OptimisticBlobPreviewsContext>
      {shownTarget ? null : modalOpen ? <SidebarInset className="h-dvh" /> : <Outlet />}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
