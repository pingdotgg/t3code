import { NavigationContext } from "@react-navigation/native";
import { use, useCallback, useSyncExternalStore } from "react";

import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { shouldAnimateAndroidLoading } from "./androidLoadingSteps";
import { PaneVisibilityContext, usePaneRole } from "./Pane";
import { SheetOpenContext } from "./SheetOpenContext";

const noop = () => undefined;

/**
 * True only while an Android loading animation is enabled, on a visible surface
 * (focused screen or visible split-view sidebar, active tab, open sheet), in an
 * active app, and permitted by Reduce Motion. Safe outside NavigationContext.
 */
export function useAndroidLoadingAnimationActive(enabled = true): boolean {
  const navigation = use(NavigationContext);
  // The sidebar's route stays unfocused under the detail page beside it.
  const inSidebar = usePaneRole() === "sidebar";
  const paneVisible = use(PaneVisibilityContext);
  // A retained tab stays mounted while another tab is shown.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const sheetOpen = use(SheetOpenContext);
  const appIsActive = useAppActive();
  const reduceMotion = useReduceMotionEnabled();

  const subscribeFocus = useCallback(
    (onChange: () => void) => {
      if (!enabled || !navigation) return noop;
      const unsubscribeFocus = navigation.addListener("focus", onChange);
      const unsubscribeBlur = navigation.addListener("blur", onChange);
      return () => {
        unsubscribeFocus();
        unsubscribeBlur();
      };
    },
    [enabled, navigation],
  );

  const screenIsFocused = useSyncExternalStore(
    subscribeFocus,
    () => navigation?.isFocused() ?? true,
    () => navigation?.isFocused() ?? true,
  );

  return shouldAnimateAndroidLoading({
    enabled,
    screenIsFocused,
    inSidebar,
    paneVisible,
    tabActive,
    sheetOpen,
    appIsActive,
    reduceMotion,
  });
}
