import type { LegendListRef } from "@legendapp/list/react-native";
import { AsyncResult } from "effect/reactivity";
import { createContext, use, useEffect, useEffectEvent, useRef, useState } from "react";
import type { RefObject } from "react";

import { subscribeAppState } from "../../lib/appState";
import { updatePreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import {
  resolveThreadFeedPosition,
  threadFeedPositionHolds,
  type ThreadFeedPosition,
} from "./thread-feed-scroll-position";

const RESTORE_TIMEOUT_MS = 3000;

/** On for a feed that reopens where its reader left it, such as the bot's. */
export const ThreadFeedPositionMemoryContext = createContext(false);

// Positions left this session, null for the end. The preferences atom loads once, so it never
// shows what this session saved.
const leftPositions = new Map<string, ThreadFeedPosition | null>();

function leftPosition(threadKey: string): ThreadFeedPosition | null {
  const left = leftPositions.get(threadKey);
  if (left !== undefined) return left;
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.threadFeedPositions?.[threadKey] ?? null)
    : null;
}

function saveLeftPosition(threadKey: string, position: ThreadFeedPosition | null) {
  const previous = leftPositions.get(threadKey);
  if (
    previous !== undefined &&
    previous?.rowId === position?.rowId &&
    previous?.offsetWithinRow === position?.offsetWithinRow &&
    previous?.endRowId === position?.endRowId
  ) {
    return;
  }
  leftPositions.set(threadKey, position);
  // A failed write only costs the position after a restart; this session keeps it in memory.
  void updatePreferences((current) => {
    const { [threadKey]: _, ...others } = current.threadFeedPositions ?? {};
    return {
      threadFeedPositions: position === null ? others : { ...others, [threadKey]: position },
    };
  }).catch(() => undefined);
}

/**
 * Reopens a feed at the row its reader left, and remembers that row as they scroll. The feed
 * stays hidden until `onSettled`, so the restore never shows as a jump.
 */
export function useThreadFeedPositionMemory(input: {
  readonly listRef: RefObject<LegendListRef | null>;
  readonly threadKey: string;
  /** The list has placed this thread's rows. */
  readonly ready: boolean;
  /** Something else, such as a jump to a message, decides where the feed opens. */
  readonly overridden: boolean;
  /** `restored` is false when the feed opens at its end after all; see `threadFeedPositionHolds`. */
  readonly onSettled: (restored: boolean) => void;
}) {
  const enabled = use(ThreadFeedPositionMemoryContext);
  const { listRef, threadKey, ready, overridden } = input;
  const [opening, setOpening] = useState(() => ({
    threadKey,
    position: enabled ? leftPosition(threadKey) : null,
    restored: false,
  }));
  const target = opening.threadKey === threadKey ? opening.position : null;
  // What overrode the opening owns it for good; the feed must not return here after it.
  if (target !== null && overridden) setOpening({ threadKey, position: null, restored: false });
  const left = useRef<{
    readonly threadKey: string;
    readonly position: ThreadFeedPosition | null;
  } | null>(null);
  const onSettled = useEffectEvent(input.onSettled);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native list to the remembered row once the list has placed this thread's rows
  useEffect(() => {
    if (target === null || !ready || overridden) return;
    let finished = false;
    const finish = (restored: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(giveUp);
      setOpening({ threadKey, position: null, restored });
      onSettled(restored);
    };
    // A scroll that never settles must not leave the feed hidden.
    const giveUp = setTimeout(() => finish(true), RESTORE_TIMEOUT_MS);
    const list = listRef.current;
    const holds = !!list && threadFeedPositionHolds(list.getState().data, target);
    void Promise.resolve(
      holds
        ? list.scrollToKey({
            key: target.rowId,
            viewPosition: 0,
            viewOffset: -target.offsetWithinRow,
            animated: false,
          })
        : undefined,
    ).then(() => finish(holds));
    return () => {
      finished = true;
      clearTimeout(giveUp);
    };
  }, [target, ready, overridden, listRef, threadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves the position when the app leaves the foreground and when the feed closes
  useEffect(() => {
    if (!enabled) return;
    const save = () => {
      if (left.current) saveLeftPosition(left.current.threadKey, left.current.position);
    };
    const stop = subscribeAppState(save);
    return () => {
      stop();
      save();
    };
  }, [enabled]);

  return {
    /** The feed still has to scroll to the remembered row. */
    restoring: target !== null && !overridden,
    /** The feed opened at the remembered row, so no other opening applies. */
    restored: opening.threadKey === threadKey && opening.restored,
    /** Call on scroll once the feed is shown. */
    remember: () => {
      if (!enabled) return;
      const list = listRef.current;
      const state = list?.getState();
      if (!list || state?.dataKey !== threadKey) return;
      const position = resolveThreadFeedPosition(state, list.anchorVisibleContent({ hold: false }));
      if (position !== undefined) left.current = { threadKey, position };
    },
  };
}
