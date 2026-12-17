import { GripVerticalIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { use } from "react";

import { Button } from "../components/ui/button";
import { useOwnerWindow } from "../lib/ownerWindow";
import { threadPopoutsSupported } from "../threadPopoutStore";
import { popOutThread } from "../threadPopoutActions";
import { screenPointOutsideWindow } from "./splitDrag";
import { SplitPaneContext } from "./splitPaneContext";

/** Drag past the window edge to move the pane's thread into its own window there. */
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
      onPointerUp={(event) => {
        const outside = screenPointOutsideWindow({ x: event.clientX, y: event.clientY });
        if (outside) popOutThread(threadRef, m, outside);
      }}
    >
      <GripVerticalIcon />
    </Button>
  );
}
