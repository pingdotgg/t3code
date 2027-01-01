import type { LegendListRef } from "@legendapp/list/react-native";
import { useEffect, useRef, type RefObject } from "react";

import { useStableCallback } from "../../lib/useStableCallback";

function scrollToKey(
  list: LegendListRef | null,
  items: ReadonlyArray<{ readonly key: string }>,
  key: string,
  topInset: number,
): boolean {
  const index = items.findIndex((item) => item.key === key);
  if (index < 0) return false;
  void list?.scrollToIndex({ index, animated: true, viewPosition: 0, viewOffset: topInset });
  return true;
}

/** Opens the Working section if needed and scrolls to a boring-mode folder's project label in it. */
export function useWorkingProjectJump(input: {
  readonly listRef: RefObject<LegendListRef | null>;
  readonly items: ReadonlyArray<{ readonly key: string }>;
  readonly workingShelfExpanded: boolean;
  readonly toggleWorkingShelf: () => void;
  /** What covers the list's top without LegendList knowing, as an automatic content inset does. */
  readonly topInset?: number;
}) {
  const { listRef, items, workingShelfExpanded, toggleWorkingShelf, topInset = 0 } = input;
  const pendingKey = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native list once the opened Working section lists the label
  useEffect(() => {
    const key = pendingKey.current;
    if (key === null || !workingShelfExpanded) return;
    pendingKey.current = null;
    scrollToKey(listRef.current, items, key, topInset);
  }, [items, workingShelfExpanded, listRef, topInset]);
  // List rows keep the callback they first rendered with, so it must read the latest state.
  return useStableCallback((folderKey: string) => {
    const key = `list-working-project:${folderKey}`;
    if (workingShelfExpanded) {
      scrollToKey(listRef.current, items, key, topInset);
      return;
    }
    pendingKey.current = key;
    toggleWorkingShelf();
  });
}
