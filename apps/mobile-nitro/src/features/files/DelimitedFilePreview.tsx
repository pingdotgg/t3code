import type { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { msg } from "gt-i18n";
import {
  List,
  ListDataSource,
  type ListRenderers,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
} from "nitro-ui-renderer";
import { useLayoutEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";

const CELL_WIDTH = 180;
const BOTTOM_PADDING = 28;
// A phone fits about 24 single-line rows. Setting up a recycling list costs more for short tables.
const MAX_EAGER_ROWS = 24;

type Rows = { row: readonly string[] };

function TableRow(props: { readonly cells: Rows["row"]; readonly isHeader: boolean }) {
  const theme = useTheme();
  return (
    <View
      layout={{ flexDirection: "row" }}
      style={props.isHeader ? { background: theme.subtle } : undefined}
    >
      {props.cells.map((value, column) => (
        <Text
          // oxlint-disable-next-line react/no-array-index-key -- A recycled cell keeps its column, and values can repeat.
          key={column}
          layout={{
            width: CELL_WIDTH,
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderWidth: 0.5,
          }}
          style={{ borderColor: theme.border }}
          fontSize={13}
          fontWeight={props.isHeader ? "semibold" : "regular"}
          color={theme.foreground}
          numberOfLines={0}
        >
          {value}
        </Text>
      ))}
    </View>
  );
}

const renderers: ListRenderers<Rows> = {
  row: ({ item, index }) => <TableRow cells={item.data} isHeader={index === 0} />,
};

function TableList({ rows }: { readonly rows: ReadonlyArray<Rows["row"]> }) {
  const [source] = useState(() => new ListDataSource<Rows>());
  useLayoutEffect(() => {
    source.replaceData(rows.map((data, index) => ({ type: "row", key: String(index), data })));
  }, [rows, source]);

  return (
    <List
      dataSource={source}
      renderers={renderers}
      contentPadding={{ bottom: BOTTOM_PADDING }}
      layout={{ flex: 1 }}
    />
  );
}

/** apps/mobile's DelimitedFilePreview: horizontally and vertically scrollable CSV/TSV table. */
export function DelimitedFilePreview(props: {
  readonly table: ReturnType<typeof parseDelimitedPreview>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { rows, truncated } = props.table;
  const notice = truncated ? (
    <View
      layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10 }}
      style={{ background: theme.subtle }}
    >
      <Text fontSize={12} color={theme.muted} numberOfLines={0}>
        {m(msg("Table limited to the first 100 rows and 30 columns. Source shows the rest."))}
      </Text>
    </View>
  ) : null;

  if (rows.length <= MAX_EAGER_ROWS) {
    return (
      <ScrollView layout={{ flex: 1 }}>
        <ScrollViewContent layout={{ paddingBottom: BOTTOM_PADDING }}>
          {notice}
          <ScrollView layout={{ flex: undefined, flexDirection: "row" }}>
            <ScrollViewContent layout={{ flexDirection: "column" }}>
              {rows.map((cells, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- Rows retain their position in the preview.
                <TableRow key={index} cells={cells} isHeader={index === 0} />
              ))}
            </ScrollViewContent>
          </ScrollView>
        </ScrollViewContent>
      </ScrollView>
    );
  }

  // The recycled list scrolls vertically inside the horizontal scroller, so the notice stays above
  // it and the content is sized from the widest row instead of measured.
  const columns = Math.max(...rows.map((row) => row.length));
  return (
    <View layout={{ flex: 1 }}>
      {notice}
      <ScrollView layout={{ flex: 1, flexDirection: "row" }}>
        <ScrollViewContent
          layout={{ width: columns * CELL_WIDTH, minWidth: "100%", height: "100%", flexShrink: 0 }}
        >
          <TableList rows={rows} />
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
