import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";
import { useRootContext } from "nitro-ui-renderer";

import { useIsSplitExpanded } from "../../navigation/splitView.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { computeThreadContentInsets } from "./embedWidth.logic.ts";

/** The timeline's side padding for full-width rows. */
export const TIMELINE_GUTTER = 16;

/** The screen's content size, following rotation and split view (nitro-ui-navigation's hook). */
export function useScreenSize(): { readonly width: number; readonly height: number } {
  const controller = useRootContext();
  const store = useMemo(() => {
    const last = { size: { width: 0, height: 0 } };
    const read = () => {
      const frame = controller.view.getFrame();
      if (frame.width !== last.size.width || frame.height !== last.size.height) {
        last.size = { width: frame.width, height: frame.height };
      }
      return last.size;
    };
    return {
      getSnapshot: read,
      subscribe: (onChange: () => void) => controller.addOnSizeChangedListener(onChange).remove,
    };
  }, [controller]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * Horizontal insets for the thread timeline and composer: clears asymmetric safe areas (sidebar
 * and Duo vertical rail) and centers the reading column when wider than the max content width.
 */
const SIDE_EDGES = ["left", "right"] as const;
const NO_EDGES = [] as const;

export function useThreadScreenBounds() {
  const { width, height } = useScreenSize();
  // Android portrait has no horizontal system bars or cutouts; skipping left/right safe area
  // avoids reacting to ScreenAxisTransition's translationX every frame during screen push.
  const readSideInsets = Platform.OS !== "android" || (height > 0 && width > height);
  const insets = useSafeArea(...(readSideInsets ? SIDE_EDGES : NO_EDGES));
  return { width, height, safeLeft: insets.left, safeRight: insets.right };
}

// Split panes share one native screen. Their parent already clears its sidebar and rail.
export const ThreadPaneWidthContext = createContext<number | null>(null);

export function useThreadContentInsets() {
  const screen = useThreadScreenBounds();
  const paneWidth = useContext(ThreadPaneWidthContext);
  const splitExpanded = useIsSplitExpanded();
  return computeThreadContentInsets({
    ...(paneWidth === null ? screen : { width: paneWidth, safeLeft: 0, safeRight: 0 }),
    splitExpanded,
    isAndroid: Platform.OS === "android",
  });
}

/**
 * The width a full-width timeline embed draws at. Web pages size themselves from it, so it is
 * known before layout rather than measured.
 */
export function useTimelineEmbedWidth(): number {
  const { contentWidth } = useThreadContentInsets();
  return Math.max(0, Math.floor(contentWidth - 2 * TIMELINE_GUTTER));
}
