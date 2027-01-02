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
import { matchesKeybindingShortcutModifiers } from "@t3tools/shared/keybindingMatching";

import { resolveShortcutCommand } from "../../lib/keybindings.ts";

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
  /** Cite Selection forwards too while the host shows a selection it can cite. */
  citeSelection = false,
): HtmlRenderShortcuts {
  const forwards = (command: string) =>
    HTML_RENDER_SHORTCUT_COMMANDS.has(command) ||
    (citeSelection && command === "chat.citeSelection");
  const mac = isMacPlatform(platform);
  const resolve = (shortcut: KeybindingShortcut): HtmlRenderShortcut => ({
    key: shortcut.key,
    metaKey: shortcut.metaKey || (shortcut.modKey && mac),
    ctrlKey: shortcut.ctrlKey || (shortcut.modKey && !mac),
    shiftKey: shortcut.shiftKey,
    altKey: shortcut.altKey,
  });
  const blocked = [...keybindings, ...environmentKeybindings]
    .filter((binding) => !forwards(binding.command))
    .map((binding) => resolve(binding.shortcut));
  const byKey = new Map<string, HtmlRenderShortcut>();
  for (const { command, shortcut } of keybindings) {
    if (forwards(command) && (shortcut.metaKey || shortcut.ctrlKey || shortcut.modKey)) {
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

interface HtmlRenderKey {
  readonly key: string;
  readonly code: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

const pressOf = (key: HtmlRenderKey) => ({
  key: key.key,
  code: key.code,
  meta: key.metaKey,
  ctrl: key.ctrlKey,
  shift: key.shiftKey,
  alt: key.altKey,
});

/** Whether a key the page reported runs Cite Selection. */
export const isCiteShortcut = (key: HtmlRenderKey, keybindings: ResolvedKeybindingsConfig) =>
  resolveShortcutCommand(pressOf(key), { keybindings }) === "chat.citeSelection";

interface PendingCite {
  readonly chord: HtmlRenderKey;
  readonly held: KeybindingShortcut;
  readonly keybindings: ResolvedKeybindingsConfig;
}

/** Cite chords the page reported, each waiting on its selection menu for the real key's release. */
const pendingCites = new WeakMap<Element, PendingCite>();

/**
 * apps/web: a page can report any key, so a Cite chord only moves focus to the selection menu,
 * where Enter cannot press a button, and Cite waits for the chord's own trusted release there.
 */
export function awaitCiteRelease(
  menu: HTMLElement,
  chord: HtmlRenderKey,
  keybindings: ResolvedKeybindingsConfig,
) {
  pendingCites.set(menu, { chord, held: { ...chord, modKey: false }, keybindings });
  menu.focus({ preventScroll: true });
}

export const forgetCite = (menu: Element) => pendingCites.delete(menu);

const MODIFIERS: Readonly<Record<string, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">> = {
  Meta: "metaKey",
  OS: "metaKey",
  Command: "metaKey",
  Control: "ctrlKey",
  Alt: "altKey",
  Option: "altKey",
  Shift: "shiftKey",
};

/** Whether a key released on the menu completes the Cite chord it waits on. */
export function releasesCite(menu: Element, event: KeyboardEvent, platform: string): boolean {
  const pending = pendingCites.get(menu);
  if (pending === undefined || !event.isTrusted || event.target !== menu) return false;
  // Both physical keys can release the same modifier before the trigger key.
  const modifier = MODIFIERS[event.key];
  if (modifier !== undefined && pending.chord[modifier]) {
    pendingCites.set(menu, { ...pending, held: { ...pending.held, [modifier]: event[modifier] } });
    return false;
  }
  pendingCites.delete(menu);
  return (
    event.code === pending.chord.code &&
    matchesKeybindingShortcutModifiers(event, pending.held, platform) &&
    isCiteShortcut({ ...pending.chord, key: event.key }, pending.keybindings)
  );
}
