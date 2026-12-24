import {
  type DraggableRow,
  dropIndex,
  gapShift,
  layOutOrderRows,
} from "@t3tools/client-runtime/grouped-row-drag";
import type { ListedModel, ProviderModelGroup } from "@t3tools/client-runtime/provider-models";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import {
  AnimationCurve,
  GestureRecognizerState,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
  type ViewRef,
} from "nitro-ui-renderer";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { useScreenSize } from "../thread/embedWidth.ts";

type ShownGroup = Exclude<ProviderModelGroup, "hidden">;
type Row = DraggableRow<ShownGroup, ListedModel>;

const SHOWN_GROUPS: ReadonlyArray<ShownGroup> = ["favorite", "visible"];
/** Above the first row where no title is. */
const TOP_SPACE = 16;
/** Rows are drawn this many at a time, one batch beyond the screen on each side. */
const BATCH = 10;

/**
 * apps/mobile's ProviderModelOrderList: drag handles as in the thread arrangement sheet. A tap on a
 * row opens a menu with the same moves, also past the edge of the screen.
 */
export function ProviderModelOrder(props: {
  readonly rows: ReadonlyArray<ListedModel>;
  readonly onMove: (slug: string, to: number | "up" | "down") => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const insets = useSafeArea("top", "left", "right");
  const bottom = Math.max(useBottomInset(), 24);
  const screen = useScreenSize();
  const rowHeight = Math.max(56, Math.ceil(size("body") * 2.8) + 10);
  const favorites = props.rows.some(({ group, hidden }) => group === "favorite" && !hidden);
  const headerHeight = favorites ? Math.max(44, Math.ceil(size("footnote") * 1.4) + 24) : TOP_SPACE;
  const { rows, height } = layOutOrderRows(
    SHOWN_GROUPS.map((group) => ({
      group,
      items: props.rows.filter((row) => row.group === group && !row.hidden),
    })),
    { row: rowHeight, header: headerHeight },
  );
  const side = Platform.OS === "ios" ? rem(1.25) : 16;
  const batchHeight = BATCH * rowHeight;
  const [batch, setBatch] = useState(0);
  const offset = useRef(0);
  const container = useRef<ViewRef | null>(null);
  const preview = useRef<ViewRef | null>(null);
  const started = useRef(0);
  const firstFrame = useRef(0);
  const [drag, setDrag] = useState<{ readonly slug: string; readonly to: number } | null>(null);
  const dragged =
    rows.find((row): row is Row => row.kind === "row" && row.item.model.slug === drag?.slug) ??
    null;
  const drawn = rows.filter(
    (row) =>
      row.offset + rowHeight >= (batch - 1) * batchHeight &&
      row.offset <= (batch + 1) * batchHeight + screen.height,
  );

  const move = (row: Row, translation: number) => {
    const middle = row.offset + rowHeight / 2 - started.current + translation;
    const limit = (container.current?.getFrame().height ?? screen.height) - rowHeight;
    preview.current?.setTranslation(0, Math.max(0, Math.min(limit, middle - rowHeight / 2)), 0);
    const to = dropIndex(row, middle + offset.current, rowHeight);
    const { slug } = row.item.model;
    setDrag((current) => (current?.slug === slug && current.to === to ? current : { slug, to }));
    return to;
  };
  const menuOf = (row: Row): ReadonlyArray<MenuItem & { readonly to: number | "up" | "down" }> => {
    const item = (id: string, title: string, to: number | "up" | "down") => ({
      id,
      title,
      group: "",
      on: false,
      to,
    });
    return [
      ...(row.index > 0
        ? [item("up", m(msg("Move up")), "up"), item("top", m(msg("Move to top")), 0)]
        : []),
      ...(row.index < row.count - 1
        ? [
            item("down", m(msg("Move down")), "down"),
            item("bottom", m(msg("Move to bottom")), row.count - 1),
          ]
        : []),
    ];
  };

  return (
    <View
      layout={{
        flex: 1,
        paddingTop: insets.top,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
      style={{ background: Platform.OS === "ios" ? theme.sheetSolid : theme.screen }}
    >
      <View ref={container} layout={{ flex: 1, overflow: "hidden" }}>
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          layout={{ flex: 1 }}
          onScroll={({ contentOffset }) => {
            offset.current = Math.max(0, contentOffset.y);
            const next = Math.floor(offset.current / batchHeight);
            if (next !== batch) setBatch(next);
          }}
        >
          <ScrollViewContent layout={{ height: height + bottom }}>
            {drawn.map((row) =>
              row.kind === "header" ? (
                <View
                  key={row.group}
                  layout={{
                    position: "absolute",
                    top: row.offset,
                    left: 0,
                    right: 0,
                    height: headerHeight,
                    justifyContent: "flex-end",
                    paddingLeft: side + 8,
                    paddingBottom: 8,
                  }}
                >
                  {favorites ? (
                    <Text fontSize={size("footnote")} fontWeight="medium" color={theme.muted}>
                      {row.group === "favorite"
                        ? m(msg("Favorites"))
                        : m(msg({ context: "group of all visible models" })`All`)}
                    </Text>
                  ) : null}
                </View>
              ) : (
                <OrderRow
                  key={`model:${row.item.model.slug}`}
                  top={row.offset}
                  side={side}
                  height={rowHeight}
                  first={row.index === 0}
                  last={row.index === row.count - 1}
                  shift={gapShift(row, dragged, drag?.to ?? 0, rowHeight)}
                  dragging={drag !== null}
                  lifted={row === dragged}
                >
                  <View layout={{ flex: 1, height: rowHeight, justifyContent: "center" }}>
                    <Text fontSize={size("body")} color={theme.foreground} numberOfLines={2}>
                      {row.item.model.name}
                    </Text>
                    <MenuOverlay
                      items={menuOf(row)}
                      accessibilityTitle={row.item.model.name}
                      onSelect={(id) => {
                        const item = menuOf(row).find((entry) => entry.id === id);
                        if (item) props.onMove(row.item.model.slug, item.to);
                      }}
                    />
                  </View>
                  <DragHandle
                    container={container}
                    onStart={() => {
                      impactHaptic();
                      started.current = offset.current;
                      move(row, 0);
                      // The preview is drawn once the drag has a row.
                      firstFrame.current = requestAnimationFrame(() => move(row, 0));
                    }}
                    onMove={(translation) => void move(row, translation)}
                    onEnd={(translation) => {
                      cancelAnimationFrame(firstFrame.current);
                      const to = translation === null ? row.index : move(row, translation);
                      setDrag(null);
                      if (to !== row.index) props.onMove(row.item.model.slug, to);
                    }}
                  />
                </OrderRow>
              ),
            )}
          </ScrollViewContent>
        </ScrollView>
        {dragged === null ? null : (
          <View
            ref={preview}
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              top: 0,
              left: 20,
              right: 20,
              height: rowHeight,
              justifyContent: "center",
              paddingLeft: 16,
              paddingRight: 16,
              borderWidth: 1,
            }}
            style={{
              background: theme.screen,
              borderColor: theme.border,
              cornerRadius: 12,
              boxShadow: [{ offsetX: 0, offsetY: 4, blurRadius: 16, color: theme.composerShadow }],
            }}
          >
            <Text
              fontSize={size("body")}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={2}
            >
              {dragged.item.model.name}
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

function OrderRow(props: {
  readonly top: number;
  readonly side: number;
  readonly height: number;
  readonly first: boolean;
  readonly last: boolean;
  readonly shift: number;
  readonly dragging: boolean;
  readonly lifted: boolean;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const view = useRef<ViewRef | null>(null);
  const { first, last, shift, dragging } = props;
  useEffect(() => {
    const row = view.current;
    if (row === null) return;
    if (dragging) {
      row.animate(0.16, AnimationCurve.EaseOut, () => row.setTranslation(0, shift, 0));
    } else {
      row.setTranslation(0, shift, 0);
    }
  }, [shift, dragging]);
  return (
    <View
      ref={view}
      layout={{
        position: "absolute",
        top: props.top,
        left: props.side,
        right: props.side,
        height: props.height,
        overflow: "hidden",
      }}
      style={{
        opacity: props.lifted ? 0 : 1,
        background: theme.groupedCard,
        ...(first || last
          ? {
              cornerRadius: Platform.OS === "android" ? 28 : 24,
              maskedCorners: [
                ...(first ? (["topLeft", "topRight"] as const) : []),
                ...(last ? (["bottomLeft", "bottomRight"] as const) : []),
              ],
            }
          : {}),
      }}
    >
      <View
        layout={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 16,
        }}
      >
        {props.children}
      </View>
      {last ? null : (
        <View layout={{ height: 1, marginLeft: 16 }} style={{ background: theme.separator }} />
      )}
    </View>
  );
}

function DragHandle(props: {
  readonly container: { readonly current: ViewRef | null };
  readonly onStart: () => void;
  readonly onMove: (translation: number) => void;
  /** Null when the drag was cancelled. */
  readonly onEnd: (translation: number | null) => void;
}) {
  const theme = useTheme();
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const gestureRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.minimumNumberOfTouches = 1;
    pan.maximumNumberOfTouches = 1;
    pan.onPan = (recognizer, view) => {
      const { container, onStart, onMove, onEnd } = latest.current;
      const translation = () => recognizer.translation(container.current ?? view).y;
      switch (recognizer.state) {
        case GestureRecognizerState.Began:
          onStart();
          break;
        case GestureRecognizerState.Changed:
          onMove(translation());
          break;
        case GestureRecognizerState.Ended:
          onEnd(translation());
          break;
        case GestureRecognizerState.Cancelled:
        case GestureRecognizerState.Failed:
          onEnd(null);
          break;
      }
    };
    return [pan];
  }, []);
  return (
    <View
      gestureRecognizers={gestureRecognizers}
      layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name="line.3.horizontal" size={20} color={theme.muted} />
    </View>
  );
}
