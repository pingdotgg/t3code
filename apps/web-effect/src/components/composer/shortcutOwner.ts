// apps/web's useChatShortcuts: a key press belongs to the side chat pane it was pressed in, and
// every other press to the main chat. Each composer listens on the document, so it acts only on
// presses its own pane owns. Kit popups open in the top layer without leaving the element that
// renders them, so a press in a side chat's menu is still inside that pane.
export const SIDE_CHAT_PANE = "[data-side-chat-pane]";

/** The part of an element the owner rule reads. */
export interface OwnerElement {
  readonly closest: (selector: string) => OwnerElement | null;
  readonly getAttribute: (name: string) => string | null;
}

/** The side chat a press on `focused` belongs to, by its thread id; null for the main chat. */
export const sideChatOwnerOf = (focused: OwnerElement | null): string | null =>
  focused?.closest(SIDE_CHAT_PANE)?.getAttribute("data-side-chat-pane") ?? null;

/**
 * Whether a composer owns a press on `focused`: the side chat composer of thread `sideChat`, or
 * the main chat's when `sideChat` is null.
 */
export const composerOwnsPress = (sideChat: string | null, focused: OwnerElement | null) =>
  sideChatOwnerOf(focused) === sideChat;
