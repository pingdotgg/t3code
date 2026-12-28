import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

/** Marks where a side chat's tab can be dropped to open it as a thread. */
export const SIDE_CHAT_DROP_ATTRIBUTE = "data-side-chat-drop";

/** The side chat whose tab is held over the sidebar. */
export const useSideChatDragStore = create<{
  readonly over: ScopedThreadRef | null;
}>(() => ({ over: null }));

/**
 * Follows the pointer while a side chat's tab is dragged. dnd-kit keeps the tab inside its strip, so
 * its own collision detection never reaches the sidebar. `stop` returns whether it ended there.
 */
export function trackSideChatDrag(sideChat: ScopedThreadRef): { readonly stop: () => boolean } {
  const onPointer = (event: PointerEvent) => {
    const over =
      document
        .elementFromPoint(event.clientX, event.clientY)
        ?.closest(`[${SIDE_CHAT_DROP_ATTRIBUTE}]`) != null;
    if (over !== (useSideChatDragStore.getState().over !== null)) {
      useSideChatDragStore.setState({ over: over ? sideChat : null });
    }
  };
  window.addEventListener("pointermove", onPointer, true);
  // Capture on window runs before the sensor ends the drag, so `stop` sees where it was released.
  window.addEventListener("pointerup", onPointer, true);
  return {
    stop: () => {
      window.removeEventListener("pointermove", onPointer, true);
      window.removeEventListener("pointerup", onPointer, true);
      const over = useSideChatDragStore.getState().over !== null;
      if (over) useSideChatDragStore.setState({ over: null });
      return over;
    },
  };
}
