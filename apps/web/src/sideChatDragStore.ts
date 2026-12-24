import type { Msg } from "gt-react";
import { create } from "zustand";

/** Marks where a side chat's tab can be dropped to open it as a thread. */
export const SIDE_CHAT_DROP_ATTRIBUTE = "data-side-chat-drop";

/** The side chat tab held over the sidebar, and why it cannot be dropped there yet, if so. */
export const useSideChatDragStore = create<{
  readonly over: { readonly blocker: string | Msg | null } | null;
}>(() => ({ over: null }));

/**
 * Follows the pointer while a side chat's tab is dragged. dnd-kit keeps the tab inside its strip, so
 * its own collision detection never reaches the sidebar. `stop` returns whether it ended there.
 */
export function trackSideChatDrag(blocker: string | Msg | null): { readonly stop: () => boolean } {
  const onPointerMove = (event: PointerEvent) => {
    const over =
      document
        .elementFromPoint(event.clientX, event.clientY)
        ?.closest(`[${SIDE_CHAT_DROP_ATTRIBUTE}]`) != null;
    if (over !== (useSideChatDragStore.getState().over !== null)) {
      useSideChatDragStore.setState({ over: over ? { blocker } : null });
    }
  };
  window.addEventListener("pointermove", onPointerMove, true);
  return {
    stop: () => {
      window.removeEventListener("pointermove", onPointerMove, true);
      const over = useSideChatDragStore.getState().over !== null;
      if (over) useSideChatDragStore.setState({ over: null });
      return over;
    },
  };
}
