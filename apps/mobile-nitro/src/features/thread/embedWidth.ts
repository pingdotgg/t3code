import { useMemo, useSyncExternalStore } from "react";
import { useRootContext } from "react-nitro-renderer";
import { useSafeArea } from "../../ui/safeArea.ts";

/** The timeline's side padding for full-width rows. */
export const TIMELINE_GUTTER = 16;

/** The screen's content size, following rotation and split view (react-nitro-navigation's hook). */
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
 * The width a full-width timeline embed draws at. Web pages size themselves from it, so it is
 * known before layout rather than measured.
 */
export function useTimelineEmbedWidth(): number {
  const { width } = useScreenSize();
  const insets = useSafeArea("left", "right");
  return Math.max(0, Math.floor(width - insets.left - insets.right - 2 * TIMELINE_GUTTER));
}
