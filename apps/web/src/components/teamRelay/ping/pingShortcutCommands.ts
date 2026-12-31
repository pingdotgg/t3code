import type { KeybindingCommand } from "@t3tools/contracts/keybindings";

import type { PingShortcut } from "./pingViews";

/** The keys the Ping page answers itself, on the conversation in its focused pane. */
export const PING_PAGE_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "messaging.previousUnread",
  "messaging.nextUnread",
  "messaging.markAllRead",
] as const);

/** The keys that open part of Ping from anywhere, and what each opens. */
export const PING_JUMP_COMMANDS = {
  "messaging.activity": "mentions",
  "messaging.threads": "threads",
  "messaging.unreads": "unread",
} as const satisfies Partial<Record<KeybindingCommand, PingShortcut>>;

/** The keys that do something only while the `shortcuts` flag is on. */
export const PING_SHORTCUT_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  ...PING_PAGE_COMMANDS,
  ...(Object.keys(PING_JUMP_COMMANDS) as ReadonlyArray<keyof typeof PING_JUMP_COMMANDS>),
]);
