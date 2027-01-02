import type { LegendListRef } from "@legendapp/list/react";
import { type RefObject, useLayoutEffect, useRef } from "react";
import { useStableCallback } from "./useStableCallback";

/** Refresh scroll-derived UI when layout changes without a scroll event. */
export function useLegendListRef(listRef: RefObject<LegendListRef | null>, onChange: () => void) {
  const notify = useStableCallback(onChange);
  return (list: LegendListRef | null) => {
    listRef.current = list;
    if (!list) return;
    const state = list.getState();
    const stops = [
      state.listen("totalSize", notify),
      state.listen("headerSize", notify),
      state.listen("footerSize", notify),
      state.listen("isAtStart", notify),
      state.listen("isAtEnd", notify),
    ];
    notify();
    return () => {
      for (const stop of stops) stop();
      listRef.current = null;
    };
  };
}

export function useResetLegendListScroll(
  listRef: RefObject<LegendListRef | null>,
  searchQuery: string | undefined,
  scope?: string,
) {
  const query = (searchQuery ?? "").trim();
  const previousRef = useRef({ query, scope });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets the virtualizer after it lays out new results in its data-change microtask
  useLayoutEffect(() => {
    const previous = previousRef.current;
    if (previous.query === query && previous.scope === scope) return;
    previousRef.current = { query, scope };
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      void listRef.current?.scrollToOffset({ offset: 0, animated: false });
    });
    return () => {
      cancelled = true;
    };
  }, [listRef, query, scope]);
}
