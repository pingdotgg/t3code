import type { LegendListRef } from "@legendapp/list/react-native";
import {
  memo,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { View } from "react-native";

export const THREAD_LIST_SHELF_SPACER_KEY = "v2-shelf-spacer";

export interface ThreadListV2ShelfSpacerItem {
  readonly type: "v2-shelf-spacer";
  readonly key: typeof THREAD_LIST_SHELF_SPACER_KEY;
}

const SHELF_SPACER_ITEM: ThreadListV2ShelfSpacerItem = {
  type: "v2-shelf-spacer",
  key: THREAD_LIST_SHELF_SPACER_KEY,
};

function isShelfHeaderItem(item: { readonly type: string; readonly position?: string }): boolean {
  return (
    (item.type === "v2-working-shelf" && item.position !== "top") ||
    item.type === "v2-snoozed-shelf" ||
    item.type === "v2-settled-shelf"
  );
}

/** Places a single anchor spacer right before the first shelf header so shelves sit at the bottom when content is short. */
export function insertThreadListShelfSpacer<T extends { readonly type: string }>(
  items: ReadonlyArray<T>,
): ReadonlyArray<T | ThreadListV2ShelfSpacerItem> {
  const firstShelfIndex = items.findIndex(isShelfHeaderItem);
  if (firstShelfIndex < 0) return items;
  return [...items.slice(0, firstShelfIndex), SHELF_SPACER_ITEM, ...items.slice(firstShelfIndex)];
}

export function computeThreadListShelfSpacerHeight(input: {
  readonly scrollLength: number;
  readonly contentLength: number;
  readonly spacerInContent: number;
  readonly nativeTopInset: number;
}): number {
  if (!(input.scrollLength > 0)) return 0;
  // LegendList's contentLength already includes its header, footer, padding and bottom inset.
  const availableHeight = Math.max(0, input.scrollLength - input.nativeTopInset);
  const nonSpacerContent = Math.max(0, input.contentLength - input.spacerInContent);
  return Math.max(0, Math.floor(availableHeight - nonSpacerContent));
}

export interface ThreadListShelfAnchorStore {
  readonly getSnapshot: () => number;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setHeight: (height: number) => void;
}

function createThreadListShelfAnchorStore(): ThreadListShelfAnchorStore {
  let height = 0;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => height,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setHeight: (nextHeight) => {
      if (nextHeight === height) return;
      height = nextHeight;
      for (const listener of listeners) listener();
    },
  };
}

function syncThreadListShelfAnchor(input: {
  readonly list: LegendListRef | null;
  readonly store: ThreadListShelfAnchorStore;
  readonly syncingRef: RefObject<boolean>;
  readonly estimatedItemSize: number;
  readonly nativeTopInset: number;
}) {
  if (input.syncingRef.current) return;
  const { list, store } = input;
  if (!list) return;
  const state = list.getState();
  const spacerIndex = state.indexByKey(THREAD_LIST_SHELF_SPACER_KEY);
  if (spacerIndex === undefined) {
    store.setHeight(0);
    return;
  }
  if (!(state.scrollLength > 0)) return;
  const measuredSpacer = state.sizes.get(THREAD_LIST_SHELF_SPACER_KEY);
  const spacerStart = state.positionAtIndex(spacerIndex);
  const nextItemStart = state.positionAtIndex(spacerIndex + 1);
  const spacerInContent =
    measuredSpacer !== undefined
      ? measuredSpacer
      : spacerStart !== undefined && nextItemStart !== undefined
        ? Math.max(0, nextItemStart - spacerStart)
        : input.estimatedItemSize;
  const nextHeight = computeThreadListShelfSpacerHeight({
    scrollLength: state.scrollLength,
    contentLength: state.contentLength,
    spacerInContent,
    nativeTopInset: input.nativeTopInset,
  });
  if (measuredSpacer === nextHeight && store.getSnapshot() === nextHeight) return;
  input.syncingRef.current = true;
  try {
    store.setHeight(nextHeight);
    if (measuredSpacer !== nextHeight) {
      list.setItemSize(THREAD_LIST_SHELF_SPACER_KEY, { width: 0, height: nextHeight });
    }
  } finally {
    input.syncingRef.current = false;
  }
}

export function useThreadListShelfAnchor(input: {
  readonly listRef: RefObject<LegendListRef | null>;
  readonly listMounted: boolean;
  readonly estimatedItemSize: number;
  readonly nativeTopInset: number;
  readonly paddingBottom: number;
  readonly hasShelves: boolean;
}): {
  readonly store: ThreadListShelfAnchorStore;
  readonly sync: () => void;
} {
  const [store] = useState(createThreadListShelfAnchorStore);
  const syncingRef = useRef(false);
  const { listRef, listMounted, estimatedItemSize, nativeTopInset, paddingBottom, hasShelves } =
    input;

  const sync = () => {
    syncThreadListShelfAnchor({
      list: listRef.current,
      store,
      syncingRef,
      estimatedItemSize,
      nativeTopInset,
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to LegendList size changes so the shelf spacer tracks viewport and content height without per-frame scroll work
  useLayoutEffect(() => {
    if (!listMounted || !hasShelves) {
      store.setHeight(0);
      return;
    }
    const state = listRef.current?.getState();
    if (!state) return;
    let pending = false;
    let disposed = false;
    // LegendList publishes size signals inside its layout batch. Resize after the batch completes.
    const scheduleSync = () => {
      if (pending || syncingRef.current) return;
      pending = true;
      queueMicrotask(() => {
        pending = false;
        if (!disposed) sync();
      });
    };
    if (Number.isFinite(paddingBottom)) scheduleSync();
    const stops = [
      state.listen("totalSize", scheduleSync),
      state.listen("headerSize", scheduleSync),
      state.listen("footerSize", scheduleSync),
    ];
    return () => {
      disposed = true;
      for (const stop of stops) stop();
    };
  }, [listMounted, hasShelves, listRef, paddingBottom, store, sync]);

  return { store, sync };
}

export const ThreadListV2ShelfSpacer = memo(function ThreadListV2ShelfSpacer(props: {
  readonly store: ThreadListShelfAnchorStore;
}) {
  const height = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot);
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{ height }}
    />
  );
});
