import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useLegendListRef } from "~/hooks/useLegendListRef";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { ComboboxListVirtualized } from "./ui/combobox";
import { getVirtualizedScrollFadeClassName } from "./ui/scroll-area";

const LIST_VERTICAL_PADDING = 4;
const DEFAULT_ESTIMATED_ITEM_SIZE = 32;
const MAX_LIST_HEIGHT = 320;
const DEFAULT_DRAW_DISTANCE = 160;
const LIST_STYLE = {
  paddingTop: LIST_VERTICAL_PADDING,
  paddingBottom: LIST_VERTICAL_PADDING,
} as const;
const VIRTUALIZED_COMBOBOX_SCROLL_MARGIN = { start: 24, end: 24 } as const;

interface HighlightSnapshot {
  readonly key: string | null;
  readonly index: number;
}

const EMPTY_HIGHLIGHT: HighlightSnapshot = { key: null, index: -1 };

// Keeps live highlight state outside the parent menu so pointer hover never re-renders the popup.
class VirtualizedComboboxHighlightStore {
  private current: HighlightSnapshot = EMPTY_HIGHLIGHT;
  private readonly listeners = new Set<() => void>();

  readonly getSnapshot = (): HighlightSnapshot => this.current;

  readonly getKey = (): string | null => this.current.key;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  set(key: string | null, index: number): void {
    const nextIndex = key !== null && index >= 0 ? index : -1;
    const nextKey = nextIndex >= 0 ? key : null;
    if (this.current.key === nextKey && this.current.index === nextIndex) {
      return;
    }
    this.current = nextIndex < 0 ? EMPTY_HIGHLIGHT : { key: nextKey, index: nextIndex };
    for (const listener of this.listeners) {
      listener();
    }
  }

  readonly clear = (): void => {
    this.set(null, -1);
  };
}

// LegendList never unmounts a filtered-out row whose key is empty, as a "Default" option's value is.
function itemKey(value: string) {
  return `item:${value}`;
}

function resolvePinnedIndex(items: readonly string[], highlight: HighlightSnapshot): number {
  if (highlight.key === null) return -1;
  if (items[highlight.index] === highlight.key) return highlight.index;
  return items.indexOf(highlight.key);
}

function scrollVirtualizedComboboxIndexIntoView(list: LegendListRef | null, index: number) {
  if (!list || index < 0) return;
  if (index === 0) {
    void list.scrollToOffset({ offset: 0, animated: false });
    return;
  }
  void list.scrollIndexIntoView({
    index,
    animated: false,
    viewportMargin: VIRTUALIZED_COMBOBOX_SCROLL_MARGIN,
  });
}

export interface VirtualizedComboboxController {
  readonly listRef: RefObject<LegendListRef | null>;
  readonly getHighlightedKey: () => string | null;
  readonly clearHighlight: () => void;
  readonly onItemHighlighted: (
    open: boolean,
    key: string | undefined,
    eventDetails: { readonly index: number; readonly reason: string },
  ) => void;
  readonly subscribeHighlight: (listener: () => void) => () => void;
  readonly getHighlightSnapshot: () => HighlightSnapshot;
}

/**
 * Coordinates LegendList scrolling and live highlighted-row pinning for a virtualized Combobox
 * without storing highlight state in the parent menu.
 */
export function useVirtualizedCombobox(): VirtualizedComboboxController {
  const listRef = useRef<LegendListRef | null>(null);
  const [highlightStore] = useState(() => new VirtualizedComboboxHighlightStore());

  return {
    listRef,
    getHighlightedKey: highlightStore.getKey,
    clearHighlight: highlightStore.clear,
    onItemHighlighted: (open, key, eventDetails) => {
      highlightStore.set(typeof key === "string" ? key : null, eventDetails.index);
      if (!open || eventDetails.index < 0 || eventDetails.reason === "pointer") {
        return;
      }
      scrollVirtualizedComboboxIndexIntoView(listRef.current, eventDetails.index);
    },
    subscribeHighlight: highlightStore.subscribe,
    getHighlightSnapshot: highlightStore.getSnapshot,
  };
}

export interface VirtualizedComboboxListProps {
  readonly items: readonly string[];
  readonly controller: VirtualizedComboboxController;
  readonly getItemType?: ((item: string, index: number) => string) | undefined;
  readonly renderItem: (item: string, index: number) => ReactNode;
  readonly extraData?: unknown;
  /** Estimated row height in px used for first-frame sizing before measurement. */
  readonly estimatedItemSize?: number;
  /** Index to bring into view on open when reopening with a deep selection. */
  readonly initialSelectedIndex?: number;
  /** Current search query; transitions reset scroll to top while filtering. */
  readonly searchQuery?: string;
  readonly "aria-multiselectable"?: boolean;
  readonly "aria-label"?: string;
}

/**
 * Virtualized list body for searchable Combobox popups.
 * Sizes compactly for short lists, opens directly at deep selections, pins the active option,
 * and tracks scroll fades.
 */
export function VirtualizedComboboxList(props: VirtualizedComboboxListProps) {
  if (props.items.length === 0) return null;
  return <VirtualizedComboboxListInner {...props} />;
}

function VirtualizedComboboxListInner({
  items,
  controller,
  getItemType,
  renderItem,
  extraData,
  estimatedItemSize = DEFAULT_ESTIMATED_ITEM_SIZE,
  initialSelectedIndex,
  searchQuery,
  "aria-multiselectable": ariaMultiselectable,
  "aria-label": ariaLabel,
}: VirtualizedComboboxListProps) {
  const { listRef } = controller;
  const highlight = useSyncExternalStore(
    controller.subscribeHighlight,
    controller.getHighlightSnapshot,
    controller.getHighlightSnapshot,
  );
  const pinnedIndex = resolvePinnedIndex(items, highlight);

  const estimatedContentHeight = items.length * estimatedItemSize + LIST_VERTICAL_PADDING * 2;
  const estimatedHeight = Math.min(estimatedContentHeight, MAX_LIST_HEIGHT);
  const [initialScrollIndex] = useState(() =>
    initialSelectedIndex !== undefined && initialSelectedIndex > 0 && items.length > 5
      ? { index: initialSelectedIndex, viewPosition: 0.5 }
      : undefined,
  );
  const [layoutState, setLayoutState] = useState<{
    readonly height: number | null;
    readonly topFade: boolean;
    readonly bottomFade: boolean;
    readonly overflows: boolean;
  }>({
    height: null,
    topFade: false,
    bottomFade: false,
    overflows: estimatedContentHeight > MAX_LIST_HEIGHT,
  });

  const prevSearchRef = useRef((searchQuery ?? "").trim());

  // LegendList runs its data-change layout in a microtask during commit, so schedule scroll
  // resets after that microtask to act on the updated item count.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes LegendList scroll offset to top after its data-change microtask when the search query changes
  useLayoutEffect(() => {
    const nextSearch = (searchQuery ?? "").trim();
    const prevSearch = prevSearchRef.current;
    prevSearchRef.current = nextSearch;
    if (nextSearch === prevSearch) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      void listRef.current?.scrollToOffset({ offset: 0, animated: false });
    });
    return () => {
      cancelled = true;
    };
  }, [listRef, searchQuery]);

  const updateMetrics = useStableCallback(() => {
    const metrics = listRef.current?.getState();
    if (!metrics) return;
    const contentLength = Math.ceil(metrics.contentLength);
    const nextHeight = contentLength > 0 ? Math.min(contentLength, MAX_LIST_HEIGHT) : null;
    const nextTopFade = !metrics.isAtStart;
    const nextBottomFade = !metrics.isAtEnd;
    const nextOverflows = contentLength > MAX_LIST_HEIGHT || nextTopFade || nextBottomFade;
    setLayoutState((current) =>
      current.height === nextHeight &&
      current.topFade === nextTopFade &&
      current.bottomFade === nextBottomFade &&
      current.overflows === nextOverflows
        ? current
        : {
            height: nextHeight,
            topFade: nextTopFade,
            bottomFade: nextBottomFade,
            overflows: nextOverflows,
          },
    );
  });

  const scrollRef = useLegendListRef(listRef, updateMetrics);
  const combinedExtraData = { extraData, items };

  return (
    <div
      className="relative flex min-h-0 w-full flex-initial flex-col overflow-hidden"
      style={{ height: layoutState.height ?? estimatedHeight }}
    >
      <ComboboxListVirtualized
        flush
        aria-multiselectable={ariaMultiselectable}
        aria-label={ariaLabel}
        className="flex min-h-0 flex-1 flex-col"
      >
        <LegendList<string>
          ref={scrollRef}
          data={items}
          {...(initialScrollIndex ? { initialScrollIndex } : { initialScrollOffset: 0 })}
          keyExtractor={itemKey}
          {...(getItemType ? { getItemType } : {})}
          {...(pinnedIndex >= 0 ? { alwaysRender: { indices: [pinnedIndex] } } : {})}
          extraData={combinedExtraData}
          renderItem={({ item, index }) => renderItem(item, index)}
          estimatedItemSize={estimatedItemSize}
          drawDistance={DEFAULT_DRAW_DISTANCE}
          recycleItems={false}
          onScroll={updateMetrics}
          onLayout={updateMetrics}
          onReady={updateMetrics}
          style={LIST_STYLE}
          contentContainerClassName={layoutState.overflows ? "ps-1 pe-0" : "px-1"}
          className={cn(
            "min-h-0 h-full overflow-x-hidden overscroll-y-contain [&::-webkit-scrollbar-track]:my-1",
            layoutState.overflows && "scrollbar-gutter-stable",
            getVirtualizedScrollFadeClassName({
              top: layoutState.topFade,
              bottom: layoutState.bottomFade,
            }),
          )}
        />
      </ComboboxListVirtualized>
    </div>
  );
}
