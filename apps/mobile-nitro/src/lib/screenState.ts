import { useSyncExternalStore } from "react";
import { useNavigation } from "react-nitro-navigation";

import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";

/** Whether the screen is the focused route of its navigator. */
export function useIsFocused(): boolean {
  const navigation = useNavigation();
  return useSyncExternalStore(
    (onChange) => {
      const offFocus = navigation.addListener("focus", onChange);
      const offBlur = navigation.addListener("blur", onChange);
      return () => {
        offFocus();
        offBlur();
      };
    },
    () => navigation.isFocused(),
  );
}

/** Whether the app is in the foreground; a stream stops in the background. */
export function useAppForeground(): boolean {
  return useSyncExternalStore(onAppStateChange, () => currentAppState() !== "background");
}
