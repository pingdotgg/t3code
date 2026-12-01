import { createContext, use, useEffect, useEffectEvent } from "react";
import { BackHandler } from "react-native";

import { usePaneRole } from "../components/ui/Pane";
import { NativeWorkspaceTabActivityContext } from "../native/v5-workspace-context";
import { useIsFocusedWhile } from "./useIsFocusedWhile";

/**
 * Whether content drawn under another route is on top, for Back. Android's Settings list draws
 * inside Home, whose route stays blurred under the Settings route while the list shows.
 */
export const HardwareBackFocusContext = createContext<boolean | null>(null);

/**
 * Android hardware back while `active` and the owning screen is focused.
 * Keyed on those alone, not `onBack`: BackHandler calls the newest listener
 * first, so re-registering per render lets a covered screen consume Back.
 */
export function useHardwareBack(active: boolean, onBack: () => boolean) {
  // The sidebar's route stays unfocused under the page beside it.
  const inSidebar = usePaneRole() === "sidebar";
  // A retained tab stays mounted while another tab is shown.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const focusOverride = use(HardwareBackFocusContext);
  const routeFocused = useIsFocusedWhile(active && tabActive && focusOverride === null);
  const focused = ((focusOverride ?? routeFocused) || inSidebar) && tabActive;
  const handleBack = useEffectEvent(onBack);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to BackHandler for the focused screen's lifetime
  useEffect(() => {
    if (!active || !focused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => handleBack());
    return () => subscription.remove();
  }, [active, focused]);
}
