import { useAtomValue } from "@effect/atom-react";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import type {
  EnvironmentThreadStructure,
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
import { Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { useMemo } from "react";

import { environmentThreadDetails } from "./threads";
import { useThreadSelection } from "./use-thread-selection";

const EMPTY_THREAD_PROJECTION_ATOM = Atom.make<EnvironmentThread | null>(null).pipe(
  Atom.withLabel("mobile-thread-projection:empty"),
);
const EMPTY_THREAD_STRUCTURE_ATOM = Atom.make<EnvironmentThreadStructure | null>(null).pipe(
  Atom.withLabel("mobile-thread-structure:empty"),
);
const EMPTY_VISIBLE_TURN_ITEMS_ATOM = Atom.make<
  OrchestrationV2ThreadProjection["visibleTurnItems"]
>(Object.freeze([])).pipe(Atom.withLabel("mobile-thread-visible-turn-items:empty"));

export interface ThreadDetailTarget {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}

type HistoryMeta = EnvironmentThreadState["history"];
type HistoryControls = Pick<HistoryMeta, "hasMoreHistory" | "loading" | "error" | "gaps">;

function historyControls({ hasMoreHistory, loading, error, gaps }: HistoryMeta): HistoryControls {
  return { hasMoreHistory, loading, error, gaps };
}

const NO_THREAD_ATOMS = {
  loaded: Atom.make(false),
  status: Atom.make(EMPTY_ENVIRONMENT_THREAD_STATE.status),
  error: Atom.make(Option.getOrNull(EMPTY_ENVIRONMENT_THREAD_STATE.error)),
  history: Atom.make(historyControls(EMPTY_ENVIRONMENT_THREAD_STATE.history)),
};
const threadLoadedAtom = Atom.family((state: Atom.Atom<EnvironmentThreadState>) =>
  Atom.make((get) => get(state) !== EMPTY_ENVIRONMENT_THREAD_STATE).pipe(Atom.setIdleTTL(0)),
);

// The history meta also moves its turn watermark on most streamed items; readers only need these.
const threadHistoryControlsAtom = Atom.family((history: Atom.Atom<HistoryMeta>) => {
  let previous: HistoryControls | null = null;
  return Atom.make((get) => {
    const next = historyControls(get(history));
    if (
      previous === null ||
      previous.hasMoreHistory !== next.hasMoreHistory ||
      previous.loading !== next.loading ||
      previous.error !== next.error ||
      previous.gaps !== next.gaps
    ) {
      previous = next;
    }
    return previous;
  }).pipe(Atom.setIdleTTL(0));
});

/**
 * The open thread's load state without its detail, which every streamed update replaces. `loaded`
 * is false until a cached or live copy arrives.
 */
export function useSelectedThreadDetailStatus() {
  const { selectedThreadDetailRef: ref } = useThreadSelection();
  const loaded = useAtomValue(
    ref === null
      ? NO_THREAD_ATOMS.loaded
      : threadLoadedAtom(environmentThreadDetails.stateAtom(ref)),
  );
  const status = useAtomValue(
    ref === null ? NO_THREAD_ATOMS.status : environmentThreadDetails.statusAtom(ref),
  );
  const errorValue = useAtomValue(
    ref === null ? NO_THREAD_ATOMS.error : environmentThreadDetails.errorAtom(ref),
  );
  const history = useAtomValue(
    ref === null
      ? NO_THREAD_ATOMS.history
      : threadHistoryControlsAtom(environmentThreadDetails.historyAtom(ref)),
  );
  // Callers compare errors by identity to tell a new failure from one they already saw.
  const error = useMemo(() => Option.fromNullishOr(errorValue), [errorValue]);
  return { loaded, status, error, history };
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

const EMPTY_QUIET_VISIBLE_TURN_ITEMS_ATOM = Atom.make<
  ReadonlyArray<ThreadStructureVisibleTurnItem>
>(Object.freeze([])).pipe(Atom.withLabel("mobile-thread-quiet-visible-turn-items:empty"));

/** The visible rows without streamed text, holding through streaming like the quiet structure. */
export function useQuietThreadVisibleTurnItems(
  ref: ScopedThreadRef | null,
): ReadonlyArray<ThreadStructureVisibleTurnItem> {
  return useAtomValue(
    ref === null
      ? EMPTY_QUIET_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.quietVisibleTurnItemsAtom(ref),
  );
}

export function useSelectedThreadProjection(): EnvironmentThread | null {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadProjection({
    environmentId: selectedThreadDetailRef?.environmentId ?? null,
    threadId: selectedThreadDetailRef?.threadId ?? null,
  });
}

const EMPTY_ASSISTANT_MESSAGE_TEXT_ATOM = Atom.make<string | null>(null).pipe(
  Atom.withLabel("mobile-assistant-message-text:empty"),
);

/**
 * The open thread's rows for its feed. Unless `followText`, they hold while only a streaming
 * reply's text grows, and that reply's row reads its text with useAssistantMessageText.
 */
export function useSelectedThreadFeedTurnItems(
  followText: boolean,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const { selectedThreadDetailRef: ref } = useThreadSelection();
  return useAtomValue(
    ref === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : followText
        ? environmentThreadDetails.visibleTurnItemsAtom(ref)
        : environmentThreadDetails.timelineVisibleTurnItemsAtom(ref),
  );
}

/** One assistant message's live text, or null when the thread does not hold the item. */
export function useAssistantMessageText(
  ref: ScopedThreadRef | null,
  itemId: string | undefined,
): string | null {
  return useAtomValue(
    ref === null || itemId === undefined
      ? EMPTY_ASSISTANT_MESSAGE_TEXT_ATOM
      : environmentThreadDetails.assistantMessageTextAtom(ref, itemId),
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
