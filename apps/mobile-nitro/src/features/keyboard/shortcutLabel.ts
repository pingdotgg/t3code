import { Platform } from "nitro-ui-core";

/** How a shortcut is written on this platform. Android keyboards use Ctrl where Apple's use Command. */
export function shortcutLabel(key: string, modifier?: "shift" | "option"): string {
  if (Platform.OS === "android") {
    const extra = modifier === undefined ? "" : modifier === "shift" ? "Shift+" : "Alt+";
    return `Ctrl+${extra}${key}`;
  }
  const extra = modifier === undefined ? "" : modifier === "shift" ? "⇧" : "⌥";
  return `${extra}⌘${key}`;
}
