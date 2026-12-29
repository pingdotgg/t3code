import { type ComponentProps, type ReactNode, useEffect, useLayoutEffect, useState } from "react";
import { List, ListDataSource, type ListRenderers, View } from "nitro-ui-renderer";

type HorizontalChipRows = {
  chip: { readonly node: ReactNode; readonly gap: number };
};

export interface HorizontalChipItem {
  readonly key: string;
  readonly node: ReactNode;
}

const chipRenderers: ListRenderers<HorizontalChipRows> = {
  chip: ({ item }) => (
    <View layout={{ paddingRight: item.data.gap, justifyContent: "center" }}>{item.data.node}</View>
  ),
};

function buildChipRows(items: ReadonlyArray<HorizontalChipItem>, gap: number) {
  return items.map((item, index) => ({
    type: "chip" as const,
    key: item.key,
    data: { node: item.node, gap: index === items.length - 1 ? 0 : gap },
  }));
}

/**
 * A sideways-scrolling native List of keyed nodes. Uses a horizontal List because Starlight
 * constrains ScrollViewContent to the viewport width, and defers container height shrinks by one
 * frame so taller departing cells unmount before the list clips them.
 */
export function HorizontalChipList(props: {
  readonly items: ReadonlyArray<HorizontalChipItem>;
  readonly gap: number;
  readonly estimatedItemSize: number;
  readonly contentPadding?: ComponentProps<typeof List>["contentPadding"];
  readonly layout: ComponentProps<typeof List>["layout"];
}) {
  const { items, gap } = props;
  const targetHeight = typeof props.layout?.height === "number" ? props.layout.height : undefined;
  const [renderedHeight, setRenderedHeight] = useState(targetHeight);
  if (
    targetHeight !== renderedHeight &&
    (targetHeight === undefined || renderedHeight === undefined || targetHeight > renderedHeight)
  ) {
    setRenderedHeight(targetHeight);
  }
  const effectiveHeight =
    targetHeight !== undefined && renderedHeight !== undefined && targetHeight < renderedHeight
      ? renderedHeight
      : targetHeight;

  useEffect(() => {
    if (
      targetHeight === undefined ||
      renderedHeight === undefined ||
      targetHeight >= renderedHeight
    ) {
      return;
    }
    const frame = requestAnimationFrame(() => setRenderedHeight(targetHeight));
    return () => cancelAnimationFrame(frame);
  }, [renderedHeight, targetHeight]);

  const [rows] = useState(() => {
    const source = new ListDataSource<HorizontalChipRows>({
      isContentEqualByType: {
        chip: (left, right) =>
          left.data.node === right.data.node && left.data.gap === right.data.gap,
      },
    });
    source.replaceData(buildChipRows(items, gap));
    return source;
  });

  useLayoutEffect(() => {
    rows.replaceData(buildChipRows(items, gap));
  }, [gap, items, rows]);

  return (
    <List
      horizontal
      showsHorizontalScrollIndicator={false}
      dataSource={rows}
      renderers={chipRenderers}
      estimatedItemSize={props.estimatedItemSize}
      contentPadding={props.contentPadding}
      // List's default flex: 1 would override a fixed height inside a column.
      layout={{
        flex: undefined,
        ...props.layout,
        ...(effectiveHeight === undefined ? {} : { height: effectiveHeight }),
      }}
    />
  );
}
