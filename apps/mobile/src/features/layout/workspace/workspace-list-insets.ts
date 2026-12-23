import { Platform, type ViewStyle } from "react-native";
import { useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context";

import { ANDROID_READING_MAX_WIDTH } from "../../../lib/layout";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../../native/native-glass";

export function useWorkspaceListContentStyle(
  columnInsets: Pick<EdgeInsets, "left" | "right"> | undefined,
  sidebar: boolean,
): ViewStyle {
  const { left, right } = useSafeAreaInsets();
  if (Platform.OS === "android") {
    // Window dimensions can stay stale after a rotation, so size against the list itself.
    // Equal padding keeps the rows centered when only one side has a cutout.
    const sideInset = Math.max(left, right);
    return {
      width: "100%",
      maxWidth: ANDROID_READING_MAX_WIDTH + sideInset * 2,
      alignSelf: "center",
      paddingLeft: sideInset,
      paddingRight: sideInset,
    };
  }
  const gutter = sidebar ? 8 : 0;
  return {
    paddingLeft: (columnInsets?.left ?? 0) + gutter,
    paddingRight: (columnInsets?.right ?? 0) + gutter,
  };
}

/** How far an empty workspace list keeps its message below a glass bar and its search. */
export function useWorkspaceListEmptyTopInset(): number {
  const insets = useSafeAreaInsets();
  return NATIVE_LIQUID_GLASS_SUPPORTED ? insets.top + 72 : 0;
}
