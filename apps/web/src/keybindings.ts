import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingRule,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingsConfig,
  THREAD_JUMP_KEYBINDING_COMMANDS,
  type ModelPickerJumpKeybindingCommand,
  type ThreadJumpKeybindingCommand,
} from "@t3tools/contracts";
import {
  duplicateSymbolLetterKey,
  isMacPlatform,
  matchesKeybindingShortcut,
  matchesKeybindingShortcutModifiers,
  normalizeEventKey,
  resolveEventKeys,
  resolveShortcutForComposerModifier,
  type ShortcutEventLike as SharedShortcutEventLike,
  type ShortcutModifierStateLike,
  type ShortcutKeyboardLayoutMap,
  shortcutKeyFromEvent as sharedShortcutKeyFromEvent,
} from "@t3tools/shared/keybindings";
import { isElectron } from "./env";
import { isEditableFocused } from "./lib/editableFocus";
import { projectScriptIdFromCommand } from "./projectScripts";
import { getKeyboardLayoutMap } from "./keyboardLayout";

export type { ShortcutModifierStateLike } from "@t3tools/shared/keybindings";
export function shortcutKeyFromEvent(
  event: Pick<ShortcutEventLike, "key" | "code" | "shiftKey" | "altKey">,
  platform: string,
) {
  const keyboardLayoutMap = getKeyboardLayoutMap();
  return (
    duplicateSymbolLetterKey(event, keyboardLayoutMap) ??
    sharedShortcutKeyFromEvent(
      event,
      isMacPlatform(platform) && event.altKey ? keyboardLayoutMap : undefined,
    )
  );
}

export interface ShortcutEventLike extends SharedShortcutEventLike {
  target?: EventTarget | null;
}

export interface ShortcutMatchContext {
  terminalFocus: boolean;
  terminalOpen: boolean;
  previewFocus: boolean;
  previewOpen: boolean;
  isWeb: boolean;
  isDesktop: boolean;
  editableFocus?: boolean;
  [key: string]: boolean;
}

export type ShortcutMatchContextInput =
  | Partial<ShortcutMatchContext>
  | (() => Partial<ShortcutMatchContext>);

interface ShortcutMatchOptions {
  platform?: string;
  keyboardLayoutMap?: ShortcutKeyboardLayoutMap;
  context?: ShortcutMatchContextInput;
  /** Skip context evaluation when no key/modifier-matching candidate can satisfy this filter. */
  matchCommand?: (command: KeybindingCommand) => boolean;
}

interface ResolvedShortcutLabelOptions extends ShortcutMatchOptions {
  platform?: string;
}

const TERMINAL_WORD_BACKWARD = "\u001bb";
const TERMINAL_WORD_FORWARD = "\u001bf";
const TERMINAL_LINE_START = "\u0001";
const TERMINAL_LINE_END = "\u0005";
const TERMINAL_DELETE_TO_LINE_START = "\u0015";
function resolvePlatform(options: ShortcutMatchOptions | undefined): string {
  return options?.platform ?? navigator.platform;
}

function readOptionsContext(
  options: ShortcutMatchOptions | undefined,
): Partial<ShortcutMatchContext> | undefined {
  const context = options?.context;
  return typeof context === "function" ? context() : context;
}

function resolveContextWith(
  rawContext: Partial<ShortcutMatchContext> | undefined,
  platform: string,
): ShortcutMatchContext {
  return {
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
    editableFocus: false,
    isMac: isMacPlatform(platform),
    ...rawContext,
  };
}

function resolveContext(options: ShortcutMatchOptions | undefined): ShortcutMatchContext {
  return resolveContextWith(readOptionsContext(options), resolvePlatform(options));
}

interface IndexedKeybindingRule {
  readonly index: number;
  readonly binding: ResolvedKeybindingRule;
  readonly composerModifierSensitive: boolean;
}

type KeybindingModifierBuckets = ReadonlyArray<
  ReadonlyMap<string, ReadonlyArray<IndexedKeybindingRule>> | undefined
>;

const keybindingIndexCache = new WeakMap<
  ResolvedKeybindingsConfig,
  { mac?: KeybindingModifierBuckets; nonMac?: KeybindingModifierBuckets }
>();

function modifierBits(meta: boolean, ctrl: boolean, alt: boolean, shift: boolean): number {
  return (meta ? 8 : 0) | (ctrl ? 4 : 0) | (alt ? 2 : 0) | (shift ? 1 : 0);
}

function modifierBitsForShortcut(shortcut: KeybindingShortcut, useMetaForMod: boolean): number {
  return modifierBits(
    shortcut.metaKey || (shortcut.modKey && useMetaForMod),
    shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod),
    shortcut.altKey,
    shortcut.shiftKey,
  );
}

function buildKeybindingModifierIndex(
  keybindings: ResolvedKeybindingsConfig,
  useMetaForMod: boolean,
): KeybindingModifierBuckets {
  const buckets: Array<Map<string, IndexedKeybindingRule[]> | undefined> = new Array(16);
  const add = (bits: number, key: string, entry: IndexedKeybindingRule) => {
    const byKey = (buckets[bits] ??= new Map());
    const list = byKey.get(key);
    if (list) list.push(entry);
    else byKey.set(key, [entry]);
  };
  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const binding = keybindings[index];
    if (!binding) continue;
    const baseShortcut = resolveShortcutForComposerModifier(binding, false);
    const shiftedShortcut = resolveShortcutForComposerModifier(binding, true);
    const baseBits = modifierBitsForShortcut(baseShortcut, useMetaForMod);
    const shiftedBits =
      shiftedShortcut === baseShortcut
        ? baseBits
        : modifierBitsForShortcut(shiftedShortcut, useMetaForMod);
    const composerModifierSensitive =
      shiftedBits !== baseBits || shiftedShortcut.key !== baseShortcut.key;
    const entry: IndexedKeybindingRule = { index, binding, composerModifierSensitive };
    add(baseBits, baseShortcut.key, entry);
    if (composerModifierSensitive) add(shiftedBits, shiftedShortcut.key, entry);
  }
  return buckets;
}

function getKeybindingModifierIndex(
  keybindings: ResolvedKeybindingsConfig,
  useMetaForMod: boolean,
): KeybindingModifierBuckets {
  let cached = keybindingIndexCache.get(keybindings);
  if (!cached) {
    cached = {};
    keybindingIndexCache.set(keybindings, cached);
  }
  return useMetaForMod
    ? (cached.mac ??= buildKeybindingModifierIndex(keybindings, true))
    : (cached.nonMac ??= buildKeybindingModifierIndex(keybindings, false));
}

function evaluateWhenNode(node: KeybindingWhenNode, context: ShortcutMatchContext): boolean {
  switch (node.type) {
    case "identifier":
      if (node.name === "true") return true;
      if (node.name === "false") return false;
      return Object.hasOwn(context, node.name) && Boolean(context[node.name]);
    case "not":
      return !evaluateWhenNode(node.node, context);
    case "and":
      return evaluateWhenNode(node.left, context) && evaluateWhenNode(node.right, context);
    case "or":
      return evaluateWhenNode(node.left, context) || evaluateWhenNode(node.right, context);
  }
}

function matchesWhenClause(
  whenAst: KeybindingWhenNode | undefined,
  context: ShortcutMatchContext,
): boolean {
  if (!whenAst) return true;
  return evaluateWhenNode(whenAst, context);
}

export function shortcutConflictKey(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): string {
  const useMetaForMod = isMacPlatform(platform);
  const metaKey = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const ctrlKey = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  return [
    shortcut.key,
    metaKey ? "meta" : "",
    ctrlKey ? "ctrl" : "",
    shortcut.shiftKey ? "shift" : "",
    shortcut.altKey ? "alt" : "",
  ].join("|");
}

export function shortcutForContext(
  binding: ResolvedKeybindingRule,
  context: Partial<ShortcutMatchContext>,
) {
  return resolveShortcutForComposerModifier(binding, Boolean(context.composerRequiresModifier));
}

export function effectiveShortcutsForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): KeybindingShortcut[] {
  // Only bindings for the same key at or after the command's first rule can claim or shadow it.
  let singleKey: string | null = null;
  let boundKeys: Set<string> | null = null;
  let firstCommandIndex = -1;
  for (let index = 0; index < keybindings.length; index += 1) {
    const binding = keybindings[index];
    if (!binding || binding.command !== command) continue;
    if (firstCommandIndex === -1) firstCommandIndex = index;
    const key = binding.shortcut.key;
    if (singleKey === null) {
      singleKey = key;
    } else if (singleKey !== key) {
      boundKeys ??= new Set([singleKey]);
      boundKeys.add(key);
    }
  }
  if (singleKey === null) return [];

  const platform = resolvePlatform(options);
  const context = resolveContext(options);
  const claimedShortcuts = new Set<string>();
  const effective: KeybindingShortcut[] = [];

  for (let index = keybindings.length - 1; index >= firstCommandIndex; index -= 1) {
    const binding = keybindings[index];
    if (!binding) continue;
    const key = binding.shortcut.key;
    if (boundKeys === null ? key !== singleKey : !boundKeys.has(key)) continue;
    if (!matchesWhenClause(binding.whenAst, context)) continue;

    const shortcut = shortcutForContext(binding, context);
    const conflictKey = shortcutConflictKey(shortcut, platform);
    if (claimedShortcuts.has(conflictKey)) {
      continue;
    }

    claimedShortcuts.add(conflictKey);
    if (binding.command === command) {
      effective.push(shortcut);
    }
  }

  return effective;
}

function findEffectiveShortcutForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): KeybindingShortcut | null {
  return effectiveShortcutsForCommand(keybindings, command, options)[0] ?? null;
}

function matchesCommandShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): boolean {
  return (
    resolveShortcutCommand(event, keybindings, {
      ...options,
      matchCommand: (candidate) => candidate === command,
    }) === command
  );
}

export function resolveShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): KeybindingCommand | null {
  const isDottedI =
    event.key === "\u0130" || (event.key.length === 2 && event.key.toLowerCase() === "i\u0307");
  // Keep full matching on pass 1 for dotted I so a non-interested exact match still blocks pass 2.
  const firstMatch = matchShortcutCommand(event, keybindings, options, false, !isDottedI);
  if (firstMatch !== null) return firstMatch;
  return isDottedI ? matchShortcutCommand(event, keybindings, options, true, true) : null;
}

function matchShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options: ShortcutMatchOptions | undefined,
  allowDottedIFallback: boolean,
  allowCommandFilter: boolean,
): KeybindingCommand | null {
  if (keybindings.length === 0) return null;
  const platform = resolvePlatform(options);
  const useMetaForMod = isMacPlatform(platform);
  if (!useMetaForMod && event.getModifierState?.("AltGraph") && !/^[a-z0-9]$/i.test(event.key)) {
    return null;
  }

  const byKey = getKeybindingModifierIndex(keybindings, useMetaForMod)[
    modifierBits(event.metaKey, event.ctrlKey, event.altKey, event.shiftKey)
  ];
  if (!byKey) return null;

  let singleCandidates: ReadonlyArray<IndexedKeybindingRule> | null = null;
  let multipleCandidates: Array<ReadonlyArray<IndexedKeybindingRule>> | null = null;
  const rawKey = event.key;
  const firstCode = rawKey.length === 1 ? rawKey.charCodeAt(0) : -1;
  if ((firstCode >= 97 && firstCode <= 122) || (firstCode >= 65 && firstCode <= 90)) {
    const lowerKey = firstCode <= 90 ? String.fromCharCode(firstCode + 32) : rawKey;
    singleCandidates = byKey.get(lowerKey) ?? null;
  } else {
    const keyboardLayoutMap = options?.keyboardLayoutMap ?? getKeyboardLayoutMap();
    const letterKey = duplicateSymbolLetterKey(event, keyboardLayoutMap);
    if (letterKey) {
      singleCandidates = byKey.get(letterKey) ?? null;
    } else {
      const eventKeys = resolveEventKeys(
        event,
        useMetaForMod && event.altKey ? keyboardLayoutMap : undefined,
        allowDottedIFallback,
      );
      for (const key of eventKeys) {
        const list = byKey.get(key);
        if (!list) continue;
        if (singleCandidates === null) {
          singleCandidates = list;
        } else {
          multipleCandidates ??= [singleCandidates];
          multipleCandidates.push(list);
        }
      }
    }
  }
  if (singleCandidates === null) return null;

  const matchCommand = allowCommandFilter ? options?.matchCommand : undefined;
  if (
    matchCommand &&
    (multipleCandidates === null
      ? !singleCandidates.some((candidate) => matchCommand(candidate.binding.command))
      : !multipleCandidates.some((list) =>
          list.some((candidate) => matchCommand(candidate.binding.command)),
        ))
  ) {
    return null;
  }

  const candidates =
    multipleCandidates === null
      ? singleCandidates
      : multipleCandidates.flat().toSorted((left, right) => right.index - left.index);

  const rawContext = readOptionsContext(options);
  const context = resolveContextWith(rawContext, platform);
  if (rawContext?.editableFocus === undefined && typeof document !== "undefined") {
    context.editableFocus = isEditableFocused(event.target ?? document.activeElement);
  }

  for (const candidate of candidates) {
    const { binding } = candidate;
    if (
      candidate.composerModifierSensitive &&
      !matchesKeybindingShortcut(
        event,
        shortcutForContext(binding, context),
        platform,
        options?.keyboardLayoutMap ?? getKeyboardLayoutMap(),
        allowDottedIFallback,
      )
    ) {
      continue;
    }
    if (!matchesWhenClause(binding.whenAst, context)) continue;
    return binding.command;
  }
  return null;
}

export function resolveChatShortcutCommand(
  event: ShortcutEventLike,
  primaryKeybindings: ResolvedKeybindingsConfig,
  activeKeybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): KeybindingCommand | null {
  const primaryCommand = resolveShortcutCommand(event, primaryKeybindings, options);
  if (primaryCommand !== null && projectScriptIdFromCommand(primaryCommand) === null) {
    return primaryCommand;
  }
  if (activeKeybindings.length === 0) return null;

  const activeCommand = resolveShortcutCommand(event, activeKeybindings, options);
  return activeCommand !== null && projectScriptIdFromCommand(activeCommand) !== null
    ? activeCommand
    : null;
}

export function formatShortcutKeyLabel(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1) return key.toUpperCase();
  if (key === "escape") return "Esc";
  if (key === "arrowup") return "Up";
  if (key === "arrowdown") return "Down";
  if (key === "arrowleft") return "Left";
  if (key === "arrowright") return "Right";
  if (key === "pageup") return "PageUp";
  if (key === "pagedown") return "PageDown";
  return key.slice(0, 1).toUpperCase() + key.slice(1);
}

export function formatShortcutKeyParts(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): readonly string[] {
  const useMetaForMod = isMacPlatform(platform);
  const showCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  const showAlt = shortcut.altKey;
  const showShift = shortcut.shiftKey;
  const showMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const parts: string[] = [];
  if (showCtrl) parts.push(useMetaForMod ? "\u2303" : "Ctrl");
  if (showAlt) parts.push(useMetaForMod ? "\u2325" : "Alt");
  if (showShift) parts.push(useMetaForMod ? "\u21e7" : "Shift");
  if (showMeta) parts.push(useMetaForMod ? "\u2318" : "Meta");
  parts.push(formatShortcutKeyLabel(shortcut.key));
  return parts;
}

export function formatShortcutLabel(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): string {
  const parts = formatShortcutKeyParts(shortcut, platform);
  return isMacPlatform(platform) ? parts.join("") : parts.join("+");
}

export function shortcutLabelForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand | null,
  options?: string | ResolvedShortcutLabelOptions,
): string | null {
  if (command === null) return null;
  const resolvedOptions =
    typeof options === "string"
      ? ({ platform: options } satisfies ResolvedShortcutLabelOptions)
      : options;
  const platform = resolvePlatform(resolvedOptions);
  const shortcut = findEffectiveShortcutForCommand(keybindings, command, resolvedOptions);
  return shortcut ? formatShortcutLabel(shortcut, platform) : null;
}

export function threadJumpCommandForIndex(index: number): ThreadJumpKeybindingCommand | null {
  return THREAD_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function threadJumpIndexFromCommand(command: string): number | null {
  const index = THREAD_JUMP_KEYBINDING_COMMANDS.indexOf(command as ThreadJumpKeybindingCommand);
  return index === -1 ? null : index;
}

export function threadTraversalDirectionFromCommand(
  command: string | null,
): "previous" | "next" | null {
  if (command === "thread.previous") return "previous";
  if (command === "thread.next") return "next";
  return null;
}

export function isThreadNavigationShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  const command = resolveShortcutCommand(event, keybindings, options);
  return (
    threadTraversalDirectionFromCommand(command) !== null ||
    threadJumpIndexFromCommand(command ?? "") !== null
  );
}

export function shouldShowThreadJumpHintsForModifiers(
  modifiers: ShortcutModifierStateLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  // Holding a modifier is routine in a shell (Ctrl+C, Ctrl+R), so don't flash hints over it.
  if (resolveContext(options).terminalFocus) {
    return false;
  }

  const platform = resolvePlatform(options);

  for (const command of THREAD_JUMP_KEYBINDING_COMMANDS) {
    const shortcut = findEffectiveShortcutForCommand(keybindings, command, options);
    if (!shortcut) continue;
    if (matchesKeybindingShortcutModifiers(modifiers, shortcut, platform)) {
      return true;
    }
  }

  return false;
}

export function modelPickerJumpCommandForIndex(
  index: number,
): ModelPickerJumpKeybindingCommand | null {
  return MODEL_PICKER_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function modelPickerJumpIndexFromCommand(command: string): number | null {
  const index = MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.indexOf(
    command as ModelPickerJumpKeybindingCommand,
  );
  return index === -1 ? null : index;
}

export function isTerminalToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.toggle", options);
}

export function isTerminalSplitShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.split", options);
}

export function isTerminalSplitVerticalShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.splitVertical", options);
}

export function isTerminalNewShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.new", options);
}

export function isTerminalCycleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  const command = resolveShortcutCommand(event, keybindings, options);
  return command === "terminal.previous" || command === "terminal.next";
}

export function isTerminalCloseShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.close", options);
}

export function isDiffToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "diff.toggle", options);
}

export function isSidebarToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  if (!event.ctrlKey) {
    return matchesCommandShortcut(event, keybindings, "sidebar.toggle", options);
  }
  const rawContext = readOptionsContext(options);
  // A focused terminal owns Ctrl chords, such as tmux's Ctrl+B prefix; Cmd never reaches it.
  if (rawContext?.terminalFocus) return false;
  return matchesCommandShortcut(
    event,
    keybindings,
    "sidebar.toggle",
    options === undefined || rawContext === undefined
      ? options
      : { ...options, context: rawContext },
  );
}

export function isOpenFavoriteEditorShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return (
    event.repeat !== true &&
    matchesCommandShortcut(event, keybindings, "editor.openFavorite", options)
  );
}

/**
 * Whether the keypress should bold text in the rich-text composer: Mod+B
 * without extra modifiers, with text selected. Tiptap binds the same chord, so
 * app shortcuts captured ahead of the editor yield only in that case. With no
 * selection an app binding on the chord wins (the sidebar toggle by default).
 */
export function isRichTextBoldShortcut(
  event: ShortcutEventLike,
  selection: Pick<Selection, "isCollapsed"> | null,
): boolean {
  if (event.type !== undefined && event.type !== "keydown") {
    return false;
  }
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    selection !== null &&
    !selection.isCollapsed &&
    resolveEventKeys(event).has("b")
  );
}

/** Mod+B, Mod+I and Mod+E, the mark chords the rich-text composer binds. */
export function isRichTextFormattingShortcut(event: ShortcutEventLike): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
  const keys = resolveEventKeys(event);
  return keys.has("b") || keys.has("i") || keys.has("e");
}

export function isTerminalClearShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  if (event.type !== undefined && event.type !== "keydown") {
    return false;
  }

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

export function terminalDeleteShortcutData(
  event: ShortcutEventLike,
  platform = navigator.platform,
): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  if (!isMacPlatform(platform)) {
    return null;
  }

  const key = normalizeEventKey(event.key);
  if (key !== "backspace") {
    return null;
  }

  return event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
    ? TERMINAL_DELETE_TO_LINE_START
    : null;
}

export function terminalNavigationShortcutData(
  event: ShortcutEventLike,
  platform = navigator.platform,
): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  if (event.shiftKey) return null;

  const key = normalizeEventKey(event.key);
  if (key !== "arrowleft" && key !== "arrowright") {
    return null;
  }

  const moveWord = key === "arrowleft" ? TERMINAL_WORD_BACKWARD : TERMINAL_WORD_FORWARD;
  const moveLine = key === "arrowleft" ? TERMINAL_LINE_START : TERMINAL_LINE_END;

  if (isMacPlatform(platform)) {
    if (event.altKey && !event.metaKey && !event.ctrlKey) {
      return moveWord;
    }
    if (event.metaKey && !event.altKey && !event.ctrlKey) {
      return moveLine;
    }
    return null;
  }

  if (event.altKey && !event.metaKey && !event.ctrlKey) {
    return moveWord;
  }

  return null;
}
