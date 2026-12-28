import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { List, ListDataSource, type ListRenderers, View } from "nitro-ui-renderer";

type HorizontalChipRows = {
  chip: { readonly chipKey: string; readonly gap: number };
};

export interface HorizontalChipItem {
  readonly key: string;
  readonly node: ReactNode;
}

const ChipNodesContext = createContext<ReadonlyMap<string, ReactNode>>(new Map());

function ChipCell(props: HorizontalChipRows["chip"]) {
  const nodes = useContext(ChipNodesContext);
  const node = nodes.get(props.chipKey);
  if (node === undefined) return null;
  return <View layout={{ paddingRight: props.gap, justifyContent: "center" }}>{node}</View>;
}

const chipRenderers: ListRenderers<HorizontalChipRows> = {
  chip: ({ item }) => <ChipCell chipKey={item.data.chipKey} gap={item.data.gap} />,
};

/**
 * A sideways-scrolling native List of keyed nodes. Uses a horizontal List because Starlight
 * constrains ScrollViewContent to the viewport width, and delivers node updates through context
 * so scroll position is preserved when item contents change.
 */
export function HorizontalChipList(props: {
  readonly items: ReadonlyArray<HorizontalChipItem>;
  readonly gap: number;
  readonly estimatedItemSize: number;
  readonly contentPadding?: ComponentProps<typeof List>["contentPadding"];
  readonly layout: ComponentProps<typeof List>["layout"];
}) {
  const { items, gap } = props;
  const nodes = new Map(items.map(({ key, node }) => [key, node]));
  const keysSignature = items.map(({ key }) => key).join("\0");

  const [rows] = useState(
    () =>
      new ListDataSource<HorizontalChipRows>({
        isContentEqualByType: {
          chip: (left, right) =>
            left.data.chipKey === right.data.chipKey && left.data.gap === right.data.gap,
        },
      }),
  );

  // Only replace list items when keys/order/gap change; content updates flow via context so
  // native horizontal scroll position is preserved across updates.
  useEffect(() => {
    const keys = keysSignature === "" ? [] : keysSignature.split("\0");
    rows.replaceData(
      keys.map((chipKey, index) => ({
        type: "chip",
        key: chipKey,
        data: { chipKey, gap: index === keys.length - 1 ? 0 : gap },
      })),
    );
  }, [gap, keysSignature, rows]);

  return (
    <ChipNodesContext.Provider value={nodes}>
      <List
        horizontal
        showsHorizontalScrollIndicator={false}
        dataSource={rows}
        renderers={chipRenderers}
        estimatedItemSize={props.estimatedItemSize}
        contentPadding={props.contentPadding}
        // List's default flex: 1 would override a fixed height inside a column.
        layout={{ flex: undefined, ...props.layout }}
      />
    </ChipNodesContext.Provider>
  );
}
