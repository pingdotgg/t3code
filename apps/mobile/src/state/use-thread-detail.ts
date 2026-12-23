import { useAtomValue } from "@effect/atom-react";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import type {
  EnvironmentThreadOutline,
  EnvironmentThreadStructure,
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentThreadDetails, environmentThreads, useEnvironmentThread } from "./threads";
import { useThreadSelection } from "./use-thread-selection";

const EMPTY_THREAD_PROJECTION_ATOM = Atom.make<EnvironmentThread | null>(null).pipe(
  Atom.withLabel("mobile-thread-projection:empty"),
);
const EMPTY_THREAD_STRUCTURE_ATOM = Atom.make<EnvironmentThreadStructure | null>(null).pipe(
  Atom.withLabel("mobile-thread-structure:empty"),
);
const EMPTY_THREAD_OUTLINE_ATOM = Atom.make<EnvironmentThreadOutline | null>(null).pipe(
  Atom.withLabel("mobile-thread-outline:empty"),
);
const EMPTY_VISIBLE_TURN_ITEMS_ATOM = Atom.make<
  OrchestrationV2ThreadProjection["visibleTurnItems"]
>(Object.freeze([])).pipe(Atom.withLabel("mobile-thread-visible-turn-items:empty"));
const EMPTY_QUIET_VISIBLE_TURN_ITEMS: ReadonlyArray<ThreadStructureVisibleTurnItem> = Object.freeze(
  [],
);
const EMPTY_VALUE_ATOM = Atom.make(null).pipe(Atom.withLabel("mobile-thread-value:empty"));
const EMPTY_QUIET_VISIBLE_TURN_ITEMS_ATOM = Atom.make(EMPTY_QUIET_VISIBLE_TURN_ITEMS).pipe(
  Atom.withLabel("mobile-thread-quiet-visible-turn-items:empty"),
);
const EMPTY_THREAD_STATUS_ATOM = Atom.make<EnvironmentThreadState["status"]>(
  EMPTY_ENVIRONMENT_THREAD_STATE.status,
).pipe(Atom.withLabel("mobile-thread-status:empty"));
const EMPTY_THREAD_ERROR_ATOM = Atom.make<EnvironmentThreadState["error"]>(Option.none()).pipe(
  Atom.withLabel("mobile-thread-error:empty"),
);
const EMPTY_THREAD_HISTORY_ATOM = Atom.make<EnvironmentThreadState["history"]>(
  EMPTY_ENVIRONMENT_THREAD_STATE.history,
).pipe(Atom.withLabel("mobile-thread-history:empty"));

export interface ThreadDetailTarget {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}

export function useSelectedThreadDetailState() {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useEnvironmentThread(
    selectedThreadDetailRef?.environmentId ?? null,
    selectedThreadDetailRef?.threadId ?? null,
  );
}

const EMPTY_THREAD_CACHE_READ_ATOM: Atom.Atom<boolean> = Atom.make(false).pipe(
  Atom.withLabel("mobile-thread-cache-read:empty"),
);
const threadDetailCacheReadAtom = Atom.family((key: string) => {
  const separator = key.indexOf("\0");
  const environmentId = key.slice(0, separator) as EnvironmentId;
  const threadId = key.slice(separator + 1) as ThreadId;
  return Atom.map(
    environmentThreads.stateAtom(environmentId, threadId),
    (result) => AsyncResult.isSuccess(result) && result.value !== EMPTY_ENVIRONMENT_THREAD_STATE,
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`mobile-thread-cache-read:${key}`));
});

export function useSelectedThreadDetailCacheRead(): boolean {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_THREAD_CACHE_READ_ATOM
      : threadDetailCacheReadAtom(
          `${selectedThreadDetailRef.environmentId}\0${selectedThreadDetailRef.threadId}`,
        ),
  );
}

export function useSelectedThreadDetailStatus(): EnvironmentThreadState["status"] {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_THREAD_STATUS_ATOM
      : environmentThreadDetails.statusAtom(selectedThreadDetailRef),
  );
}

export function useSelectedThreadDetailError(): EnvironmentThreadState["error"] {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_THREAD_ERROR_ATOM
      : environmentThreadDetails.errorOptionAtom(selectedThreadDetailRef),
  );
}

export function useSelectedThreadDetailHistory(): EnvironmentThreadState["history"] {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_THREAD_HISTORY_ATOM
      : environmentThreadDetails.historyAtom(selectedThreadDetailRef),
  );
}

function useThreadProjection(target: ThreadDetailTarget): EnvironmentThread | null {
  return useAtomValue(
    target.environmentId === null || target.threadId === null
      ? EMPTY_THREAD_PROJECTION_ATOM
      : environmentThreadDetails.threadAtom({
          environmentId: target.environmentId,
          threadId: target.threadId,
        }),
  );
}

/** Keeps its value through streamed text; runs, sessions, and item status still update. */
export function useQuietThreadStructure(
  ref: ScopedThreadRef | null,
): EnvironmentThreadStructure | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_STRUCTURE_ATOM : environmentThreadDetails.quietThreadAtom(ref),
  );
}

/** The structure without rows and nodes, held through tool starts and finishes; see ThreadOutline. */
export function useThreadOutline(ref: ScopedThreadRef | null): EnvironmentThreadOutline | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_OUTLINE_ATOM : environmentThreadDetails.threadOutlineAtom(ref),
  );
}

export function useSelectedThreadOutline(): EnvironmentThreadOutline | null {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadOutline(selectedThreadDetailRef);
}

/** One value of the structure, held while equal. `select` must keep its identity between renders. */
export function useThreadStructureValue<A>(
  ref: ScopedThreadRef | null,
  select: (structure: ThreadStructure | null) => A,
): A {
  const value = useAtomValue<A | null>(
    ref === null ? EMPTY_VALUE_ATOM : environmentThreadDetails.structureValueAtom(ref, select),
  );
  return ref === null ? select(null) : (value as A);
}

/** As `useThreadStructureValue`, over the rows `useQuietVisibleTurnItems` returns. */
export function useQuietVisibleTurnItemsValue<A>(
  ref: ScopedThreadRef | null,
  select: (rows: ReadonlyArray<ThreadStructureVisibleTurnItem>) => A,
): A {
  const value = useAtomValue<A | null>(
    ref === null
      ? EMPTY_VALUE_ATOM
      : environmentThreadDetails.quietVisibleTurnItemsValueAtom(ref, select),
  );
  return ref === null ? select(EMPTY_QUIET_VISIBLE_TURN_ITEMS) : (value as A);
}

export function useSelectedThreadProjection(): EnvironmentThread | null {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadProjection({
    environmentId: selectedThreadDetailRef?.environmentId ?? null,
    threadId: selectedThreadDetailRef?.threadId ?? null,
  });
}

function useThreadVisibleTurnItems(
  target: ThreadDetailTarget,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  return useAtomValue(
    target.environmentId === null || target.threadId === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.visibleTurnItemsAtom({
          environmentId: target.environmentId,
          threadId: target.threadId,
        }),
  );
}

export function useSelectedThreadVisibleTurnItems(): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadVisibleTurnItems({
    environmentId: selectedThreadDetailRef?.environmentId ?? null,
    threadId: selectedThreadDetailRef?.threadId ?? null,
  });
}

/** Keeps its value through streamed assistant text and reasoning deltas. */
export function useQuietVisibleTurnItems(
  ref: ScopedThreadRef | null,
): ReadonlyArray<ThreadStructureVisibleTurnItem> {
  return useAtomValue(
    ref === null
      ? EMPTY_QUIET_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.quietVisibleTurnItemsAtom(ref),
  );
}

/**
 * Keeps its value through streamed assistant and reasoning text; each streaming row reads
 * `assistantMessageTextAtom` or `reasoningTextAtom` directly.
 */
export function useTimelineVisibleTurnItems(
  ref: ScopedThreadRef | null,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  return useAtomValue(
    ref === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.isolatedTimelineVisibleTurnItemsAtom(ref),
  );
}

const EMPTY_WORKTREE_PATH_ATOM = Atom.make<string | null>(null);
const EMPTY_PENDING_REQUESTS_ATOM = Atom.make<PendingThreadRequests | null>(null);

export function useThreadWorktreePath(ref: ScopedThreadRef | null) {
  return useAtomValue(
    ref === null ? EMPTY_WORKTREE_PATH_ATOM : environmentThreadDetails.worktreePathAtom(ref),
  );
}

export function useSelectedThreadWorktreePath() {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadWorktreePath(selectedThreadDetailRef);
}

export function useSelectedThreadPendingRequests() {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_PENDING_REQUESTS_ATOM
      : environmentThreadDetails.pendingRequestsAtom(selectedThreadDetailRef),
  );
}
