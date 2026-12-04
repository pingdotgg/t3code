import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";

import {
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  sidebarStatusCountsAsWaiting,
} from "../components/Sidebar.logic";
import {
  readDispatchPairWaitingThreadKeys,
  type PairWaitingKind,
} from "../components/chat/pair/pairState";
import { readDispatchDecisionThreadKeys } from "../pluginCards/live/liveAtoms";

export interface WaitingContext {
  readonly localLastVisitedAt: string | undefined;
  /** Read from the live dispatch attention of the thread's environment when omitted. */
  readonly decisionThreadKeys?: ReadonlySet<string>;
  /** Read from the pair snapshot of the thread's environment when omitted. */
  readonly pairWaitingThreadKeys?: ReadonlyMap<string, PairWaitingKind>;
}

/** The sidebar header count's rule, so the jump lands only where the count says something waits. */
export function isThreadWaiting(thread: EnvironmentThreadShell, context: WaitingContext): boolean {
  const decisionThreadKeys =
    context.decisionThreadKeys ?? readDispatchDecisionThreadKeys([thread.environmentId]);
  const pairWaitingThreadKeys =
    context.pairWaitingThreadKeys ?? readDispatchPairWaitingThreadKeys([thread.environmentId]);
  return sidebarStatusCountsAsWaiting(
    resolveSidebarRowStatus({
      ...thread,
      // Partial shells omit runtime, which the status resolver reads as null or an object.
      runtime: thread.runtime ?? null,
      lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, context.localLastVisitedAt),
      hasDispatchDecision: decisionThreadKeys.has(threadShellKey(thread)),
      pairWaiting: pairWaitingThreadKeys.get(threadShellKey(thread)) ?? null,
    }),
  );
}

/** Pinned threads first, then the rest, each in sidebar order; archived threads are left out. */
export function orderJumpCandidates(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  const open = threads.filter((thread) => thread.archivedAt === null);
  return [
    ...sortPinnedThreadsByOrderKey(open.filter((thread) => thread.pinnedAt != null)),
    ...sortActiveThreadsByOrderKey(open.filter((thread) => thread.pinnedAt == null)),
  ];
}

export function threadShellKey(thread: EnvironmentThreadShell): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

/** The first waiting thread after the current one, wrapping; never the current thread. */
export function nextWaitingThread(
  ordered: ReadonlyArray<EnvironmentThreadShell>,
  isWaiting: (thread: EnvironmentThreadShell) => boolean,
  currentThreadKey: string | null,
): EnvironmentThreadShell | null {
  const currentIndex =
    currentThreadKey === null
      ? -1
      : ordered.findIndex((thread) => threadShellKey(thread) === currentThreadKey);
  const others = currentIndex === -1 ? ordered.length : ordered.length - 1;
  for (let step = 1; step <= others; step += 1) {
    const candidate = ordered[(currentIndex + step) % ordered.length];
    if (candidate !== undefined && isWaiting(candidate)) return candidate;
  }
  return null;
}
