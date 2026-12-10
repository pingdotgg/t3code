import { Pressable, useWindowDimensions, View } from "react-native";

import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { RowPressable } from "./RowPressable";
import {
  TREE_DISCLOSURE_SIZE,
  TREE_PAD_X,
  TREE_PAD_Y,
  TreeRowBody,
  TreeRowControls,
  TreeRowDisclosure,
} from "./TreeRow.shared";
import type { TreeRowProps, TreeRowStop } from "./TreeRow.types";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

export { TREE_TEXT_INSET, TreeBranch } from "./TreeRow.shared";

/**
 * Matches iOS's compact 28dp Stop circle left of the flush-right disclosure (`[●] [>]`).
 * `TreeRowBody` reserves the stop slot inside `RowPressable` so the disclosure chevron stays part
 * of the row target and `footer` keeps full width; the 48dp Material stop button renders as a
 * sibling over that slot so TalkBack gets its own focus stop without nesting Pressables.
 */
export function TreeRow(props: TreeRowProps) {
  const { onPress, stop } = props;
  const { buttonSize } = useAndroidControlSizing();
  const { fontScale } = useWindowDimensions();
  const body = (
    <TreeRowBody
      {...props}
      controls={
        stop || onPress ? (
          <TreeRowControls>
            {stop ? <View style={{ width: buttonSize }} /> : null}
            {onPress ? <TreeRowDisclosure disclosure={props.disclosure} /> : null}
          </TreeRowControls>
        ) : null
      }
    />
  );

  const mainRow = onPress ? (
    <RowPressable
      accessibilityRole={props.accessibilityRole ?? "link"}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={props.accessibilityState}
      onPress={onPress}
      className="active:opacity-70"
    >
      {body}
    </RowPressable>
  ) : (
    <View
      accessible
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
    >
      {body}
    </View>
  );

  if (!stop) {
    return mainRow;
  }

  const rightOffset = TREE_PAD_X + (onPress ? TREE_DISCLOSURE_SIZE : 0);
  const footerAlignedTop = Math.max(
    0,
    Math.round(TREE_PAD_Y + (18 * fontScale + 2 + 16 * fontScale) / 2 - buttonSize / 2),
  );

  return (
    <View className="relative">
      {mainRow}
      <View
        pointerEvents="box-none"
        className="absolute justify-center"
        style={{
          right: rightOffset,
          ...(props.footer ? { top: footerAlignedTop } : { top: 0, bottom: 0 }),
        }}
      >
        <AndroidCompactStopButton stop={stop} buttonSize={buttonSize} />
      </View>
    </View>
  );
}

function AndroidCompactStopButton(props: {
  readonly stop: TreeRowStop;
  readonly buttonSize: number;
}) {
  const { disabled } = props.stop;
  const { buttonSize } = props;
  return (
    // Never `disabled`: a disabled Pressable declines the touch and the sibling row underneath would open instead.
    <Pressable
      accessible
      accessibilityRole="button"
      accessibilityLabel={props.stop.accessibilityLabel}
      accessibilityState={{ disabled: Boolean(disabled) }}
      onPress={disabled ? undefined : props.stop.onPress}
      android_ripple={
        disabled
          ? undefined
          : {
              borderless: true,
              radius: Math.round(buttonSize / 2),
            }
      }
      className={cn("items-center justify-center", !disabled && "active:opacity-70")}
      style={{ width: buttonSize, height: buttonSize }}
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
