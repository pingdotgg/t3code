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
import {
  computeThreadListShelfSpacerHeight,
  insertThreadListShelfSpacer,
  isShelfHeaderItem,
  measureExpandedShelfContent,
  resolveThreadListShelfExpandScrollTarget,
  THREAD_LIST_SHELF_SPACER_KEY,
  type ShelfAnchorListItem,
  type ThreadListShelfSpacerItem,
} from "./thread-list-shelf-anchor.logic";

export { insertThreadListShelfSpacer, type ThreadListShelfSpacerItem };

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
  readonly pendingExpandKeyRef: RefObject<string | null>;
  readonly pendingScrollFrameRef: RefObject<number | null>;
  readonly expandedFooterHeight: number;
  readonly awaitingExpandedFooter: boolean;
  readonly estimatedItemSize: number;
  readonly nativeTopInset: number;
  readonly paddingBottom: number;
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
  const data = state.data as ReadonlyArray<ShelfAnchorListItem>;
  const measuredSpacer = state.sizes.get(THREAD_LIST_SHELF_SPACER_KEY);
  const spacerStart = state.positionAtIndex(spacerIndex);
  const nextItemStart = state.positionAtIndex(spacerIndex + 1);
  const spacerInContent =
    measuredSpacer !== undefined
      ? measuredSpacer
      : spacerStart !== undefined && nextItemStart !== undefined
        ? Math.max(0, nextItemStart - spacerStart)
        : input.estimatedItemSize;
  const averageItemSizes = state.getAverageItemSizes();
  const expandedShelfContent = measureExpandedShelfContent({
    data,
    spacerIndex,
    positionAtIndex: state.positionAtIndex,
    sizeAtIndex: state.sizeAtIndex,
    estimatedItemSize: input.estimatedItemSize,
    averageItemSizes,
    expandedFooterHeight: input.expandedFooterHeight,
  });
  const nextHeight = computeThreadListShelfSpacerHeight({
    scrollLength: state.scrollLength,
    contentLength: state.contentLength,
    spacerInContent,
    expandedShelfContent,
    nativeTopInset: input.nativeTopInset,
  });
  if (measuredSpacer !== nextHeight || store.getSnapshot() !== nextHeight) {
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

  const pendingExpandKey = input.pendingExpandKeyRef.current;
  if (pendingExpandKey === null) return;
  const pendingIndex = data.findIndex((item) => item.key === pendingExpandKey);
  if (pendingIndex < 0) return;
  const pendingShelf = data[pendingIndex];
  if (!pendingShelf || !isShelfHeaderItem(pendingShelf) || pendingShelf.expanded !== true) {
    return;
  }
  const nextRow = data[pendingIndex + 1];
  if (!nextRow || isShelfHeaderItem(nextRow)) {
    return;
  }
  if (pendingExpandKey === "list-settled-shelf" && input.awaitingExpandedFooter) {
    return;
  }
  const scrollTarget = resolveThreadListShelfExpandScrollTarget({
    data,
    shelfKey: pendingExpandKey,
    positionAtIndex: state.positionAtIndex,
    sizeAtIndex: state.sizeAtIndex,
    estimatedItemSize: input.estimatedItemSize,
    averageItemSizes,
    scroll: state.scroll,
    scrollLength: state.scrollLength,
    contentLength: state.contentLength,
    nativeTopInset: input.nativeTopInset,
    paddingBottom: input.paddingBottom,
    expandedFooterHeight: input.expandedFooterHeight,
  });
  if (scrollTarget === null) {
    input.pendingExpandKeyRef.current = null;
    if (input.pendingScrollFrameRef.current !== null) {
      cancelAnimationFrame(input.pendingScrollFrameRef.current);
      input.pendingScrollFrameRef.current = null;
    }
    return;
  }
  if (input.pendingScrollFrameRef.current !== null) {
    cancelAnimationFrame(input.pendingScrollFrameRef.current);
  }
  input.pendingScrollFrameRef.current = requestAnimationFrame(() => {
    input.pendingScrollFrameRef.current = null;
    input.pendingExpandKeyRef.current = null;
    void list.scrollToIndex({
      index: scrollTarget.index,
      viewPosition: scrollTarget.viewPosition,
      viewOffset: scrollTarget.viewOffset,
      animated: true,
    });
  });
}

export function useThreadListShelfAnchor(input: {
  readonly listRef: RefObject<LegendListRef | null>;
  readonly listMounted: boolean;
  readonly estimatedItemSize: number;
  readonly nativeTopInset: number;
  readonly paddingBottom: number;
  readonly hasShelves: boolean;
  readonly hasExpandedFooter?: boolean;
}): {
  readonly store: ThreadListShelfAnchorStore;
  readonly sync: () => void;
  readonly notifyShelfToggle: (shelfKey: string, nextExpanded: boolean) => void;
  readonly setExpandedFooterHeight: (height: number) => void;
} {
  const [store] = useState(createThreadListShelfAnchorStore);
  const syncingRef = useRef(false);
  const pendingExpandKeyRef = useRef<string | null>(null);
  const pendingScrollFrameRef = useRef<number | null>(null);
  const expandedFooterHeightRef = useRef(0);
  const expandedFooterMeasuredRef = useRef(false);
  const {
    listRef,
    listMounted,
    estimatedItemSize,
    nativeTopInset,
    paddingBottom,
    hasShelves,
    hasExpandedFooter = false,
  } = input;

  const sync = () => {
    syncThreadListShelfAnchor({
      list: listRef.current,
      store,
      syncingRef,
      pendingExpandKeyRef,
      pendingScrollFrameRef,
      expandedFooterHeight: hasExpandedFooter ? expandedFooterHeightRef.current : 0,
      awaitingExpandedFooter: hasExpandedFooter && !expandedFooterMeasuredRef.current,
      estimatedItemSize,
      nativeTopInset,
      paddingBottom,
    });
  };

  const notifyShelfToggle = (shelfKey: string, nextExpanded: boolean) => {
    if (nextExpanded) {
      pendingExpandKeyRef.current = shelfKey;
    } else if (pendingExpandKeyRef.current === shelfKey) {
      pendingExpandKeyRef.current = null;
      if (pendingScrollFrameRef.current !== null) {
        cancelAnimationFrame(pendingScrollFrameRef.current);
        pendingScrollFrameRef.current = null;
      }
    }
  };

  const setExpandedFooterHeight = (height: number) => {
    const nextHeight = Number.isFinite(height) ? Math.max(0, height) : 0;
    const wasMeasured = expandedFooterMeasuredRef.current;
    expandedFooterMeasuredRef.current = true;
    if (wasMeasured && expandedFooterHeightRef.current === nextHeight) return;
    expandedFooterHeightRef.current = nextHeight;
    sync();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to LegendList size changes so the shelf spacer tracks viewport and content height without per-frame scroll work
  useLayoutEffect(() => {
    if (!hasExpandedFooter) {
      expandedFooterMeasuredRef.current = false;
      expandedFooterHeightRef.current = 0;
    }
    if (!listMounted || !hasShelves) {
      pendingExpandKeyRef.current = null;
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
      if (pendingScrollFrameRef.current !== null) {
        cancelAnimationFrame(pendingScrollFrameRef.current);
        pendingScrollFrameRef.current = null;
      }
      for (const stop of stops) stop();
    };
  }, [listMounted, hasShelves, hasExpandedFooter, listRef, paddingBottom, store, sync]);

  return { store, sync, notifyShelfToggle, setExpandedFooterHeight };
}

export const ThreadListShelfSpacer = memo(function ThreadListShelfSpacer(props: {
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
