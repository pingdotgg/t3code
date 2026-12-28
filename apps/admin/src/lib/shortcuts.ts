type KeyPress = Pick<
  KeyboardEvent,
  "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing"
>;

export const IS_MAC = /mac|iphone|ipad|ipod/iu.test(navigator.platform);

/** ⌘K on a Mac, where Ctrl+K deletes to the end of the line, and Ctrl+K elsewhere. */
export const isPaletteShortcut = (event: KeyPress, isMac = IS_MAC) =>
  event.key.toLowerCase() === "k" &&
  (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
  !event.altKey &&
  !event.shiftKey &&
  !event.isComposing;

export const isModEnter = (event: KeyPress) =>
  event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing;
