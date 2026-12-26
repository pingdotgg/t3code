import type { AccessibilityActionEvent } from "react-native";
import { Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { RowPressable } from "./RowPressable";
import {
  TreeRowBody,
  TreeRowControls,
  TreeRowDeleteMenu,
  TreeRowDisclosure,
} from "./TreeRow.shared";
import type { TreeRowProps, TreeRowStop } from "./TreeRow.types";

export { TREE_TEXT_INSET, TreeBranch } from "./TreeRow.shared";

/**
 * The whole row is one VoiceOver element, so Stop sits inside it and is offered as a custom
 * action. Its 44pt box is a real layout box, so a touch anywhere in it never reaches the row.
 */
export function TreeRow(props: TreeRowProps) {
  const { onPress, stop, onDelete } = props;
  const body = (
    <TreeRowBody
      {...props}
      controls={
        stop || onPress ? (
          <TreeRowControls>
            {stop ? <CompactStopButton stop={stop} /> : null}
            {onPress ? <TreeRowDisclosure disclosure={props.disclosure} /> : null}
          </TreeRowControls>
        ) : null
      }
    />
  );
  const accessibility = {
    accessible: true,
    accessibilityLabel: props.accessibilityLabel,
    accessibilityRole: onPress ? (props.accessibilityRole ?? "link") : undefined,
    accessibilityHint: props.accessibilityHint,
    accessibilityState: props.accessibilityState,
    accessibilityActions: [
      ...(onPress ? [{ name: "activate" }] : []),
      ...(stop && !stop.disabled ? [{ name: "stop", label: stop.accessibilityLabel }] : []),
      ...(onDelete ? [{ name: "delete", label: onDelete.label }] : []),
    ],
    onAccessibilityAction: (event: AccessibilityActionEvent) => {
      if (event.nativeEvent.actionName === "activate") onPress?.();
      if (event.nativeEvent.actionName === "stop" && stop && !stop.disabled) stop.onPress();
      if (event.nativeEvent.actionName === "delete") onDelete?.onPress();
    },
  };
  if (!onPress) return <View {...accessibility}>{body}</View>;
  const row = (
    <RowPressable {...accessibility} onPress={onPress} className="active:opacity-70">
      {body}
    </RowPressable>
  );
  return onDelete ? (
    // iOS exposes the menu around the row to VoiceOver, not the row, so both carry the actions.
    <TreeRowDeleteMenu title={props.title} onDelete={onDelete} accessibility={accessibility}>
      {row}
    </TreeRowDeleteMenu>
  ) : (
    row
  );
}

function CompactStopButton(props: { readonly stop: TreeRowStop }) {
  const { disabled } = props.stop;
  return (
    // Never `disabled`: a disabled Pressable declines the touch and the row would open instead.
    <Pressable
      accessible={false}
      onPress={disabled ? undefined : props.stop.onPress}
      className="size-11 items-center justify-center"
    >
      <View
        className={cn(
          "size-7 items-center justify-center rounded-full",
          disabled ? "bg-subtle-strong" : "bg-danger",
        )}
      >
        <SymbolView
          name="stop.fill"
          size={12}
          tintColorClassName={disabled ? "accent-icon-subtle" : "accent-danger-foreground"}
        />
      </View>
    </Pressable>
  );
}
