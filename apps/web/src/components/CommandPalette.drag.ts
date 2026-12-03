import type { ScopedThreadRef } from "@t3tools/contracts";
import { flushSync } from "react-dom";
import { dispatchCommandPalette, useCommandPaletteStore } from "../commandPaletteStore";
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
  const palette = useCommandPaletteStore.getState();
  // A held press belongs to the palette view it started in; a mode switch or close strands it.
  const unsubscribe = useCommandPaletteStore.subscribe((next) => {
    if (
      next.open !== palette.open ||
      next.mode !== palette.mode ||
      next.session !== palette.session
    )
      sensor.cancel();
  });
  // The document-owned sensor must survive closing and unmounting the palette on activation.
  const sensor = new SidebarPointerSensor({
    event,
    active: `${thread.environmentId}:${thread.threadId}`,
    options: {
      distance: 6,
      onAttach: () => {},
      onFinish: () => {
        unsubscribe();
        endThreadContextDrag();
      },
      onDrop: (point) => dropThreadContext(point, [{ ...thread, title }]),
    },
    onStart: () => {
      unsubscribe();
      flushSync(() => dispatchCommandPalette({ _tag: "SetOpen", open: false }));
    },
    onMove: (point) => moveThreadContextDrag(point, { title, count: 1 }),
    onPending: () => {},
    onAbort: () => {},
    onCancel: () => {},
    onEnd: () => {},
  });
  return sensor;
}
