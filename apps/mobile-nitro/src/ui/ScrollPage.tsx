import { Children, isValidElement, type ReactNode, useEffect, useState } from "react";
import {
  createListDataSource,
  List,
  type ListRenderers,
  useSafeAreaInsets,
  View,
} from "react-nitro-renderer";

type Blocks = { block: { readonly node: ReactNode; readonly gap: number; readonly inset: number } };

const renderers: ListRenderers<Blocks> = {
  block: ({ item }) => (
    <View
      layout={{
        paddingBottom: item.data.gap,
        paddingLeft: item.data.inset,
        paddingRight: item.data.inset,
      }}
    >
      {item.data.node}
    </View>
  ),
};

/**
 * A vertically scrolling page whose children are stacked with `gap`. Alpha.17's layout measures
 * a ScrollView's content against the screen's height, so anything longer overflows a screen-tall
 * scroll range; List measures each child as its own cell, unbounded, so the page scrolls to its end.
 */
export function ScrollPage(props: {
  readonly children: ReactNode;
  readonly gap?: number;
  readonly paddingTop?: number;
  readonly paddingBottom?: number;
  readonly paddingHorizontal?: number;
  readonly background?: string;
  /** Pads for the safe area; off when the caller already insets. */
  readonly safeArea?: boolean;
}) {
  const safeInsets = useSafeAreaInsets();
  const insets = props.safeArea === false ? { top: 0, bottom: 0, left: 0, right: 0 } : safeInsets;
  const [rows] = useState(() =>
    createListDataSource<Blocks>({
      isContentEqualByType: { block: (left, right) => left.data.node === right.data.node },
    }),
  );
  const blocks = Children.toArray(props.children);
  const gap = props.gap ?? 0;
  const inset = props.paddingHorizontal ?? 0;

  // The native List owns its rows outside React, so each render hands it the current children.
  useEffect(() => {
    rows.replaceData(
      blocks.map((node, index) => ({
        type: "block",
        key: isValidElement(node) && node.key !== null ? String(node.key) : String(index),
        data: { node, gap: index === blocks.length - 1 ? 0 : gap, inset },
      })),
    );
  });

  return (
    <List
      dataSource={rows}
      renderers={renderers}
      estimatedItemSize={80}
      contentPadding={{
        left: insets.left,
        right: insets.right,
        top: insets.top + (props.paddingTop ?? 0),
        bottom: insets.bottom + (props.paddingBottom ?? 0),
      }}
      layout={{ flex: 1 }}
      {...(props.background === undefined ? {} : { style: { background: props.background } })}
    />
  );
}
