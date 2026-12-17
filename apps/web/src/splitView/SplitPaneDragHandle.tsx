import { GripVerticalIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { use } from "react";

import { Button } from "../components/ui/button";
import { useOwnerWindow } from "../lib/ownerWindow";
import { threadPopoutsSupported } from "../threadPopoutStore";
import { dropThreadOutside } from "../threadPopoutActions";
import { endSplitDrag, previewPopoutDrop, screenPointOutsideWindow } from "./splitDrag";
import { SplitPaneContext } from "./splitPaneContext";

/**
 * Drag past the window edge to show the pane's thread beside a pane of a pop-out window, or in a
 * window of its own there.
 */
export function SplitPaneDragHandle() {
  const gt = useGT();
  const m = useMessages();
  const pane = use(SplitPaneContext);
  const threadRef = pane?.threadRef ?? null;
  // A pane in a pop-out window is already in a window of its own.
  const inMainWindow = useOwnerWindow() === window;
  if (!threadPopoutsSupported || !threadRef || !inMainWindow) return null;
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="ml-1 shrink-0 cursor-grab [-webkit-app-region:no-drag]"
      data-split-chrome
      aria-label={gt`Drag to a new window`}
      onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        previewPopoutDrop({ x: event.clientX, y: event.clientY }, { kind: "thread", threadRef });
      }}
      onPointerUp={(event) => {
        endSplitDrag();
        const outside = screenPointOutsideWindow({ x: event.clientX, y: event.clientY });
        if (outside) dropThreadOutside(threadRef, m, outside);
      }}
      onPointerCancel={endSplitDrag}
    >
      <GripVerticalIcon />
    </Button>
  );
}
