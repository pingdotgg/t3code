import { spaceTableCells } from "@t2code/client-runtime/spaces";
import type { SpaceTableBlock } from "@t2code/contracts/spaces";
import { ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** A table block as a read-only grid that scrolls sideways; the first row is bold when it is a header. */
export function SpacesTableBlock(props: {
  readonly block: SpaceTableBlock;
  readonly depth: number;
}) {
  const cells = spaceTableCells(props.block);
  if (cells === null) return null;
  const header = props.block.content.headerRow;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="px-4 py-3"
      style={{ marginLeft: props.depth * 16 }}
    >
      <View accessibilityRole="grid" className="border-l border-t border-border">
        {cells.map((row, rowIndex) => (
          // oxlint-disable-next-line react/no-array-index-key -- table rows and cells have no identity beyond their position
          <View key={rowIndex} className="flex-row">
            {row.map((cell, cellIndex) => (
              // oxlint-disable-next-line react/no-array-index-key -- cells have no identity either
              <View key={cellIndex} className="w-32 border-b border-r border-border px-2 py-1.5">
                <Text
                  selectable
                  className={
                    header && rowIndex === 0
                      ? "text-sm font-bold text-foreground"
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
  );
}
