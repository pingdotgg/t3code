import type { KeybindingCommand } from "@t3tools/contracts/keybindings";

/** The keys that do something only while the `shortcuts` flag is on. */
export const PING_SHORTCUT_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "messaging.previousUnread",
  "messaging.nextUnread",
  "messaging.markAllRead",
] as const);
