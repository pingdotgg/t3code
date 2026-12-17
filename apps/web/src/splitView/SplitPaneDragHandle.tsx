import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { GripVerticalIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { type PointerEvent, use } from "react";

import { Button } from "../components/ui/button";
import { useOwnerWindow } from "../lib/ownerWindow";
import {
  setPopoutWindowLayout,
  threadPopoutsSupported,
  useThreadPopoutStore,
} from "../threadPopoutStore";
import { dropThreadOutside } from "../threadPopoutActions";
import {
  endSplitDrag,
  movePopoutPaneDrag,
  previewPopoutDrop,
  screenPointOutsideWindow,
} from "./splitDrag";
import { SplitPaneContext } from "./splitPaneContext";

/**
 * In the main window, drag past the window edge to show the pane's thread beside a pane of a
 * pop-out window, or in a window of its own there. In a pop-out window, drag onto another pane to
 * move the pane beside it.
 */
export function SplitPaneDragHandle() {
  const gt = useGT();
  const m = useMessages();
  const pane = use(SplitPaneContext);
  const threadRef = pane?.threadRef ?? null;
  const view = useOwnerWindow();
  const inMainWindow = view === window;
  const paneKey = threadRef ? scopedThreadKey(threadRef) : null;
  const windowPanes = useThreadPopoutStore((state) =>
    inMainWindow ? 0 : state.popouts.filter((popout) => popout.window === view).length,
  );
  if (!threadPopoutsSupported || !threadRef || !paneKey) return null;
  if (!inMainWindow && windowPanes < 2) return null;
  const move = (event: PointerEvent) =>
    movePopoutPaneDrag(view, { x: event.clientX, y: event.clientY }, paneKey);
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="ml-1 shrink-0 cursor-grab [-webkit-app-region:no-drag]"
      data-split-chrome
      aria-label={inMainWindow ? gt`Drag to a new window` : gt`Drag to move the pane`}
      onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        if (!inMainWindow) move(event);
        else
          previewPopoutDrop({ x: event.clientX, y: event.clientY }, { kind: "thread", threadRef });
      }}
      onPointerUp={(event) => {
        if (!inMainWindow) {
          const moved = move(event);
          endSplitDrag();
          if (moved) setPopoutWindowLayout(moved.name, moved.layout);
          return;
        }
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
