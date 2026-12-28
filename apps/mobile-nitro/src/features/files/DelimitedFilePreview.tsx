import type { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";

const COLUMN_WIDTH = 180;

/** apps/mobile's DelimitedFilePreview: horizontally and vertically scrollable CSV/TSV table. */
export function DelimitedFilePreview(props: {
  readonly table: ReturnType<typeof parseDelimitedPreview>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const bottomPadding = useListBottomPadding(28);
  // Without a width of its own, Starlight caps the content at the viewport and the rest cannot be reached.
  const tableWidth = Math.max(0, ...props.table.rows.map((row) => row.length)) * COLUMN_WIDTH;
  return (
    <ScrollView layout={{ flex: 1 }}>
      <ScrollViewContent layout={{ paddingBottom: bottomPadding }}>
        {props.table.truncated ? (
          <View
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10 }}
            style={{ background: theme.subtle }}
          >
            <Text fontSize={12} color={theme.muted} numberOfLines={0}>
              {m(msg("Table limited to the first 100 rows and 30 columns. Source shows the rest."))}
            </Text>
          </View>
        ) : null}
        <ScrollView layout={{ flex: undefined, flexDirection: "row" }}>
          <ScrollViewContent layout={{ flexDirection: "column", width: tableWidth }}>
            {props.table.rows
              .map((row, rowIndex) => ({
                key: `r${rowIndex}`,
                isHeader: rowIndex === 0,
                cells: row.map((cell, columnIndex) => ({
                  key: `r${rowIndex}:c${columnIndex}`,
                  value: cell,
                })),
              }))
              .map((row) => (
                <View
                  key={row.key}
                  layout={{ flexDirection: "row" }}
                  style={row.isHeader ? { background: theme.subtle } : undefined}
                >
                  {row.cells.map((cell) => (
                    <View
                      key={cell.key}
                      layout={{
                        width: COLUMN_WIDTH,
                        paddingLeft: 12,
                        paddingRight: 12,
                        paddingTop: 8,
                        paddingBottom: 8,
                        borderWidth: 0.5,
                      }}
                      style={{ borderColor: theme.border }}
                    >
                      <Text
                        fontSize={13}
                        fontWeight={row.isHeader ? "semibold" : "regular"}
                        color={theme.foreground}
                        numberOfLines={0}
                      >
                        {cell.value}
                      </Text>
                    </View>
                  ))}
                </View>
              ))}
          </ScrollViewContent>
        </ScrollView>
      </ScrollViewContent>
    </ScrollView>
  );
}
