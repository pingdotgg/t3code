import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isListedThreadLineage } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import type { AtomRegistry } from "effect/reactivity";

import { msg } from "gt-react";

import { useComposerDraftStore } from "../composerDraftStore";
import { createLiveRegion } from "../hooks/useLiveRegion";
import { m } from "../i18n/messages";
import { liveShellEnvironmentIdsAtom } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import { resolveActiveThreadRouteRef, resolveThreadRouteTarget } from "../threadRoutes";
import {
  type BackgroundThreadMemory,
  type BackgroundThreadSnapshot,
  type InitialTitleFailureMemory,
  nextBackgroundThreadAnnouncement,
  nextInitialTitleFailures,
  resolveBackgroundThreadRequest,
  resolveBackgroundThreadRunStatus,
  resolveInitialTitleFailure,
} from "./backgroundThreadAnnouncement";
import { stackedThreadToast, toastManager } from "./ui/toast";

const backgroundThreadLiveRegion = createLiveRegion();
const attachBackgroundThreadRegion = backgroundThreadLiveRegion.attach;

function readOpenThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

/** Speaks status changes for threads other than the open one, for the life of the app. */
export function startBackgroundThreadAnnouncements(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  let memory: BackgroundThreadMemory = new Map();
  let initialTitleFailureMemory: InitialTitleFailureMemory = new Map();
  let openThreadKey = readOpenThreadKey(router);

  const update = () => {
    const threads = registry.get(environmentThreadShells.quietThreadShellsAtom);
    const liveEnvironmentIds = registry.get(liveShellEnvironmentIdsAtom);
    const now = new Date().toISOString();
    const snapshots: BackgroundThreadSnapshot[] = [];
    // Title failures collect before the listed-thread filter: side chats get
    // initial title generation too, even though their runs announce via the parent.
    const titleFailureThreads: Array<
      Pick<BackgroundThreadSnapshot, "key" | "title" | "initialTitleFailure">
    > = [];
    for (const thread of threads) {
      if (thread.archivedAt !== null) continue;
      if (!liveEnvironmentIds.has(thread.environmentId)) continue;
      titleFailureThreads.push({
        key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        title: thread.title,
        initialTitleFailure: resolveInitialTitleFailure(thread),
      });
      // Subagents and side chats have no row of their own; their requests surface on the parent.
      if (!isListedThreadLineage(thread.lineage)) continue;
      snapshots.push({
        key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        title: thread.title,
        ...resolveBackgroundThreadRequest(thread),
        runId: thread.latestRun?.runId ?? null,
        runStatus: resolveBackgroundThreadRunStatus(thread),
        activeRunId: thread.runtime?.activeRunId ?? null,
        snoozed: effectiveSnoozed(thread, { now }),
      });
    }
    const next = nextBackgroundThreadAnnouncement(memory, snapshots, openThreadKey);
    memory = next.memory;
    if (next.announcement !== null) backgroundThreadLiveRegion.announce(next.announcement);
    const titleFailures = nextInitialTitleFailures(
      initialTitleFailureMemory,
      titleFailureThreads,
    );
    initialTitleFailureMemory = titleFailures.memory;
    for (const failure of titleFailures.failures) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Title generation failed.")),
          description: failure.message ?? m(msg("Title generation failed.")),
        }),
      );
    }
  };

  // The draft store changes on every keystroke; only a new open thread matters here.
  const updateOpenThread = () => {
    const next = readOpenThreadKey(router);
    if (next === openThreadKey) return;
    openThreadKey = next;
    update();
  };

  const unsubscribes = [
    registry.subscribe(environmentThreadShells.quietThreadShellsAtom, update),
    registry.subscribe(liveShellEnvironmentIdsAtom, update),
    router.subscribe("onResolved", updateOpenThread),
    useComposerDraftStore.subscribe(updateOpenThread),
  ];
  update();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

/**
 * The region the background announcements are spoken through. It lives outside
 * the sidebar because a collapsed sidebar is inert, which silences its rows.
 */
export function BackgroundThreadAnnouncer() {
  // No role="status": Orca 50 maps it to a status bar in Chromium and drops its updates.
  return <div ref={attachBackgroundThreadRegion} aria-live="polite" className="sr-only" />;
}
