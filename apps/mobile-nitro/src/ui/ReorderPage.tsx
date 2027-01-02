import { sameRowOrder } from "@t3tools/client-runtime/grouped-row-drag";
import { Platform } from "nitro-ui-core";
import {
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  type ListReorderEvent,
  type RefreshControl,
  View,
} from "nitro-ui-renderer";
import { isValidElement, type ReactNode, useEffect, useState } from "react";

import { KeyboardInset } from "./KeyboardInset.tsx";
import { useSafeArea } from "./safeArea.ts";
import { useTheme } from "./theme.ts";
import { rem } from "./typography.ts";

const IOS = Platform.OS === "ios";
const CARD_RADIUS = IOS ? 24 : 28;

type Items = {
  block: { readonly node: ReactNode; readonly gap: number };
  row: {
    readonly node: ReactNode;
    readonly first: boolean;
    readonly last: boolean;
    /** The rows' keys when the list took this row, which it keeps until a drag ends. */
    readonly order: ReadonlyArray<string>;
  };
};

const renderers: ListRenderers<Items> = {
  block: ({ item }) => <View layout={{ paddingBottom: item.data.gap }}>{item.data.node}</View>,
  row: ({ item }) => <CardRow {...item.data} />,
};

/** An element with the same props draws the same, so its cell is left alone. */
function sameNode(left: ReactNode, right: ReactNode): boolean {
  if (left === right) return true;
  if (!isValidElement<Record<string, unknown>>(left)) return false;
  if (!isValidElement<Record<string, unknown>>(right)) return false;
  if (left.type !== right.type || left.key !== right.key) return false;
  const names = Object.keys(left.props);
  return (
    names.length === Object.keys(right.props).length &&
    names.every((name) => Object.is(left.props[name], right.props[name]))
  );
}

const createItems = () =>
  new ListDataSource<Items>({
    isContentEqualByType: {
      block: (left, right) =>
        left.data.gap === right.data.gap && sameNode(left.data.node, right.data.node),
      row: (left, right) =>
        sameNode(left.data.node, right.data.node) &&
        left.data.first === right.data.first &&
        left.data.last === right.data.last,
    },
  });

/** A row of a card, cut at the card's rounded ends. */
function CardRow(props: Omit<Items["row"], "order">) {
  const theme = useTheme();
  const { first, last } = props;
  return (
    <View
      layout={{ overflow: "hidden" }}
      style={{
        background: theme.groupedCard,
        cornerRadius: first || last ? CARD_RADIUS : 0,
        maskedCorners: [
          ...(first ? (["topLeft", "topRight"] as const) : []),
          ...(last ? (["bottomLeft", "bottomRight"] as const) : []),
        ],
      }}
    >
      {props.node}
      {last ? null : (
        <View
          layout={{ position: "absolute", left: 18, right: 0, bottom: 0, height: 1 }}
          style={{ background: theme.separator }}
        />
      )}
    </View>
  );
}

export interface PageBlock {
  readonly key: string;
  readonly node: ReactNode;
  /** Space below; a section's by default. */
  readonly gap?: number;
}

/**
 * A settings page with one card whose rows the platform's own list drag reorders. Such rows have to
 * be cells of the page's List, so the page is given as blocks around them. Give it nodes that read
 * their own state: a node that changes hands the list a new row, a node that stays does not.
 */
export function ReorderPage(props: {
  readonly before: ReadonlyArray<PageBlock>;
  readonly rows: ReadonlyArray<{ readonly key: string; readonly node: ReactNode }>;
  /** The card's last row, which stays where it is. */
  readonly lastRow: PageBlock;
  readonly after: ReadonlyArray<PageBlock>;
  readonly rowHeight: number;
  readonly sectionGap: number;
  readonly onMove: (key: string, by: number) => void;
  readonly refreshControl?: RefreshControl;
}) {
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  const [items] = useState(createItems);
  const side = IOS ? rem(1.25) : 16;
  const canReorder = props.rows.length > 1;
  const order = props.rows.map(({ key }) => key);
  const block = ({ key, node, gap }: PageBlock): ListItem<Items> => ({
    type: "block",
    key,
    data: { node, gap: gap ?? props.sectionGap },
  });
  // The native List owns its rows outside React, so each render hands it the current ones.
  useEffect(() => {
    items.replaceData([
      ...props.before.map(block),
      ...props.rows.map(({ key, node }, index): ListItem<Items> => ({
        type: "row",
        key,
        data: { node, first: index === 0, last: false, order },
        height: props.rowHeight,
        reorderGroup: "rows",
        reorderable: canReorder,
      })),
      {
        type: "row",
        key: props.lastRow.key,
        data: { node: props.lastRow.node, first: props.rows.length === 0, last: true, order },
      },
      ...props.after.map(block),
    ]);
  });
  return (
    <KeyboardInset layout={{ flex: 1 }}>
      <List<Items>
        dataSource={items}
        renderers={renderers}
        estimatedItemSize={80}
        reorderCornerRadius={CARD_RADIUS}
        contentPadding={{
          top: IOS ? rem(1) : 16,
          bottom: 24,
          left: insets.left + side,
          right: insets.right + side,
        }}
        layout={{ flex: 1 }}
        style={{ background: IOS ? theme.sheetSolid : theme.screen }}
        {...(props.refreshControl === undefined ? {} : { refreshControl: props.refreshControl })}
        {...(canReorder
          ? {
              // The blocks around the rows can change during a drag, so only the distance counts.
              onReorder: ({ item, from, to }: ListReorderEvent<Items>) => {
                if (item.type !== "row" || !sameRowOrder(item.data.order, order)) return;
                props.onMove(item.key, to - from);
              },
            }
          : {})}
      />
      {/* KeyboardInset rides its last child on the keyboard; an empty one leaves only the inset. */}
      <View layout={{ height: 0 }} />
    </KeyboardInset>
  );
}
