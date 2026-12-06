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

interface ShortcutMatchOptions {
  platform?: string;
  keyboardLayoutMap?: ShortcutKeyboardLayoutMap;
  context?: Partial<ShortcutMatchContext>;
  getContext?: () => Partial<ShortcutMatchContext>;
  /** Commands the caller acts on. Without a candidate for one, resolution stops before reading context. */
  handles?: (command: KeybindingCommand) => boolean;
}

interface ShortcutResolveOptions extends ShortcutMatchOptions {
  /** Context that is costly to read; only read once a shortcut matches the key. */
  readContext?: () => Partial<ShortcutMatchContext>;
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

function readProvidedContext(
  options: ShortcutMatchOptions | undefined,
): Partial<ShortcutMatchContext> | undefined {
  return options?.getContext ? options.getContext() : options?.context;
}

// One keypress can resolve against several configs; build the caller's context once.
function withMemoizedContext(
  options: ShortcutMatchOptions | undefined,
): ShortcutMatchOptions | undefined {
  const getContext = options?.getContext;
  if (!getContext) return options;
  let cached: Partial<ShortcutMatchContext> | undefined;
  return { ...options, getContext: () => (cached ??= getContext()) };
}

function resolveContext(
  options: ShortcutMatchOptions | undefined,
  providedContext: Partial<ShortcutMatchContext> | undefined = readProvidedContext(options),
): ShortcutMatchContext {
  return {
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
    editableFocus: false,
    isMac: isMacPlatform(resolvePlatform(options)),
    ...providedContext,
  };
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
      handles: (candidate) => candidate === command,
    }) === command
  );
}

export function resolveShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): KeybindingCommand | null {
  const memoized = withMemoizedContext(options);
  const match = (fallback: boolean) => matchShortcutCommand(event, keybindings, memoized, fallback);
  return match(false) ?? (event.key.toLowerCase() === "i\u0307" ? match(true) : null);
}

// Per modifier mask, binding indexes by shortcut key, highest (winning) index first.
type ShortcutIndex = Array<Map<string, number[]> | undefined>;

const shortcutIndexCache = new WeakMap<
  ResolvedKeybindingsConfig,
  { mac?: ShortcutIndex; nonMac?: ShortcutIndex }
>();

function modifierMask(modifiers: ShortcutModifierStateLike): number {
  return (
    (modifiers.metaKey ? 1 : 0) |
    (modifiers.ctrlKey ? 2 : 0) |
    (modifiers.shiftKey ? 4 : 0) |
    (modifiers.altKey ? 8 : 0)
  );
}

function shortcutModifierMask(shortcut: KeybindingShortcut, isMac: boolean): number {
  return modifierMask({
    metaKey: shortcut.metaKey || (shortcut.modKey && isMac),
    ctrlKey: shortcut.ctrlKey || (shortcut.modKey && !isMac),
    shiftKey: shortcut.shiftKey,
    altKey: shortcut.altKey,
  });
}

function buildShortcutIndex(keybindings: ResolvedKeybindingsConfig, isMac: boolean): ShortcutIndex {
  const index: ShortcutIndex = [];
  const add = (mask: number, key: string, bindingIndex: number) => {
    const byKey = (index[mask] ??= new Map());
    const list = byKey.get(key);
    if (list) list.push(bindingIndex);
    else byKey.set(key, [bindingIndex]);
  };
  for (let bindingIndex = keybindings.length - 1; bindingIndex >= 0; bindingIndex -= 1) {
    const binding = keybindings[bindingIndex];
    if (!binding) continue;
    const mask = shortcutModifierMask(binding.shortcut, isMac);
    add(mask, binding.shortcut.key, bindingIndex);
    // The composer send preference can rewrite a shortcut's modifiers at match time.
    const rewrittenMask = shortcutModifierMask(
      resolveShortcutForComposerModifier(binding, true),
      isMac,
    );
    if (rewrittenMask !== mask) add(rewrittenMask, binding.shortcut.key, bindingIndex);
  }
  return index;
}

function getShortcutIndex(keybindings: ResolvedKeybindingsConfig, isMac: boolean): ShortcutIndex {
  let entry = shortcutIndexCache.get(keybindings);
  if (!entry) {
    entry = {};
    shortcutIndexCache.set(keybindings, entry);
  }
  return isMac
    ? (entry.mac ??= buildShortcutIndex(keybindings, true))
    : (entry.nonMac ??= buildShortcutIndex(keybindings, false));
}

function matchShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options: ShortcutResolveOptions | undefined,
  allowDottedIFallback: boolean,
): KeybindingCommand | null {
  const platform = resolvePlatform(options);
  const isMac = isMacPlatform(platform);
  if (!isMac && event.getModifierState?.("AltGraph") && !/^[a-z0-9]$/i.test(event.key)) {
    return null;
  }
  const byKey = getShortcutIndex(keybindings, isMac)[modifierMask(event)];
  if (!byKey) return null;

  const layoutMap = options?.keyboardLayoutMap ?? getKeyboardLayoutMap();
  const letterKey = duplicateSymbolLetterKey(event, layoutMap);
  const eventKeys = letterKey
    ? [letterKey]
    : resolveEventKeys(event, isMac && event.altKey ? layoutMap : undefined, allowDottedIFallback);
  const candidates: number[][] = [];
  for (const key of eventKeys) {
    const list = byKey.get(key);
    if (list) candidates.push(list);
  }
  if (candidates.length === 0) return null;
  const handles = options?.handles;
  if (
    handles &&
    !candidates.some((list) =>
      list.some((bindingIndex) => {
        const binding = keybindings[bindingIndex];
        return binding !== undefined && handles(binding.command);
      }),
    )
  ) {
    return null;
  }

  // Context reads touch the DOM, so they wait until some binding could match this key.
  const providedContext = options?.readContext?.() ?? readProvidedContext(options);
  const context = resolveContext(options, providedContext);
  if (providedContext?.editableFocus === undefined && typeof document !== "undefined") {
    context.editableFocus = isEditableFocused(event.target ?? document.activeElement);
  }

  let bestIndex = -1;
  let bestCommand: KeybindingCommand | null = null;
  for (const list of candidates) {
    for (const bindingIndex of list) {
      if (bindingIndex <= bestIndex) break;
      const binding = keybindings[bindingIndex];
      if (!binding) continue;
      if (!matchesWhenClause(binding.whenAst, context)) continue;
      if (
        !matchesKeybindingShortcutModifiers(event, shortcutForContext(binding, context), platform)
      ) {
        continue;
      }
      bestIndex = bindingIndex;
      bestCommand = binding.command;
      break;
    }
  }
  return bestCommand;
}

export function resolveChatShortcutCommand(
  event: ShortcutEventLike,
  primaryKeybindings: ResolvedKeybindingsConfig,
  activeKeybindings: ResolvedKeybindingsConfig,
  rawOptions?: ShortcutMatchOptions,
): KeybindingCommand | null {
  const options = withMemoizedContext(rawOptions);
  const primaryCommand = resolveShortcutCommand(event, primaryKeybindings, options);
  if (primaryCommand !== null && projectScriptIdFromCommand(primaryCommand) === null) {
    return primaryCommand;
  }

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
  const memoized = withMemoizedContext(options);
  if (!matchesCommandShortcut(event, keybindings, "sidebar.toggle", memoized)) return false;
  // A focused terminal owns Ctrl chords, such as tmux's Ctrl+B prefix; Cmd never reaches it.
  return !(event.ctrlKey && readProvidedContext(memoized)?.terminalFocus);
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
    selection !== null &&
    !selection.isCollapsed &&
    resolveEventKeys(event).has("b") &&
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey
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
