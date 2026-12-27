// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

export const MINI_CHAT_PREFIX = "t3-thread-popout:quick-";
export const DEFAULT_QUICK_CHAT_SHORTCUT = "CommandOrControl+Shift+Space";

// A system-wide binding must leave typing and common editing shortcuts available in other apps.
export function isQuickChatShortcut(value: string): boolean {
  return (
    /^CommandOrControl\+(?:Alt\+(?:Shift\+)?|Shift\+)(?:Space|[A-Z0-9]|F(?:[1-9]|1[0-2]))$/.test(
      value,
    ) && !/^CommandOrControl\+(?:Shift\+(?:[345QZ]|T)|Alt\+Space)$/.test(value)
  );
}

export function quickChatShortcut(
  event: { code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean },
  mac: boolean,
): string | null {
  if (!(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return null;
  const key = event.code.replace(/^(?:Key|Digit)/, "");
  const value = `CommandOrControl+${event.altKey ? "Alt+" : ""}${event.shiftKey ? "Shift+" : ""}${key}`;
  return isQuickChatShortcut(value) ? value : null;
}
