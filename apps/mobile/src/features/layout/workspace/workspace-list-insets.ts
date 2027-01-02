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
    // Size against the list during rotation. The width limit includes the cutout padding.
    return {
      width: "100%",
      maxWidth: ANDROID_READING_MAX_WIDTH + left + right,
      alignSelf: "center",
      paddingLeft: left,
      paddingRight: right,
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
