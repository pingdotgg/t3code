import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import {
  type DraggableRow,
  dropIndex,
  gapShift,
  layOutOrderRows,
} from "@t3tools/client-runtime/grouped-row-drag";
import type { ListedModel, ProviderModelGroup } from "@t3tools/client-runtime/provider-models";
import { useGT } from "gt-react-native";
import { type ReactNode, use, useEffect, useRef, useState } from "react";
import { Animated, StyleSheet, useWindowDimensions, View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { ScreenScrollViewBottomInset } from "../../components/ui/ScreenScrollView";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { deriveThreadArrangementSizing } from "../../lib/layout";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { SettingsDragHandle } from "./components/SettingsDragHandle";

type Row = DraggableRow<ShownGroup, ListedModel>;

type ShownGroup = Exclude<ProviderModelGroup, "hidden">;

const SHOWN_GROUPS: ReadonlyArray<ShownGroup> = ["favorite", "visible"];
/** Above the first row where no title is. */
const TOP_SPACE = 16;
const EDGE = 48;

/** Moves the list while a dragged row is held near its top or bottom edge. */
function dragScroller() {
  let list: LegendListRef | null = null;
  let frame: number | null = null;
  let last = 0;
  const view = { offset: 0, height: 0 };
  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
  /** `y` is the dragged row's middle in the list's frame, `end` the content's height. */
  const follow = (y: number, end: number, moved: () => void) => {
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
      const limit = Math.max(0, end - view.height);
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
  const sizing = deriveThreadArrangementSizing({
    baseFontSize: appearance.baseFontSize,
    fontScale,
  });
  const { rowHeight } = sizing;
  const favorites = props.rows.some(({ group, hidden }) => group === "favorite" && !hidden);
  const headerHeight = favorites ? sizing.headerHeight : TOP_SPACE;
  const barBelow = use(ScreenScrollViewBottomInset);
  const paddingBottom = Math.max(insets.bottom, 18) + barBelow;
  const { rows, height } = layOutOrderRows(
    SHOWN_GROUPS.map((group) => ({
      group,
      items: props.rows.filter((row) => row.group === group && !row.hidden),
    })),
    { row: rowHeight, header: headerHeight },
  );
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
    scroller.follow(middleOf(row), height + paddingBottom, () => update(row));
  };

  return (
    <View
      className="flex-1"
      // The rows are placed by their offset, so the list starts below the bar, not under it.
      style={{ paddingTop: barOverlap, paddingLeft: insets.left, paddingRight: insets.right }}
    >
      <View
        className="flex-1 overflow-hidden"
        onLayout={({ nativeEvent }) => {
          scroller.resized(nativeEvent.layout.height - barBelow);
        }}
      >
        <LegendList
          ref={(next) => scroller.attach(next)}
          renderScrollComponent={NativeScrollView}
          contentInsetAdjustmentBehavior="never"
          data={rows}
          extraData={{ drag, dragged, rowHeight, headerHeight }}
          keyExtractor={(row) =>
            row.kind === "header" ? `group:${row.group}` : `model:${row.item.model.slug}`
          }
          getFixedItemSize={(row) => (row.kind === "header" ? headerHeight : rowHeight)}
          // Rows hold their drag gesture, so each keeps its own view, also when it scrolls away.
          recycleItems={false}
          alwaysRender={{ indices: dragged === null ? [] : [rows.indexOf(dragged)] }}
          scrollEnabled={drag === null}
          contentContainerStyle={{ paddingBottom }}
          onScroll={({ nativeEvent }) => {
            scroller.scrolled(nativeEvent.contentOffset.y);
          }}
          scrollEventThrottle={16}
          renderItem={({ item: row }) =>
            row.kind === "header" ? (
              <View className="justify-end px-7 pb-2" style={{ height: headerHeight }}>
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
                first={row.index === 0}
                last={row.index === row.count - 1}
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
  readonly first: boolean;
  readonly last: boolean;
  readonly shift: number;
  readonly dragging: boolean;
  readonly lifted: boolean;
  readonly children: ReactNode;
}) {
  const { first, last, shift, dragging, lifted } = props;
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
      style={[
        {
          height: props.height,
          borderTopLeftRadius: first ? LIST_SECTION_RADIUS : 0,
          borderTopRightRadius: first ? LIST_SECTION_RADIUS : 0,
          borderBottomLeftRadius: last ? LIST_SECTION_RADIUS : 0,
          borderBottomRightRadius: last ? LIST_SECTION_RADIUS : 0,
        },
        style,
      ]}
      className="mx-5 flex-row items-center overflow-hidden border-continuous bg-grouped-card pl-4"
    >
      {props.children}
      {last ? null : (
        <View
          pointerEvents="none"
          className="absolute bottom-0 left-4 right-0 bg-border-subtle"
          style={{ height: StyleSheet.hairlineWidth }}
        />
      )}
    </Reanimated.View>
  );
}
