/* oxlint-disable react/no-array-index-key -- Captured table cells have stable positions and may contain identical values. */
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";
import type { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { AppText as Text } from "../../components/ui/AppText";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useUnadjustedBottomInset } from "../../components/ui/useBarInset";
import { FilePreviewNotice } from "./FilePreviewFeedback";

export function DelimitedFilePreview(props: {
  readonly table: ReturnType<typeof parseDelimitedPreview>;
}) {
  const gt = useGT();
  const bottomInset = useUnadjustedBottomInset();
  return (
    <NativeScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={bottomInset > 0 ? { paddingBottom: bottomInset } : undefined}
    >
      {props.table.truncated ? (
        <FilePreviewNotice>
          {gt`Table limited to the first 100 rows and 30 columns. Source shows the rest.`}
        </FilePreviewNotice>
      ) : null}
      <ScrollView horizontal>
        <View>
          {props.table.rows.map((row, rowIndex) => (
            <View key={rowIndex} className={rowIndex === 0 ? "flex-row bg-subtle" : "flex-row"}>
              {row.map((cell, columnIndex) => (
                <View key={columnIndex} className="w-48 border-r border-b border-border px-3 py-2">
                  <Text
                    selectable
                    className={
                      rowIndex === 0
                        ? "text-sm font-t3-semibold text-foreground"
                        : "text-sm text-foreground"
                    }
                  >
                    {cell}
                  </Text>
                </View>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </NativeScrollView>
  );
}
