import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import {
  type DraggableRow,
  dropIndex,
  gapShift,
  layOutOrderRows,
} from "@t3tools/client-runtime/grouped-row-drag";
import type { ListedModel, ProviderModelGroup } from "@t3tools/client-runtime/provider-models";
import { useGT } from "gt-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Animated, useWindowDimensions, View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { deriveThreadArrangementSizing } from "../../lib/layout";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { SettingsDragHandle } from "./components/SettingsDragHandle";

type Row = DraggableRow<ShownGroup, ListedModel>;

type ShownGroup = Exclude<ProviderModelGroup, "hidden">;

const SHOWN_GROUPS: ReadonlyArray<ShownGroup> = ["favorite", "visible"];
const EDGE = 48;

/** Moves the list while a dragged row is held near its top or bottom edge. */
function dragScroller() {
  let list: LegendListRef | null = null;
  let frame: number | null = null;
  let last = 0;
  const view = { offset: 0, height: 0, content: 0 };
  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
  /** `y` is the dragged row's middle in the list's frame. */
  const follow = (y: number, moved: () => void) => {
    stop();
    const speed =
      y < EDGE
        ? -Math.min(1, (EDGE - y) / EDGE)
        : y > view.height - EDGE
          ? Math.min(1, (y - view.height + EDGE) / EDGE)
          : 0;
    if (speed === 0) return;
    last = performance.now();
    const step = () => {
      const now = performance.now();
      const limit = Math.max(0, view.content - view.height);
      const next = Math.max(
        0,
        Math.min(limit, view.offset + speed * Math.min(now - last, 32) * 0.5),
      );
      last = now;
      if (next === view.offset) {
        frame = null;
        return;
      }
      view.offset = next;
      list?.scrollToOffset({ offset: next, animated: false });
      frame = requestAnimationFrame(step);
      moved();
    };
    frame = requestAnimationFrame(step);
  };
  return {
    offset: () => view.offset,
    height: () => view.height,
    scrolled: (offset: number) => {
      view.offset = offset;
    },
    resized: (height: number) => {
      view.height = height;
    },
    contentResized: (height: number) => {
      view.content = height;
    },
    attach: (next: LegendListRef | null) => {
      list = next;
    },
    follow,
    stop,
  };
}

/** The shown models with drag handles. A model moves within its group, and saves when dropped. */
export function ProviderModelOrderList(props: {
  readonly rows: ReadonlyArray<ListedModel>;
  readonly onMove: (slug: string, to: number | "up" | "down") => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const barOverlap = useBarOverlap();
  const { appearance } = useAppearancePreferences();
  const { fontScale } = useWindowDimensions();
  const { rowHeight, headerHeight } = deriveThreadArrangementSizing({
    baseFontSize: appearance.baseFontSize,
    fontScale,
  });
  const { rows, height } = layOutOrderRows(
    SHOWN_GROUPS.map((group) => ({
      group,
      items: props.rows.filter((row) => row.group === group),
    })),
    { row: rowHeight, header: headerHeight },
  );
  const favorites = props.rows.some(({ group }) => group === "favorite");
  const [scroller] = useState(dragScroller);
  const [drag, setDrag] = useState<{ readonly slug: string; readonly to: number } | null>(null);
  const translation = useRef(0);
  const started = useRef(0);
  const [top] = useState(() => new Animated.Value(0));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the scroll frames of a drag the page left behind
  useEffect(() => scroller.stop, [scroller]);

  const dragged =
    rows.find((row): row is Row => row.kind === "row" && row.item.model.slug === drag?.slug) ??
    null;
  /** The dragged row's middle in the list's frame, where the finger holds it. */
  const middleOf = (row: Row) => row.offset + rowHeight / 2 - started.current + translation.current;
  const placeOf = (row: Row) => dropIndex(row, middleOf(row) + scroller.offset(), rowHeight);
  const update = (row: Row) => {
    top.setValue(
      Math.max(0, Math.min(scroller.height() - rowHeight, middleOf(row) - rowHeight / 2)),
    );
    const to = placeOf(row);
    setDrag((current) =>
      current?.slug === row.item.model.slug && current.to === to
        ? current
        : { slug: row.item.model.slug, to },
    );
  };
  const move = (row: Row, next: number) => {
    translation.current = next;
    update(row);
    scroller.follow(middleOf(row), () => update(row));
  };

  return (
    <View
      className="flex-1 bg-sheet-solid"
      // The rows are placed by their offset, so the list starts below the bar, not under it.
      style={{ paddingTop: barOverlap, paddingLeft: insets.left, paddingRight: insets.right }}
    >
      <View
        className="flex-1 overflow-hidden"
        onLayout={({ nativeEvent }) => {
          scroller.resized(nativeEvent.layout.height);
        }}
      >
        <LegendList
          ref={(next) => scroller.attach(next)}
          renderScrollComponent={NativeScrollView}
          contentInsetAdjustmentBehavior="never"
          data={rows}
          extraData={{ drag, dragged, rowHeight, headerHeight }}
          keyExtractor={(row) => (row.kind === "header" ? row.group : row.item.model.slug)}
          getFixedItemSize={(row) => (row.kind === "header" ? headerHeight : rowHeight)}
          // Rows hold their drag gesture, so each keeps its own view, also when it scrolls away.
          recycleItems={false}
          alwaysRender={{ indices: dragged === null ? [] : [rows.indexOf(dragged)] }}
          scrollEnabled={drag === null}
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) }}
          onContentSizeChange={(_width, content) => {
            scroller.contentResized(Math.max(content, height));
          }}
          onScroll={({ nativeEvent }) => {
            scroller.scrolled(nativeEvent.contentOffset.y);
          }}
          scrollEventThrottle={16}
          renderItem={({ item: row }) =>
            row.kind === "header" ? (
              <View className="justify-end px-5 pb-2" style={{ height: headerHeight }}>
                {favorites ? (
                  <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                    {row.group === "favorite"
                      ? gt`Favorites`
                      : gt({ context: "group of all visible models" })`All`}
                  </Text>
                ) : null}
              </View>
            ) : (
              <OrderRow
                height={rowHeight}
                shift={gapShift(row, dragged, drag?.to ?? 0, rowHeight)}
                dragging={drag !== null}
                lifted={row === dragged}
              >
                <Text numberOfLines={2} className="flex-1 text-base text-foreground">
                  {row.item.model.name}
                </Text>
                <SettingsDragHandle
                  title={row.item.model.name}
                  canMoveUp={row.index > 0}
                  canMoveDown={row.index < row.count - 1}
                  onStart={() => {
                    started.current = scroller.offset();
                    move(row, 0);
                  }}
                  onMove={(next) => move(row, next)}
                  onEnd={(next, cancelled) => {
                    scroller.stop();
                    setDrag(null);
                    if (cancelled) return;
                    translation.current = next;
                    const to = placeOf(row);
                    if (to !== row.index) props.onMove(row.item.model.slug, to);
                  }}
                  onStep={(direction) => props.onMove(row.item.model.slug, direction)}
                />
              </OrderRow>
            )
          }
        />
        {dragged === null ? null : (
          <Animated.View
            pointerEvents="none"
            className="absolute left-5 right-5 justify-center rounded-xl border border-border bg-screen px-4"
            style={{ top: 0, height: rowHeight, transform: [{ translateY: top }] }}
          >
            <Text numberOfLines={2} className="text-base font-t3-medium text-foreground">
              {dragged.item.model.name}
            </Text>
          </Animated.View>
        )}
      </View>
    </View>
  );
}

function OrderRow(props: {
  readonly height: number;
  readonly shift: number;
  readonly dragging: boolean;
  readonly lifted: boolean;
  readonly children: ReactNode;
}) {
  const { shift, dragging, lifted } = props;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: dragging
          ? withTiming(shift, { duration: 160, reduceMotion: ReduceMotion.System })
          : shift,
      },
    ],
    opacity: lifted ? 0 : 1,
  }));
  return (
    <Reanimated.View
      style={[{ height: props.height }, style]}
      className="flex-row items-center border-b border-border-subtle pl-5 pr-2"
    >
      {props.children}
    </Reanimated.View>
  );
}
