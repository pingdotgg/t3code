import { useSyncExternalStore } from "react";
import { useNavigation } from "nitro-ui-navigation";

import { useOptionalSplitView, useSplitRole } from "../navigation/splitView.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { isAppActive } from "./screenState.logic.ts";

/**
 * Whether the screen is focused or visibly active as a sidebar beside a detail column in an
 * expanded split view. On compact phones (`isCollapsed`), this matches `navigation.isFocused()`.
 */
export function useIsFocused(): boolean {
  const navigation = useNavigation();
  const split = useOptionalSplitView();
  const role = useSplitRole();
  const expandedSidebar = role === "sidebar" && split !== null && !split.isCollapsed;
  const parent = expandedSidebar ? navigation.getParent() : undefined;

  return useSyncExternalStore(
    (onChange) => {
      const offFocus = navigation.addListener("focus", onChange);
      const offBlur = navigation.addListener("blur", onChange);
      if (parent === undefined) {
        return () => {
          offFocus();
          offBlur();
        };
      }
      const offParentFocus = parent.addListener("focus", onChange);
      const offParentBlur = parent.addListener("blur", onChange);
      return () => {
        offFocus();
        offBlur();
        offParentFocus();
        offParentBlur();
      };
    },
    () =>
      navigation.isFocused() || (expandedSidebar && (parent === undefined || parent.isFocused())),
  );
}

/** Whether the app is in the foreground; a stream stops in the background. */
export function useAppForeground(): boolean {
  return useSyncExternalStore(onAppStateChange, () => currentAppState() !== "background");
}

/** Whether the app is active and able to present the screen to the user. */
export function useAppActive(): boolean {
  return useSyncExternalStore(onAppStateChange, () => isAppActive(currentAppState()));
}
