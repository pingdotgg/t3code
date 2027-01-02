import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingsConfig,
  SCRIPT_RUN_COMMAND_PATTERN,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts/keybindings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  isMacPlatform,
  matchesKeybindingShortcut,
  resolveShortcutForComposerModifier,
  US_SHIFTED_TO_UNSHIFTED_KEYS,
} from "@t3tools/shared/keybindings";
import { getKeyboardLayoutMap } from "@t3tools/shared/keyboardLayout";

import { isElectron } from "./desktop.ts";

export { DEFAULT_KEYBINDINGS, DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
export type { KeybindingCommand } from "@t3tools/contracts/keybindings";

/** The keymap a server config query holds, the user's overrides included; the defaults while it loads. */
/** The home machine, when it is not `environmentId`: whose keymap the app's shortcuts follow. */
export const awayHome = (environmentId: EnvironmentId, home: EnvironmentId | undefined) =>
  home === undefined || home === environmentId ? null : home;

/**
 * apps/web's primaryServerKeybindingsAtom: the home machine's keymap when it is away
 * (`homeConfig`), else the view's own (`config`). Script shortcuts stay the view's own.
 */
export const appKeybindingsOf = (
  environmentId: EnvironmentId,
  homeEnvironmentId: EnvironmentId | undefined,
  queries: {
    readonly config: AsyncResult.AsyncResult<
      { readonly keybindings: ResolvedKeybindingsConfig },
      unknown
    >;
    readonly homeConfig: AsyncResult.AsyncResult<
      { readonly keybindings: ResolvedKeybindingsConfig },
      unknown
    >;
  },
): ResolvedKeybindingsConfig =>
  keybindingsOf(
    awayHome(environmentId, homeEnvironmentId) === null ? queries.config : queries.homeConfig,
  );

export const keybindingsOf = (
  config: AsyncResult.AsyncResult<{ readonly keybindings: ResolvedKeybindingsConfig }, unknown>,
): ResolvedKeybindingsConfig =>
  Option.match(AsyncResult.value(config), {
    onNone: () => DEFAULT_RESOLVED_KEYBINDINGS,
    onSome: (value) => value.keybindings,
  });

/** The key fields of an Effect UI `keydown` payload. */
export interface KeyPressLike {
  readonly key: string;
  readonly code?: string | undefined;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly altGraph?: boolean;
  readonly editable?: boolean;
}

/** Identifiers a `when` clause can read; unknown names read as false. */
export interface ShortcutContext {
  readonly terminalFocus?: boolean;
  readonly terminalOpen?: boolean;
  readonly previewFocus?: boolean;
  readonly previewOpen?: boolean;
  readonly rightPanelOpen?: boolean;
  readonly composerFocus?: boolean;
  readonly modelPickerOpen?: boolean;
  readonly usagePageOpen?: boolean;
  readonly editableFocus?: boolean;
  readonly isWeb?: boolean;
  readonly isDesktop?: boolean;
  readonly isMac?: boolean;
  readonly [name: string]: boolean | undefined;
}

export interface ShortcutOptions {
  readonly platform?: string;
  readonly context?: ShortcutContext;
  readonly keybindings: ResolvedKeybindingsConfig;
}

/** apps/web's inline comment hint: the platform's own send shortcut. */
export const commentSendShortcut = (platform = currentPlatform()) =>
  `${isMacPlatform(platform) ? "⌘" : "Ctrl"} + Enter`;

/** apps/web's isCommentSubmitShortcut: only a bare Cmd/Ctrl+Enter sends a comment. */
export const isCommentSendKey = (press: {
  readonly key: string;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}) => press.key === "Enter" && (press.meta || press.ctrl) && !press.shift && !press.alt;

/** apps/web's isCommentCancelShortcut: a held or modified Escape stays in the editor. */
export const isCommentCancelKey = (press: {
  readonly key: string;
  readonly repeat: boolean;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}) =>
  press.key === "Escape" &&
  !press.repeat &&
  !press.meta &&
  !press.ctrl &&
  !press.shift &&
  !press.alt;

/**
 * A comment editor's keys, as apps/web: Cmd/Ctrl+Enter sends and a bare Escape cancels. A held
 * send or a held or modified Escape is "held": the editor claims it and does nothing.
 */
export const commentEditorKey = (press: Parameters<typeof isCommentCancelKey>[0]) =>
  isCommentSendKey(press)
    ? press.repeat
      ? "held"
      : "send"
    : press.key === "Escape"
      ? isCommentCancelKey(press)
        ? "cancel"
        : "held"
      : null;

/** apps/web's isUseSelectionForFindShortcut: macOS's Cmd+E puts the selection in Find. */
export const isUseSelectionForFindShortcut = (
  press: Pick<KeyPressLike, "key" | "meta" | "ctrl" | "alt" | "shift"> & { readonly code?: string },
  platform = currentPlatform(),
) =>
  press.meta &&
  !press.ctrl &&
  !press.alt &&
  !press.shift &&
  isMacPlatform(platform) &&
  (press.key.toLowerCase() === "e" || press.code === "KeyE");

/** apps/web's findStepFromShortcut: Mod+G steps an open find bar forward, Mod+Shift+G back. */
export const findStepFromShortcut = (
  press: {
    readonly key: string;
    readonly meta: boolean;
    readonly ctrl: boolean;
    readonly shift: boolean;
    readonly alt: boolean;
  },
  platform = currentPlatform(),
): 1 | -1 | null => {
  if (press.alt || press.key.toLowerCase() !== "g") return null;
  const mod = isMacPlatform(platform) ? press.meta && !press.ctrl : press.ctrl && !press.meta;
  return mod ? (press.shift ? -1 : 1) : null;
};

/**
 * apps/web's findBarStepFromKey for the find field: Enter steps forward, Shift+Enter back, and
 * Mod+(Shift+)G as anywhere in the bar. Enter with Alt, Ctrl or Cmd is left to other shortcuts.
 */
export const findBarStep = (
  press: Parameters<typeof findStepFromShortcut>[0],
  platform = currentPlatform(),
): 1 | -1 | null => {
  if (press.key !== "Enter") return findStepFromShortcut(press, platform);
  if (press.alt || press.ctrl || press.meta) return null;
  return press.shift ? -1 : 1;
};

export function currentPlatform(): string {
  return typeof navigator === "undefined" ? "" : navigator.platform;
}

/** apps/web's readFocusContext: where focus sits decides the terminal and preview bindings. */
function focusContext(): Pick<ShortcutContext, "terminalFocus" | "previewFocus"> {
  const active = typeof document === "undefined" ? null : document.activeElement;
  if (typeof Element === "undefined" || !(active instanceof Element)) return {};
  return {
    terminalFocus: active.closest("[data-terminal-owner]") !== null,
    previewFocus: active.closest("[data-preview-tab]") !== null,
  };
}

function resolveContext(options: ShortcutOptions): ShortcutContext {
  const platform = options.platform ?? currentPlatform();
  return {
    isWeb: !isElectron,
    isDesktop: isElectron,
    isMac: isMacPlatform(platform),
    ...focusContext(),
    ...options.context,
  };
}

export function evaluateWhen(node: KeybindingWhenNode | undefined, context: ShortcutContext) {
  if (!node) return true;
  const evaluate = (current: KeybindingWhenNode): boolean => {
    switch (current.type) {
      case "identifier":
        if (current.name === "true") return true;
        if (current.name === "false") return false;
        return context[current.name] === true;
      case "not":
        return !evaluate(current.node);
      case "and":
        return evaluate(current.left) && evaluate(current.right);
      case "or":
        return evaluate(current.left) || evaluate(current.right);
    }
  };
  return evaluate(node);
}

function toShortcutEvent(press: KeyPressLike, key: string) {
  return {
    key,
    ...(press.code ? { code: press.code } : {}),
    metaKey: press.meta,
    ctrlKey: press.ctrl,
    shiftKey: press.shift,
    altKey: press.alt,
    getModifierState: (modifier: "AltGraph") => modifier === "AltGraph" && press.altGraph === true,
  };
}

function matchesPress(
  press: KeyPressLike,
  shortcut: KeybindingShortcut,
  platform: string,
  allowDottedIFallback: boolean,
) {
  const matches = (key: string) =>
    matchesKeybindingShortcut(
      toShortcutEvent(press, key),
      shortcut,
      platform,
      getKeyboardLayoutMap(),
      allowDottedIFallback,
    );
  if (matches(press.key)) return true;
  // A press built without `code` gets Shift+[ as "{": retry with the US base key.
  const unshifted = press.shift ? US_SHIFTED_TO_UNSHIFTED_KEYS.get(press.key) : undefined;
  return unshifted !== undefined && matches(unshifted);
}

/** apps/web's COPY_SHORTCUT: the system copy chord, which is not a configurable command. */
export const COPY_SHORTCUT: KeybindingShortcut = {
  key: "c",
  modKey: true,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
};

/** Whether `press` is the system copy chord, Mod+C. */
export const isCopyPress = (press: KeyPressLike, platform = currentPlatform()) =>
  matchesPress(press, COPY_SHORTCUT, platform, false);

/**
 * The rich-text composer's mark chords: Mod+B, Mod+I, Mod+E and Mod+Shift+S, plus Mod+Shift+B and
 * Mod+Shift+I, which Tiptap's uppercase Mod-B and Mod-I bindings also claim (apps/web's
 * isRichTextFormattingShortcut). Named as "b" or "shift+s"; null for any other key.
 */
export function richTextFormattingChord(
  press: Pick<KeyPressLike, "key" | "code" | "meta" | "ctrl" | "alt" | "shift">,
): RichTextFormattingChord | null {
  if (!(press.meta || press.ctrl) || press.alt) return null;
  const codeKey = /^Key([A-Z])$/.exec(press.code ?? "")?.[1]?.toLowerCase();
  const has = (key: string) => press.key.toLowerCase() === key || codeKey === key;
  if (press.shift) {
    return has("s") ? "shift+s" : has("b") ? "shift+b" : has("i") ? "shift+i" : null;
  }
  return has("b") ? "b" : has("i") ? "i" : has("e") ? "e" : null;
}

export const RICH_TEXT_FORMATTING_CHORDS = [
  "b",
  "i",
  "e",
  "shift+s",
  "shift+b",
  "shift+i",
] as const;
export type RichTextFormattingChord = (typeof RICH_TEXT_FORMATTING_CHORDS)[number];

/** The command a key press runs: the last matching rule wins, as on the server. */
export function resolveShortcutCommand(
  press: KeyPressLike,
  options: ShortcutOptions,
): KeybindingCommand | null {
  const keybindings = options.keybindings;
  const platform = options.platform ?? currentPlatform();
  const base = resolveContext(options);
  const context: ShortcutContext =
    base.editableFocus === undefined ? { ...base, editableFocus: press.editable === true } : base;
  const match = (allowDottedIFallback: boolean) => {
    for (let index = keybindings.length - 1; index >= 0; index -= 1) {
      const binding = keybindings[index];
      if (!binding) continue;
      if (!evaluateWhen(binding.whenAst, context)) continue;
      const shortcut = resolveShortcutForComposerModifier(
        binding,
        context.composerRequiresModifier === true,
      );
      if (!matchesPress(press, shortcut, platform, allowDottedIFallback)) continue;
      return binding.command;
    }
    return null;
  };
  // A Turkish layout's Shift+i types "İ": a binding for that key wins over one for Shift+i.
  return match(false) ?? (press.key.toLowerCase() === "i̇" ? match(true) : null);
}

/** Like `resolveShortcutCommand`, but only for commands the caller handles. */
export function resolveHandledCommand(
  press: KeyPressLike,
  handled: ReadonlySet<string>,
  options: ShortcutOptions,
): KeybindingCommand | null {
  const command = resolveShortcutCommand(press, options);
  return command !== null && handled.has(command) ? command : null;
}

function conflictKey(shortcut: KeybindingShortcut, platform: string): string {
  const mac = isMacPlatform(platform);
  return [
    shortcut.key,
    shortcut.metaKey || (shortcut.modKey && mac) ? "meta" : "",
    shortcut.ctrlKey || (shortcut.modKey && !mac) ? "ctrl" : "",
    shortcut.shiftKey ? "shift" : "",
    shortcut.altKey ? "alt" : "",
  ].join("|");
}

// Views ask for many commands' shortcuts on every render; each keymap and context resolves once.
const effectiveByKeymap = new WeakMap<
  ResolvedKeybindingsConfig,
  Map<string, ReadonlyMap<KeybindingCommand, ReadonlyArray<KeybindingShortcut>>>
>();

function effectiveShortcuts(
  options: ShortcutOptions,
): ReadonlyMap<KeybindingCommand, ReadonlyArray<KeybindingShortcut>> {
  const keybindings = options.keybindings;
  const platform = options.platform ?? currentPlatform();
  const context = resolveContext(options);
  const contextKey = `${platform}\n${Object.keys(context)
    .sort()
    .map((name) => `${name}=${context[name]}`)
    .join(",")}`;
  let byContext = effectiveByKeymap.get(keybindings);
  if (byContext === undefined) {
    byContext = new Map();
    effectiveByKeymap.set(keybindings, byContext);
  }
  const cached = byContext.get(contextKey);
  if (cached !== undefined) return cached;
  const claimed = new Set<string>();
  const effective = new Map<KeybindingCommand, Array<KeybindingShortcut>>();
  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const binding = keybindings[index];
    if (!binding || !evaluateWhen(binding.whenAst, context)) continue;
    const shortcut = resolveShortcutForComposerModifier(
      binding,
      context.composerRequiresModifier === true,
    );
    const key = conflictKey(shortcut, platform);
    if (claimed.has(key)) continue;
    claimed.add(key);
    const shortcuts = effective.get(binding.command);
    if (shortcuts === undefined) effective.set(binding.command, [shortcut]);
    else shortcuts.push(shortcut);
  }
  byContext.set(contextKey, effective);
  return effective;
}

/** apps/web's effectiveShortcutsForCommand: every shortcut that runs `command` now. */
export function shortcutsForCommand(
  command: KeybindingCommand,
  options: ShortcutOptions,
): Array<KeybindingShortcut> {
  return [...(effectiveShortcuts(options).get(command) ?? [])];
}

/** The shortcut that runs `command` now, skipping ones a later rule took over. */
export const shortcutForCommand = (
  command: KeybindingCommand,
  options: ShortcutOptions,
): KeybindingShortcut | null => shortcutsForCommand(command, options)[0] ?? null;

export function formatShortcutKeyLabel(key: string): string {
  if (key === " ") return "Space";
  if (key === "escape") return "Esc";
  if (key === "arrowup") return "↑";
  if (key === "arrowdown") return "↓";
  if (key === "arrowleft") return "←";
  if (key === "arrowright") return "→";
  if (key === "enter") return "↵";
  if (key === "backspace") return "⌫";
  if (key === "tab") return "Tab";
  return key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1);
}

/** apps/web's formatShortcutKeyParts: one key cap per modifier, then the key. */
export function formatShortcutKeyParts(
  shortcut: KeybindingShortcut,
  platform = currentPlatform(),
): ReadonlyArray<string> {
  const mac = isMacPlatform(platform);
  const meta = shortcut.metaKey || (shortcut.modKey && mac);
  const ctrl = shortcut.ctrlKey || (shortcut.modKey && !mac);
  const key = formatShortcutKeyLabel(shortcut.key);
  if (mac) {
    return [
      ...(ctrl ? ["⌃"] : []),
      ...(shortcut.altKey ? ["⌥"] : []),
      ...(shortcut.shiftKey ? ["⇧"] : []),
      ...(meta ? ["⌘"] : []),
      key,
    ];
  }
  return [
    ...(ctrl ? ["Ctrl"] : []),
    ...(meta ? ["Meta"] : []),
    ...(shortcut.altKey ? ["Alt"] : []),
    ...(shortcut.shiftKey ? ["Shift"] : []),
    key,
  ];
}

export function formatShortcutLabel(shortcut: KeybindingShortcut, platform = currentPlatform()) {
  const parts = formatShortcutKeyParts(shortcut, platform);
  return isMacPlatform(platform) ? parts.join("") : parts.join("+");
}

export function shortcutLabelForCommand(
  command: KeybindingCommand,
  options: ShortcutOptions,
): string | null {
  const shortcut = shortcutForCommand(command, options);
  return shortcut ? formatShortcutLabel(shortcut, options.platform) : null;
}

const PLATFORM_WHEN_IDENTIFIERS = new Set(["isMac", "isDesktop", "isWeb"]);

/**
 * apps/web's shortcutContextForCommand: the focus or panel state the latest rule for `command`
 * that can apply here requires, so a label can name a binding that only applies there.
 * Platform identifiers keep their real values.
 */
export function shortcutContextForCommand(
  command: KeybindingCommand,
  options: ShortcutOptions,
): ShortcutContext {
  const { keybindings } = options;
  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const rule = keybindings[index];
    if (rule?.command !== command) continue;
    const context: Record<string, boolean | undefined> = { ...options.context };
    const collect = (node: KeybindingWhenNode | undefined): void => {
      if (node?.type === "and") {
        collect(node.left);
        collect(node.right);
      } else if (node?.type === "or") {
        collect(node.left);
      } else if (node?.type === "identifier" && !PLATFORM_WHEN_IDENTIFIERS.has(node.name)) {
        context[node.name] ??= true;
      }
    };
    collect(rule.whenAst);
    // Skips rules disabled with `false`, written for another platform, or shadowed there.
    if (shortcutsForCommand(command, { ...options, context }).length > 0) return context;
  }
  return options.context ?? {};
}

export function threadJumpIndexFromCommand(command: string): number | null {
  const index = (THREAD_JUMP_KEYBINDING_COMMANDS as ReadonlyArray<string>).indexOf(command);
  return index === -1 ? null : index;
}

export function threadJumpCommandForIndex(index: number): KeybindingCommand | null {
  return THREAD_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

/** Whether holding these modifiers alone should reveal the thread jump hints. */
export function isThreadJumpModifierHeld(
  press: Pick<KeyPressLike, "meta" | "ctrl" | "shift" | "alt">,
  options: ShortcutOptions,
): boolean {
  const shortcut = shortcutForCommand("thread.jump.1" as KeybindingCommand, options);
  if (!shortcut) return false;
  const mac = isMacPlatform(options.platform ?? currentPlatform());
  return (
    press.meta === (shortcut.metaKey || (shortcut.modKey && mac)) &&
    press.ctrl === (shortcut.ctrlKey || (shortcut.modKey && !mac)) &&
    press.shift === shortcut.shiftKey &&
    press.alt === shortcut.altKey
  );
}

/** Commands the global listener reports; the sidebar handles the thread ones itself. */
export const APP_SHORTCUT_COMMANDS: ReadonlySet<string> = new Set<string>([
  "sidebar.toggle",
  "commandPalette.toggle",
  "terminal.toggle",
  "diff.toggle",
  "chat.new",
  "chat.newLocal",
  "usage.open",
  "navigation.back",
  "navigation.forward",
  "theme.select",
  "chat.find",
  "filePicker.toggle",
  "projectSearch.toggle",
  "rightPanel.toggle",
  "view.reopenClosed",
  "themeEditor.toggle",
  "preview.toggle",
  "preview.find",
]);

export const SIDEBAR_SHORTCUT_COMMANDS: ReadonlySet<string> = new Set<string>([
  "chat.newWithoutProject",
  "thread.previous",
  "thread.next",
  "thread.settle",
  "thread.pin",
  "thread.toggleRead",
  "thread.undo",
  "thread.copyReference",
  ...THREAD_JUMP_KEYBINDING_COMMANDS,
]);

/**
 * apps/web's hasCommandForKeyDown, for a focused terminal: the commands the page's own listeners
 * run there, whose keys the terminal hands back instead of sending to the shell. A key nothing
 * would run stays with the shell.
 */
const TERMINAL_YIELDED_COMMANDS: ReadonlySet<string> = new Set<string>([
  ...APP_SHORTCUT_COMMANDS,
  ...SIDEBAR_SHORTCUT_COMMANDS,
  "workspace.focusNext",
  "workspace.focusPrevious",
  "threadPanel.toggle",
  "thread.regenerateTitle",
  "terminal.close",
  "terminal.new",
  "terminal.split",
  "terminal.splitVertical",
  "terminal.previous",
  "terminal.next",
]);

const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

/** Whether a focused terminal hands `press` to the app: a command it runs there is bound to it. */
export function terminalYieldsKey(press: KeyPressLike, options: ShortcutOptions): boolean {
  const command = resolveShortcutCommand({ ...press, editable: true }, options);
  return (
    command !== null && (TERMINAL_YIELDED_COMMANDS.has(command) || isScriptRunCommand(command))
  );
}

/** Whether focus is in a field recording a keybinding, which a capture listener must leave alone. */
export const isKeybindingCaptureFocused = () =>
  typeof document !== "undefined" &&
  document.activeElement?.closest("[data-keybinding-capture]") != null;
