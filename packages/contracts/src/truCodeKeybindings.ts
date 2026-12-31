/**
 * The Hub's own keybinding commands, kept apart from upstream's list to keep the daily sync
 * clean. Defaults live with the rest in `@t3tools/shared/keybindings`.
 */
export const TRUCODE_KEYBINDING_COMMANDS = [
  "code.open",
  "bots.open",
  "bots.new",
  "messaging.switcher",
  "messaging.search",
  "messaging.previous",
  "messaging.next",
  "messaging.previousUnread",
  "messaging.nextUnread",
  "messaging.markAllRead",
  "messaging.activity",
  "messaging.threads",
  "messaging.unreads",
  "sidebar.search",
  "split.openPicker",
  "split.focusLeft",
  "split.focusRight",
  "split.focusUp",
  "split.focusDown",
  "split.moveLeft",
  "split.moveRight",
  "split.toggleMaximize",
  "split.closePane",
  "split.balance",
  "studio.open",
] as const;
export type TruCodeKeybindingCommand = (typeof TRUCODE_KEYBINDING_COMMANDS)[number];
