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

const BOTTOM_EDGE = ["bottom"] as const;

/**
 * Bottom padding for a List or ScrollView whose content insets adjust automatically: `extra` room
 * below the last row, or enough to scroll it above floating chrome reaching `clearing` from the
 * screen's bottom edge. UIKit already insets iOS scroll views by the bottom inset.
 */
export function useListBottomPadding(extra = 0, clearing = 0): number {
  const bottom = useBottomInset();
  return Math.max(bottom + extra, clearing) - (Platform.OS === "ios" ? bottom : 0);
}

// The Duo sidebar's search and compose toolbar, which rests on the rail line. Its glass reaches
// higher than the safe area UIKit reports for it.
const SIDEBAR_TOOLBAR_HEIGHT = 48;

/**
 * Bottom offset for floating chrome: `gap` above what covers the screen, or level with a tab bar
 * beside it (the Duo's rail, an Android split's sidebar). Not inside a KeyboardInset, whose lift
 * needs the resting gap and which lines its last child up with the rail itself.
 */
export function useFloatingBottom(gap: number, minInset = 0): number {
  const bottom = useBottomInset();
  const barLine = useBarLineBeside();
  const splitExpanded = useIsSplitExpanded();
  const role = useSplitRole();
  if (barLine === undefined) return Math.max(bottom, minInset) + gap;
  // Beside the Duo's rail, an expanded split's sidebar has its own toolbar on that line.
  if (role === "sidebar" && splitExpanded) return barLine + SIDEBAR_TOOLBAR_HEIGHT + gap;
  return barLine;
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
