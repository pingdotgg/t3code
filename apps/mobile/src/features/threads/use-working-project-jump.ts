import type { LegendListRef } from "@legendapp/list/react-native";
import { useEffect, useRef, type RefObject } from "react";

function scrollToKey(
  list: LegendListRef | null,
  items: ReadonlyArray<{ readonly key: string }>,
  key: string,
): boolean {
  const index = items.findIndex((item) => item.key === key);
  if (index < 0) return false;
  void list?.scrollToIndex({ index, animated: true, viewPosition: 0 });
  return true;
}

/** Opens the Working section if needed and scrolls to a boring-mode folder's project label in it. */
export function useWorkingProjectJump(input: {
  readonly listRef: RefObject<LegendListRef | null>;
  readonly items: ReadonlyArray<{ readonly key: string }>;
  readonly workingShelfExpanded: boolean;
  readonly toggleWorkingShelf: () => void;
}) {
  const { listRef, items, workingShelfExpanded, toggleWorkingShelf } = input;
  const pendingKey = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native list once the opened Working section lists the label
  useEffect(() => {
    const key = pendingKey.current;
    if (key === null || !workingShelfExpanded) return;
    pendingKey.current = null;
    scrollToKey(listRef.current, items, key);
  }, [items, workingShelfExpanded, listRef]);
  return (folderKey: string) => {
    const key = `list-working-project:${folderKey}`;
    if (workingShelfExpanded) {
      scrollToKey(listRef.current, items, key);
      return;
    }
    pendingKey.current = key;
    toggleWorkingShelf();
  };
}
