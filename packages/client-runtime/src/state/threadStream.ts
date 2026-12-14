import type {
  OrchestrationThreadHistoryPage,
  OrchestrationThreadProjection,
  OrchestrationThreadStreamItem,
} from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationBoundedSnapshot";

import {
  applyOrchestrationProjectionEvent,
  applyOrchestrationThreadTextDelta,
} from "./orchestrationProjection.ts";
import {
  mergeOlderHistoryIntoProjection,
  mergeOlderMessagesIntoProjection,
  mergeOlderSubagentsIntoProjection,
  mergeRestoredHistoryMessagesIntoProjection,
} from "./threadHistoryMerge.ts";

/**
 * A thread built from its stream alone, for a view with no environment connection of its own to
 * the thread: a guest page, or a linked environment's thread read through the link.
 */
export interface ThreadStreamState {
  /** The thread as the owner's client holds it, built with the same reducer. */
  readonly projection: OrchestrationThreadProjection | null;
  readonly sequence: number;
  /** Set while the snapshot is a window of a longer history, as the owner's client tracks it. */
  readonly partial: { readonly latestLocalTurnOrdinal: number | null } | null;
  /** Where "Load earlier turns" continues, or null once the whole thread is loaded. */
  readonly historyCursor: string | null;
}

export const initialThreadStreamState: ThreadStreamState = {
  projection: null,
  sequence: 0,
  partial: null,
  historyCursor: null,
};

/**
 * Applies the owner's thread stream the way the owner's client does (see EnvironmentThreadState):
 * a snapshot replaces the thread, and later events pass through the same projection reducer, once
 * each.
 */
export function applyThreadStreamItem(
  state: ThreadStreamState,
  item: OrchestrationThreadStreamItem,
): ThreadStreamState {
  if (item.kind === "snapshot") {
    return {
      projection: boundedSnapshotProjection(item),
      sequence: item.snapshotSequence,
      partial:
        item.hasMoreHistory === true || (item.historyCursor ?? null) !== null
          ? { latestLocalTurnOrdinal: item.latestLocalTurnOrdinal ?? null }
          : null,
      historyCursor: item.hasMoreHistory === true ? (item.historyCursor ?? null) : null,
    };
  }
  if (item.kind === "synchronized" || item.sequence <= state.sequence) return state;
  if (item.kind === "unknown-event") return { ...state, sequence: item.sequence };
  if (item.kind === "text-delta") {
    const projection = applyOrchestrationThreadTextDelta(
      state.projection,
      item,
      state.partial === null ? undefined : { partialTimeline: true, ...state.partial },
    );
    if (projection === null) return state;
    return {
      ...state,
      projection,
      sequence: item.sequence,
    };
  }
  const projection =
    applyOrchestrationProjectionEvent(
      state.projection,
      item.event,
      state.partial === null ? undefined : { partialTimeline: true, ...state.partial },
    ) ?? state.projection;
  const turnItem = item.event.type === "turn-item.updated" ? item.event.payload : null;
  const watermark = state.partial?.latestLocalTurnOrdinal ?? null;
  return {
    ...state,
    projection,
    sequence: item.sequence,
    partial:
      state.partial !== null &&
      turnItem !== null &&
      (watermark === null || turnItem.ordinal > watermark)
        ? { latestLocalTurnOrdinal: turnItem.ordinal }
        : state.partial,
  };
}

/** Merges a page of older turns, fetched from `cursor`, in front, as in the owner's view. */
export function applyThreadHistoryPage(
  state: ThreadStreamState,
  cursor: string,
  page: OrchestrationThreadHistoryPage,
): ThreadStreamState {
  // A snapshot since the request replaced the thread and its cursor.
  if (state.historyCursor !== cursor) return state;
  return prependThreadHistory(state, page, page.hasMoreHistory ? page.nextCursor : null);
}

/** Adds older timeline rows, subagents, and messages, with the cursor that follows them. */
export function prependThreadHistory(
  state: ThreadStreamState,
  history: Pick<OrchestrationThreadHistoryPage, "items" | "subagents" | "messages">,
  nextCursor: string | null,
): ThreadStreamState {
  if (state.projection === null) return state;
  return {
    ...state,
    projection: mergeRestoredHistoryMessagesIntoProjection(
      mergeOlderMessagesIntoProjection(
        mergeOlderSubagentsIntoProjection(
          mergeOlderHistoryIntoProjection(state.projection, history.items),
          history.subagents,
        ),
        history.messages,
      ),
      history.items,
    ),
    historyCursor: nextCursor,
  };
}
