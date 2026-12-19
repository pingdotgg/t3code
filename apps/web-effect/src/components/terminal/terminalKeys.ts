import { isMacPlatform, normalizeEventKey, resolveEventKeys } from "@t3tools/shared/keybindings";

interface KeyLike {
  readonly key: string;
  readonly code?: string;
  readonly type?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

const WORD_BACKWARD = "\u001bb";
const WORD_FORWARD = "\u001bf";
const LINE_START = "\u0001";
const LINE_END = "\u0005";
const DELETE_TO_LINE_START = "\u0015";
/** Form feed: the shell redraws its prompt on a cleared screen. */
export const TERMINAL_CLEAR = "\u000c";

/** apps/web's isTerminalClearShortcut: Ctrl+L, and Cmd+K on macOS. */
export function isTerminalClearShortcut(event: KeyLike, platform: string): boolean {
  if (event.type !== undefined && event.type !== "keydown") return false;
  const key = event.key.toLowerCase();
  if (key === "l" && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    return true;
  }
  return (
    isMacPlatform(platform) &&
    key === "k" &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  );
}

/** apps/web's terminalDeleteShortcutData: Cmd+Backspace deletes to the line start on macOS. */
export function terminalDeleteShortcutData(event: KeyLike, platform: string): string | null {
  if (event.type !== undefined && event.type !== "keydown") return null;
  if (!isMacPlatform(platform) || normalizeEventKey(event.key) !== "backspace") return null;
  return event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
    ? DELETE_TO_LINE_START
    : null;
}

/**
 * apps/web's terminalNavigationShortcutData: Option+arrows move by word, and on macOS Cmd+arrows
 * move to the line's ends.
 */
export function terminalNavigationShortcutData(event: KeyLike, platform: string): string | null {
  if (event.type !== undefined && event.type !== "keydown") return null;
  if (event.shiftKey) return null;
  const key = normalizeEventKey(event.key);
  if (key !== "arrowleft" && key !== "arrowright") return null;
  const moveWord = key === "arrowleft" ? WORD_BACKWARD : WORD_FORWARD;
  const moveLine = key === "arrowleft" ? LINE_START : LINE_END;
  if (event.altKey && !event.metaKey && !event.ctrlKey) return moveWord;
  if (isMacPlatform(platform) && event.metaKey && !event.altKey && !event.ctrlKey) return moveLine;
  return null;
}

/** apps/web's isTerminalFindShortcut: Cmd+F on macOS; elsewhere Ctrl+Shift+F, so Ctrl+F still reaches the shell. */
export function isTerminalFindShortcut(event: KeyLike, platform: string): boolean {
  if (event.type !== undefined && event.type !== "keydown") return false;
  if (event.altKey || !resolveEventKeys(event).has("f")) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey && !event.shiftKey
    : event.ctrlKey && event.shiftKey && !event.metaKey;
}
