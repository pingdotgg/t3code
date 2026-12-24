import {
  type KeybindingShortcut,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingsConfig,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts/keybindings";
import type { HtmlRenderShortcut } from "@t3tools/shared/htmlRender";
import {
  isMacPlatform,
  matchesKeybindingShortcut,
  normalizeEventKey,
} from "@t3tools/shared/keybindings";

/**
 * apps/web's HTML_RENDER_SHORTCUT_COMMANDS. The page reports the keys, and a page script can report
 * any key it likes, so only commands that change what the reader sees are here, never one that
 * changes a thread.
 */
const HTML_RENDER_SHORTCUT_COMMANDS: ReadonlySet<string> = new Set([
  "commandPalette.toggle",
  "filePicker.toggle",
  "projectSearch.toggle",
  "chat.find",
  "preview.find",
  "sidebar.toggle",
  "rightPanel.toggle",
  "rightPanel.toggleMaximized",
  "threadPanel.toggle",
  "terminal.toggle",
  "preview.toggle",
  "navigation.back",
  "navigation.forward",
  "thread.previous",
  "thread.next",
  ...THREAD_JUMP_KEYBINDING_COMMANDS,
  ...MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
]);

export interface HtmlRenderShortcuts {
  readonly shortcuts: ReadonlyArray<HtmlRenderShortcut>;
  readonly blocked: ReadonlyArray<HtmlRenderShortcut>;
}

/**
 * apps/web's BrowserDocumentFrame shortcuts: only Cmd/Ctrl chords exclusive to allowed commands
 * replay, regardless of `when`, since live resolution could otherwise type in the composer.
 */
export function htmlRenderShortcuts(
  keybindings: ResolvedKeybindingsConfig,
  platform: string,
  /** The thread's own environment's, whose chords stay the page's too (apps/web blocks both). */
  environmentKeybindings: ResolvedKeybindingsConfig = [],
): HtmlRenderShortcuts {
  const mac = isMacPlatform(platform);
  const resolve = (shortcut: KeybindingShortcut): HtmlRenderShortcut => ({
    key: shortcut.key,
    metaKey: shortcut.metaKey || (shortcut.modKey && mac),
    ctrlKey: shortcut.ctrlKey || (shortcut.modKey && !mac),
    shiftKey: shortcut.shiftKey,
    altKey: shortcut.altKey,
  });
  const blocked = [...keybindings, ...environmentKeybindings]
    .filter((binding) => !HTML_RENDER_SHORTCUT_COMMANDS.has(binding.command))
    .map((binding) => resolve(binding.shortcut));
  const byKey = new Map<string, HtmlRenderShortcut>();
  for (const { command, shortcut } of keybindings) {
    if (
      HTML_RENDER_SHORTCUT_COMMANDS.has(command) &&
      (shortcut.metaKey || shortcut.ctrlKey || shortcut.modKey)
    ) {
      const resolved = resolve(shortcut);
      byKey.set(
        [
          resolved.key,
          resolved.metaKey,
          resolved.ctrlKey,
          resolved.shiftKey,
          resolved.altKey,
        ].join(),
        resolved,
      );
    }
  }
  return { shortcuts: [...byKey.values()], blocked };
}

/**
 * Pages can forge key/code pairs: a pair matching another binding is refused, and a named key must
 * be the shortcut's own.
 */
export function isHtmlRenderShortcut(
  key: {
    readonly key: string;
    readonly code: string;
    readonly metaKey: boolean;
    readonly ctrlKey: boolean;
    readonly shiftKey: boolean;
    readonly altKey: boolean;
  },
  { shortcuts, blocked }: HtmlRenderShortcuts,
  platform: string,
): boolean {
  const matches = (shortcut: HtmlRenderShortcut) =>
    matchesKeybindingShortcut(key, { ...shortcut, modKey: false }, platform);
  const allowed = shortcuts.filter(matches);
  return (
    allowed.length > 0 &&
    !blocked.some(matches) &&
    (key.key.length === 1 ||
      key.key === "Dead" ||
      allowed.some((shortcut) => shortcut.key === normalizeEventKey(key.key)))
  );
}
