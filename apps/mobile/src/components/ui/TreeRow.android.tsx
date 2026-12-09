import { View } from "react-native";

import { IconButton } from "./IconButton";
import { RowPressable } from "./RowPressable";
import { TreeRowBody, TreeRowControls, TreeRowDisclosure } from "./TreeRow.shared";
import type { TreeRowProps } from "./TreeRow.types";

export { TREE_TEXT_INSET, TreeBranch } from "./TreeRow.shared";

/** Stop stays a separate 48dp button beside the row, its own TalkBack stop. */
export function TreeRow(props: TreeRowProps) {
  const { onPress, stop } = props;
  const body = (
    <TreeRowBody
      {...props}
      controls={
        onPress ? (
          <TreeRowControls>
            <TreeRowDisclosure disclosure={props.disclosure} />
          </TreeRowControls>
        ) : null
      }
    />
  );
  return (
    <View className="flex-row items-center">
      {onPress ? (
        <RowPressable
          accessibilityRole={props.accessibilityRole ?? "link"}
          accessibilityLabel={props.accessibilityLabel}
          accessibilityHint={props.accessibilityHint}
          accessibilityState={props.accessibilityState}
          onPress={onPress}
          className="min-w-0 flex-1 active:opacity-70"
        >
          {body}
        </RowPressable>
      ) : (
        <View
          accessible
          accessibilityLabel={props.accessibilityLabel}
          accessibilityHint={props.accessibilityHint}
          className="min-w-0 flex-1"
        >
          {body}
        </View>
      )}
      {stop ? (
        <View className="mr-2">
          <IconButton
            icon="stop.fill"
            variant="danger"
            accessibilityLabel={stop.accessibilityLabel}
            disabled={stop.disabled}
            onPress={stop.onPress}
          />
        </View>
      ) : null}
    </View>
  );
}
