import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { type ReactNode, type RefObject, useRef, useState } from "react";

import { useLegendListRef } from "~/hooks/useLegendListRef";
import { cn } from "~/lib/utils";
import { ComboboxListVirtualized } from "./ui/combobox";
import { getVirtualizedScrollFadeClassName } from "./ui/scroll-area";

const SCROLL_FADE_MARGIN_PX = 24;

export function scrollVirtualizedComboboxRowIntoView(
  list: LegendListRef | null,
  index: number,
): void {
  if (index <= 0) {
    void list?.scrollToOffset({ offset: 0, animated: false });
    return;
  }
  void list?.scrollIndexIntoView({
    index,
    animated: false,
    viewportMargin: { start: SCROLL_FADE_MARGIN_PX, end: SCROLL_FADE_MARGIN_PX },
  });
}

export function VirtualizedComboboxList<TItem>({
  listRef,
  items,
  keyExtractor,
  renderItem,
  estimatedItemSize,
  maxHeight,
  drawDistance = 240,
  initialSelectedIndex,
  extraData,
  ariaMultiselectable,
  className,
}: {
  readonly listRef: RefObject<LegendListRef | null>;
  readonly items: ReadonlyArray<TItem>;
  readonly keyExtractor: (item: TItem, index: number) => string;
  readonly renderItem: (item: TItem, index: number) => ReactNode;
  readonly estimatedItemSize: number;
  readonly maxHeight: number;
  readonly drawDistance?: number;
  readonly initialSelectedIndex?: number | undefined;
  readonly extraData?: unknown;
  readonly ariaMultiselectable?: boolean;
  readonly className?: string;
}) {
  const [scrollFade, setScrollFade] = useState({ top: false, bottom: false });
  const [measuredHeight, setMeasuredHeight] = useState<{
    readonly count: number;
    readonly totalSize: number;
  } | null>(null);
  const initialScrollAppliedRef = useRef(false);
  const itemCount = items.length;
  const handleMetricsChange = () => {
    const metrics = listRef.current?.getState();
    if (!metrics) return;
    const top = !metrics.isAtStart;
    const bottom = !metrics.isAtEnd;
    setScrollFade((current) =>
      current.top === top && current.bottom === bottom ? current : { top, bottom },
    );
    if (metrics.contentLength > 0) {
      const nextTotal = Math.ceil(metrics.contentLength);
      setMeasuredHeight((current) =>
        current !== null && current.count === itemCount && current.totalSize === nextTotal
          ? current
          : { count: itemCount, totalSize: nextTotal },
      );
    }
  };
  const handleReady = () => {
    handleMetricsChange();
    if (
      !initialScrollAppliedRef.current &&
      initialSelectedIndex !== undefined &&
      initialSelectedIndex > 0 &&
      initialSelectedIndex < itemCount
    ) {
      initialScrollAppliedRef.current = true;
      scrollVirtualizedComboboxRowIntoView(listRef.current, initialSelectedIndex);
    }
  };
  const scrollRef = useLegendListRef(listRef, handleMetricsChange);
  const fallbackHeight = itemCount * estimatedItemSize;
  const contentHeight =
    measuredHeight !== null && measuredHeight.count === itemCount
      ? measuredHeight.totalSize
      : fallbackHeight;
  const listHeight = Math.min(contentHeight, maxHeight);
  const isOverflowing = contentHeight > maxHeight || scrollFade.top || scrollFade.bottom;

  return (
    <div
      className={cn(
        "relative flex min-h-0 w-full flex-col overflow-hidden",
        itemCount > 0 ? "flex-1" : "h-0",
        className,
      )}
    >
      <ComboboxListVirtualized
        aria-multiselectable={ariaMultiselectable || undefined}
        flushEnd={isOverflowing}
        className="flex min-h-0 flex-col"
      >
        <LegendList<TItem>
          ref={scrollRef}
          data={items}
          initialScrollOffset={0}
          keyExtractor={keyExtractor}
          renderItem={({ item, index }) => renderItem(item, index)}
          extraData={extraData}
          estimatedItemSize={estimatedItemSize}
          drawDistance={drawDistance}
          recycleItems={false}
          onScroll={handleMetricsChange}
          onLayout={handleMetricsChange}
          onReady={handleReady}
          className={cn(
            "min-h-0 max-h-full overflow-x-hidden overscroll-y-contain",
            getVirtualizedScrollFadeClassName(scrollFade),
          )}
          style={{ height: listHeight }}
        />
      </ComboboxListVirtualized>
    </div>
  );
}
