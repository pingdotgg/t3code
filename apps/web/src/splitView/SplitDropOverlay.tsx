import { T } from "gt-react";

import { useSplitDropPreview, useSplitNewDragChip } from "./splitDrag";

const STRIP_FRACTION = 0.5;

/** Drawn once in the main window, and once in each pop-out window with its name. */
export function SplitDropOverlay({ windowName }: { readonly windowName?: string }) {
  const shown = useSplitDropPreview();
  const preview = shown?.windowName === windowName ? shown : null;
  const followed = useSplitNewDragChip();
  const chip = windowName === undefined ? followed : null;
  if (!preview && !chip) return null;

  let zone = null;
  if (preview) {
    const { rect, side } = preview;
    const width = side === "left" || side === "right" ? rect.width * STRIP_FRACTION : rect.width;
    const height = side === "top" || side === "bottom" ? rect.height * STRIP_FRACTION : rect.height;
    const left = side === "right" ? rect.left + rect.width - width : rect.left;
    const top = side === "bottom" ? rect.top + rect.height - height : rect.top;
    zone = (
      <div
        className="pointer-events-none fixed z-50 flex items-center justify-center rounded-lg bg-foreground/5 ring-1 ring-foreground/30"
        style={{ left, top, width, height }}
      >
        <span className="rounded-full bg-popover px-3 py-1 text-xs font-medium text-popover-foreground shadow-md">
          <T>Split view</T>
        </span>
      </div>
    );
  }

  return (
    <>
      {zone}
      {chip ? (
        <div
          className="pointer-events-none fixed z-50 rounded-md bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md"
          style={{ left: chip.x + 12, top: chip.y + 12 }}
        >
          <T>New session</T>
        </div>
      ) : null}
    </>
  );
}
