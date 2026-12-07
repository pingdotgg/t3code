/* oxlint-disable react/no-array-index-key -- Captured table cells have stable positions and may contain identical values. */
import { useGT } from "gt-react-native";
import { ScrollView, StyleSheet, View } from "react-native";
import type { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { MOBILE_TABLE_LAYOUT } from "@t3tools/shared/mobileSurfaceStyle";
import { AppText as Text } from "../../components/ui/AppText";
import { SurfaceFrame } from "../../components/ui/SurfaceFrame";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { FilePreviewNotice } from "./FilePreviewFeedback";

const DELIMITED_COLUMN_MIN_WIDTH = 192;

export function DelimitedFilePreview(props: {
  readonly table: ReturnType<typeof parseDelimitedPreview>;
}) {
  const gt = useGT();
  const { table, tableSurface } = useAppearancePreferences().surfaceTokens;
  const columnCount = props.table.rows.reduce((max, row) => Math.max(max, row.length), 0);
  const headerRule = {
    borderBottomColor: table.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  };
  const rowRule = {
    borderBottomColor: table.hairline,
    borderBottomWidth: StyleSheet.hairlineWidth,
  };
  const columnRule = { borderEndColor: table.hairline, borderEndWidth: StyleSheet.hairlineWidth };
  const cellStyle = {
    minWidth: DELIMITED_COLUMN_MIN_WIDTH,
    flexBasis: DELIMITED_COLUMN_MIN_WIDTH,
    flexGrow: 1,
    flexShrink: 0,
    paddingHorizontal: MOBILE_TABLE_LAYOUT.cellPaddingHorizontal,
    paddingVertical: MOBILE_TABLE_LAYOUT.cellPaddingVertical,
  };
  return (
    <NativeScrollView className="flex-1" contentInsetAdjustmentBehavior="automatic">
      {props.table.truncated ? (
        <FilePreviewNotice>
          {gt`Table limited to the first 100 rows and 30 columns. Source shows the rest.`}
        </FilePreviewNotice>
      ) : null}
      <SurfaceFrame
        tokens={tableSurface}
        borderRadius={MOBILE_TABLE_LAYOUT.borderRadius}
        style={{ marginHorizontal: 12, marginVertical: 8 }}
      >
        <ScrollView
          horizontal
          bounces={false}
          showsHorizontalScrollIndicator
          contentContainerStyle={{ minWidth: "100%", flexGrow: 1 }}
        >
          <View style={{ flexGrow: 1 }}>
            {props.table.rows.map((row, rowIndex) => (
              <View
                key={rowIndex}
                className="flex-row"
                style={[
                  rowIndex === 0 &&
                    table.headerOverlay !== "transparent" && {
                      backgroundColor: table.headerOverlay,
                    },
                  rowIndex < props.table.rows.length - 1 && (rowIndex === 0 ? headerRule : rowRule),
                ]}
              >
                {Array.from({ length: columnCount }, (_, columnIndex) => (
                  <View
                    key={columnIndex}
                    style={[
                      cellStyle,
                      table.columnRules && columnIndex < columnCount - 1 && columnRule,
                    ]}
                  >
                    <Text
                      selectable
                      className={
                        rowIndex === 0
                          ? table.headerBold
                            ? "text-sm font-t3-semibold tabular-nums text-foreground"
                            : "text-sm font-t3-medium tabular-nums text-foreground"
                          : "text-sm tabular-nums text-foreground"
                      }
                    >
                      {row[columnIndex] ?? ""}
                    </Text>
                  </View>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      </SurfaceFrame>
    </NativeScrollView>
  );
}
