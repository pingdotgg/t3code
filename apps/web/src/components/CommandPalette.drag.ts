import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { flushSync } from "react-dom";
import { dispatchCommandPalette } from "../commandPaletteStore";
import { splitCandidate } from "../threadSplitStore";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag,
} from "./chat/threadContextDrag";

export function startPaletteThreadDrag(
  event: PointerEvent,
  thread: ScopedThreadRef,
  title: string,
) {
  if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch") return;
  // Closing the palette releases older search results from the shell before the drop.
  const dragged = [{ ...thread, title, splitEligible: splitCandidate(thread) }];
  // The document-owned sensor must survive closing and unmounting the palette on activation.
  return new SidebarPointerSensor({
    event,
    active: `${thread.environmentId}:${thread.threadId}`,
    options: {
      distance: 6,
      onAttach: () => {},
      onFinish: endThreadContextDrag,
      onDrop: (point) => dropThreadContext(point, dragged),
    },
    onStart: () => {
      flushSync(() => dispatchCommandPalette({ _tag: "SetOpen", open: false }));
    },
    onMove: (point) => moveThreadContextDrag(point, { title, count: 1 }, dragged),
    onPending: () => {},
    onAbort: () => {},
    onCancel: () => {},
    onEnd: () => {},
  });
}
