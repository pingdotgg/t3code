import {
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  STATIC_KEYBINDING_COMMANDS,
  THREAD_JUMP_KEYBINDING_COMMANDS,
  type KeybindingCommand,
  type KeybindingShortcut,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";

import { isMacPlatform } from "@t3tools/shared/keybindings";

import {
  effectiveShortcutsForCommand,
  shortcutContextForCommand,
  type ShortcutMatchContext,
} from "../../keybindings";

/** Where a shortcut that does nothing right now would work. In display order. */
const SHORTCUT_PLACES = [
  "thread",
  "terminal",
  "preview",
  "rightPanel",
  "pullRequest",
  "modelPicker",
  "draft",
  "turnRunning",
  "composer",
  "composerText",
  "composerEmpty",
  "usage",
  "outsideTerminal",
  "outsidePreview",
  "outsideText",
  "other",
] as const;
export type ShortcutPlace = (typeof SHORTCUT_PLACES)[number];

export interface ShortcutSheetRow {
  readonly command: KeybindingCommand;
  /** Every key that runs it from there, such as F6 and Ctrl+F6. */
  readonly shortcuts: ReadonlyArray<KeybindingShortcut>;
  /** One row for nine numbered commands that share their modifiers. */
  readonly jumpRange?: "thread" | "model";
}

/** What has focus: a chat, its side chat, another page, or Settings or Usage over everything. */
export type ShortcutSheetPage = "chat" | "sideChat" | "app" | "modal";

export interface ShortcutSheetInput {
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly context: Partial<ShortcutMatchContext>;
  readonly page: ShortcutSheetPage;
  /** The commands the chat or page runs itself. App-wide commands may be missing. */
  readonly handled: ReadonlySet<KeybindingCommand>;
}

const PLACE_BY_CONDITION: ReadonlyArray<readonly [condition: string, place: ShortcutPlace]> = [
  ["terminalFocus", "terminal"],
  ["terminalOpen", "terminal"],
  ["modelPickerOpen", "modelPicker"],
  ["previewFocus", "preview"],
  ["previewOpen", "preview"],
  ["usagePageOpen", "usage"],
  ["rightPanelOpen", "rightPanel"],
  ["draftThreadRoute", "draft"],
  ["turnRunning", "turnRunning"],
  ["composerFocus", "composer"],
];

const APP_WIDE_THREAD_COMMANDS: ReadonlySet<string> = new Set([
  "thread.previous",
  "thread.next",
  "thread.recent.next",
  "thread.recent.previous",
  ...THREAD_JUMP_KEYBINDING_COMMANDS,
]);
/** Settings and Usage turn these off while they are open. */
const OFF_UNDER_MODAL_COMMANDS: ReadonlySet<string> = new Set([
  "chat.new",
  "chat.newLocal",
  "chat.newWithoutProject",
  "thread.undo",
]);
/** The rest of a side chat's commands belong to its composer or to the app. */
const SIDE_CHAT_CHECKED_PREFIXES: ReadonlySet<string> = new Set([
  "chat",
  "diff",
  "pullRequest",
  "terminal",
  "thread",
  "threadPanel",
]);
const CHAT_PREFIXES: ReadonlySet<string> = new Set([
  "chat",
  "composer",
  "diff",
  "editor",
  "modelPicker",
  "preview",
  "pullRequest",
  "rightPanel",
  "script",
  "terminal",
  "thread",
  "threadPanel",
]);

/** Conditions name focus and panels, not that a chat is on screen, so these are known here. */
function needsChat(
  command: KeybindingCommand,
  { page, handled }: Pick<ShortcutSheetInput, "page" | "handled">,
): boolean {
  if (page === "chat" || APP_WIDE_THREAD_COMMANDS.has(command)) return false;
  if (OFF_UNDER_MODAL_COMMANDS.has(command)) return page === "modal";
  const prefixes = page === "sideChat" ? SIDE_CHAT_CHECKED_PREFIXES : CHAT_PREFIXES;
  return prefixes.has(command.split(".")[0]!) && !handled.has(command);
}

function unmetPlace(
  required: Partial<ShortcutMatchContext>,
  current: Partial<ShortcutMatchContext>,
): ShortcutPlace | undefined {
  return PLACE_BY_CONDITION.find(([name]) => required[name] && !current[name])?.[1];
}

/** For a shortcut the current place blocks: each change that could free it, tried in order. */
const PLACE_BY_CHANGE: ReadonlyArray<
  readonly [condition: string, change: Partial<ShortcutMatchContext>, place: ShortcutPlace]
> = [
  // A terminal and a page's fields take text too, so leaving them leaves a text field.
  ["terminalFocus", { terminalFocus: false, editableFocus: false }, "outsideTerminal"],
  ["previewFocus", { previewFocus: false, editableFocus: false }, "outsidePreview"],
  ["draftThreadRoute", { draftThreadRoute: false }, "thread"],
  ["composerEmpty", { composerEmpty: false }, "composerText"],
  ["composerEmpty", { composerEmpty: true }, "composerEmpty"],
  ["editableFocus", { editableFocus: false, composerFocus: false }, "outsideText"],
];

const JUMP_RANGES = [
  { commands: THREAD_JUMP_KEYBINDING_COMMANDS, jumpRange: "thread" },
  { commands: MODEL_PICKER_JUMP_KEYBINDING_COMMANDS, jumpRange: "model" },
] as const;

function collapseJumpRows(rows: ReadonlyArray<ShortcutSheetRow>): ReadonlyArray<ShortcutSheetRow> {
  return JUMP_RANGES.reduce<ReadonlyArray<ShortcutSheetRow>>((current, { commands, jumpRange }) => {
    const jumps = commands.map((command) => current.find((row) => row.command === command));
    const first = jumps[0];
    if (!first) return current;
    const modifiers = ({ key: _, ...rest }: KeybindingShortcut) => JSON.stringify(rest);
    const uniform = jumps.every(
      (row, index) =>
        row?.shortcuts.length === first.shortcuts.length &&
        row.shortcuts.every(
          (shortcut, position) =>
            shortcut.key === String(index + 1) &&
            modifiers(shortcut) === modifiers(first.shortcuts[position]!),
        ),
    );
    if (!uniform) return current;
    return current.flatMap((row) =>
      row === first ? [{ ...row, jumpRange }] : jumps.includes(row) ? [] : [row],
    );
  }, rows);
}

/** Every bound command once: under `here` if its key works now, else under where it would. */
export function buildShortcutSheet(input: ShortcutSheetInput, platform = navigator.platform) {
  const { keybindings, context } = input;
  const bound = new Set(keybindings.map((binding) => binding.command));
  const ordered = [
    ...STATIC_KEYBINDING_COMMANDS.filter((command) => bound.has(command)),
    // A script of another project does nothing in this chat, and has no place to point to.
    ...[...bound].filter(
      (command) =>
        command.startsWith("script.") &&
        (input.page === "app" || input.page === "modal" || input.handled.has(command)),
    ),
  ];
  // In the order they are configured; the resolver lists the latest first.
  const shortcutsIn = (command: KeybindingCommand, where: Partial<ShortcutMatchContext>) =>
    effectiveShortcutsForCommand(keybindings, command, { platform, context: where }).toReversed();
  const here: ShortcutSheetRow[] = [];
  const elsewhere = new Map<ShortcutPlace, ShortcutSheetRow[]>();
  const addElsewhere = (place: ShortcutPlace, row: ShortcutSheetRow) => {
    const rows = elsewhere.get(place);
    if (rows) rows.push(row);
    else elsewhere.set(place, [row]);
  };
  for (const command of ordered) {
    const blockedByPage = needsChat(command, input);
    const active = shortcutsIn(command, context);
    // The terminal keeps Ctrl+B for tmux whatever the rule says: see isSidebarToggleShortcut.
    const usable =
      command === "sidebar.toggle" && context.terminalFocus
        ? active.filter(({ ctrlKey, modKey }) => !ctrlKey && !(modKey && !isMacPlatform(platform)))
        : active;
    // Its rule only rules out the terminal, but there is nothing to close without a panel.
    if (
      command === "rightPanel.close" &&
      active.length > 0 &&
      !blockedByPage &&
      !context.rightPanelOpen
    ) {
      addElsewhere("rightPanel", { command, shortcuts: active });
      continue;
    }
    // Likewise: only an open pull request has a number to copy.
    if (command === "pullRequest.copyNumber" && active.length > 0 && !input.handled.has(command)) {
      addElsewhere("pullRequest", { command, shortcuts: active });
      continue;
    }
    if (usable.length > 0 && !blockedByPage) {
      here.push({ command, shortcuts: usable });
      continue;
    }
    if (active.length > usable.length) {
      addElsewhere("outsideTerminal", { command, shortcuts: active });
      continue;
    }
    // Without today's focus, so the result is what the rule itself asks for.
    const options = {
      platform,
      context: { composerRequiresModifier: context.composerRequiresModifier ?? false },
    };
    const required = shortcutContextForCommand(keybindings, command, options);
    const shortcuts = shortcutsIn(command, required);
    // Unassigned, or written for another platform.
    if (shortcuts.length === 0) continue;
    const place = blockedByPage
      ? (unmetPlace(required, {}) ?? "thread")
      : (unmetPlace(required, context) ??
        PLACE_BY_CHANGE.find(
          ([name, change]) =>
            change[name] !== (context[name] ?? false) &&
            shortcutsIn(command, { ...context, ...change }).length > 0,
        )?.[2] ??
        "other");
    addElsewhere(place, { command, shortcuts });
  }
  return {
    here: collapseJumpRows(here),
    elsewhere: SHORTCUT_PLACES.flatMap((place) => {
      const rows = elsewhere.get(place);
      return rows ? [{ place, rows: collapseJumpRows(rows) }] : [];
    }),
  };
}
