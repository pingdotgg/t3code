import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * Bottom padding for a sheet's scrolling content. On iOS a sheet whose field holds the keyboard
 * rides on it, and the keyboard covers the home indicator, so no safe-area inset is needed.
 */
export function useSheetContentBottomInset(keyboardUp: boolean) {
  const { bottom } = useSafeAreaInsets();
  return Platform.OS === "ios" && keyboardUp ? 20 : Math.max(20, bottom);
}
