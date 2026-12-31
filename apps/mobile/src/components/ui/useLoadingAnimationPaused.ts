import { use } from "react";

import { PaneHiddenContext } from "./Pane";
import { SheetOpenContext } from "./SheetOpenContext";

/**
 * True where a looping loading animation is mounted but has no viewer: a covered or collapsed
 * pane, or a sheet that is closing. Android's native indicators stop for everything a view can
 * see for itself (detached, transparent, off screen, backgrounded, animations off).
 */
export function useLoadingAnimationPaused() {
  const paneHidden = use(PaneHiddenContext);
  const sheetOpen = use(SheetOpenContext);
  return paneHidden || !sheetOpen;
}
