import { Platform } from "nitro-ui-core";

import { useIsSplitExpanded, useSplitRole } from "../navigation/splitView.ts";
import { useIOSChromePosture } from "./chromePosture.ts";
import { useSafeAreaEdges } from "./safeArea.ts";
import { bottomBarLine } from "./uikit.ts";

/**
 * How much of the screen's bottom is covered: system bars plus the app's own chrome over this
 * screen. Native counts that chrome into the safe area (iOS's floating tab bar on tab roots,
 * Android's compose button), so nothing here restates a bar's or button's size.
 */
export function useBottomInset(): number {
  return useSafeAreaEdges(BOTTOM_EDGE).bottom;
}

/** The bottom safe area on Android, where scroll and web views don't inset themselves; 0 on iOS. */
export function useUnadjustedBottomInset(): number {
  const bottom = useBottomInset();
  return Platform.OS === "android" ? bottom : 0;
}

const BOTTOM_EDGE = ["bottom"] as const;

// The Duo sidebar's search and compose toolbar rests on the rail line. Its glass, and the touches it
// takes above that, reach higher than the safe area UIKit reports for it.
const SIDEBAR_TOOLBAR_HEIGHT = 48;
const SIDEBAR_TOOLBAR_TOUCH_SLOP = 24;

/** How high the unfolded Duo sidebar's toolbar reaches, or undefined on screens without it. */
function useSidebarToolbarTop(): number | undefined {
  const barLine = useBarLineBeside();
  const splitExpanded = useIsSplitExpanded();
  const role = useSplitRole();
  return barLine !== undefined && role === "sidebar" && splitExpanded
    ? barLine + SIDEBAR_TOOLBAR_HEIGHT
    : undefined;
}

/**
 * Bottom padding for a List or ScrollView whose content insets adjust automatically: `extra` room
 * below the last row, or enough to scroll it above floating chrome reaching `clearing` from the
 * screen's bottom edge. UIKit already insets iOS scroll views by the bottom inset.
 */
export function useListBottomPadding(extra = 0, clearing = 0): number {
  const bottom = useBottomInset();
  const toolbarTop = useSidebarToolbarTop();
  const toolbar = toolbarTop === undefined ? 0 : toolbarTop + SIDEBAR_TOOLBAR_TOUCH_SLOP;
  return Math.max(bottom + extra, clearing, toolbar) - (Platform.OS === "ios" ? bottom : 0);
}

/**
 * Bottom offset for floating chrome: `gap` above what covers the screen, or level with a tab bar
 * beside it (the Duo's rail, an Android split's sidebar). Not inside a KeyboardInset, whose lift
 * needs the resting gap and which lines its last child up with the rail itself.
 */
export function useFloatingBottom(gap: number, minInset = 0): number {
  const bottom = useBottomInset();
  const barLine = useBarLineBeside();
  const toolbarTop = useSidebarToolbarTop();
  if (toolbarTop !== undefined) return toolbarTop + gap;
  return barLine ?? Math.max(bottom, minInset) + gap;
}

/** The tab bar's line when it sits beside this screen rather than below it. */
export function useBarLineBeside(): number | undefined {
  // Native reports the line without a change event; these change whenever it does.
  useIOSChromePosture();
  useIsSplitExpanded();
  const role = useSplitRole();
  if (role === "sheet") return undefined;
  // Android draws the bar under the sidebar column, and beside every other column.
  if (Platform.OS === "android" && role === "sidebar") return undefined;
  return bottomBarLine();
}
