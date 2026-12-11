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
  createKeybindingShortcutMatcher,
  duplicateSymbolLetterKey,
  EVENT_CODE_SHORTCUT_KEYS,
  isMacPlatform,
  matchesKeybindingShortcutModifiers,
  normalizeEventKey,
  resolveEventKeys,
  resolveShortcutForComposerModifier,
  type ShortcutEventLike as SharedShortcutEventLike,
  type ShortcutModifierStateLike,
  type ShortcutKeyboardLayoutMap,
  shiftedBracketKey,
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
}

interface ShortcutResolveOptions extends ShortcutMatchOptions {
  /** Context that is costly to read; only read once a shortcut matches the key. */
  readContext?: () => Partial<ShortcutMatchContext>;
  /** The commands the caller handles; when no binding for the key is one, context is never read. */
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

function resolveContext(options: ShortcutMatchOptions | undefined): ShortcutMatchContext {
  return {
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
    editableFocus: false,
    isMac: isMacPlatform(resolvePlatform(options)),
    ...options?.context,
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

interface EffectiveShortcutsCacheEntry {
  readonly byCommand: ReadonlyMap<KeybindingCommand, readonly KeybindingShortcut[]>;
  readonly labelsByCommand: Map<KeybindingCommand, string | null>;
}

const MAX_EFFECTIVE_SHORTCUTS_CACHE_ENTRIES = 64;
const effectiveShortcutsCache = new WeakMap<
  ResolvedKeybindingsConfig,
  Map<string, EffectiveShortcutsCacheEntry>
>();

function defaultContextCacheKey(platform: string): string {
  const isMac = isMacPlatform(platform);
  if (isElectron) {
    return isMac ? `${platform}\0isDesktop\0isMac` : `${platform}\0isDesktop`;
  }
  return isMac ? `${platform}\0isMac\0isWeb` : `${platform}\0isWeb`;
}

function effectiveShortcutsCacheKey(
  platform: string,
  options: ShortcutMatchOptions | undefined,
): { readonly key: string; readonly context: ShortcutMatchContext | null } {
  if (options?.context === undefined) {
    return { key: defaultContextCacheKey(platform), context: null };
  }
  const context = resolveContext(options);
  const truthyKeys: string[] = [];
  for (const key of Object.keys(context)) {
    if (context[key]) {
      truthyKeys.push(key);
    }
  }
  truthyKeys.sort();
  return {
    key: truthyKeys.length === 0 ? platform : `${platform}\0${truthyKeys.join("\0")}`,
    context,
  };
}

function resolveEffectiveShortcutsEntry(
  keybindings: ResolvedKeybindingsConfig,
  platform: string,
  options: ShortcutMatchOptions | undefined,
): EffectiveShortcutsCacheEntry {
  let configCache = effectiveShortcutsCache.get(keybindings);
  if (configCache === undefined) {
    configCache = new Map();
    effectiveShortcutsCache.set(keybindings, configCache);
  }

  const { key, context: resolvedContext } = effectiveShortcutsCacheKey(platform, options);
  const cached = configCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const context = resolvedContext ?? resolveContext(options);
  const claimedShortcuts = new Set<string>();
  const byCommand = new Map<KeybindingCommand, KeybindingShortcut[]>();

  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const binding = keybindings[index];
    if (!binding) continue;
    if (!matchesWhenClause(binding.whenAst, context)) continue;

    const shortcut = shortcutForContext(binding, context);
    const conflictKey = shortcutConflictKey(shortcut, platform);
    if (claimedShortcuts.has(conflictKey)) {
      continue;
    }

    claimedShortcuts.add(conflictKey);
    const existing = byCommand.get(binding.command);
    if (existing !== undefined) {
      existing.push(shortcut);
    } else {
      byCommand.set(binding.command, [shortcut]);
    }
  }

  const entry: EffectiveShortcutsCacheEntry = {
    byCommand,
    labelsByCommand: new Map(),
  };
  if (configCache.size >= MAX_EFFECTIVE_SHORTCUTS_CACHE_ENTRIES) {
    const oldestKey = configCache.keys().next().value;
    if (oldestKey !== undefined) {
      configCache.delete(oldestKey);
    }
  }
  configCache.set(key, entry);
  return entry;
}

export function effectiveShortcutsForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): KeybindingShortcut[] {
  const platform = resolvePlatform(options);
  const shortcuts = resolveEffectiveShortcutsEntry(keybindings, platform, options).byCommand.get(
    command,
  );
  return shortcuts ? [...shortcuts] : [];
}

function findEffectiveShortcutForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): KeybindingShortcut | null {
  const platform = resolvePlatform(options);
  return (
    resolveEffectiveShortcutsEntry(keybindings, platform, options).byCommand.get(command)?.[0] ??
    null
  );
}

function matchesCommandShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutResolveOptions,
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
  options?: ShortcutResolveOptions,
): KeybindingCommand | null {
  const isDottedI = event.key.toLowerCase() === "i\u0307";
  // An exact match the caller does not handle must still block the dotted-I fallback.
  const match = (fallback: boolean, filter: boolean) =>
    matchShortcutCommand(event, keybindings, options, fallback, filter);
  return match(false, !isDottedI) ?? (isDottedI ? match(true, true) : null);
}

const bindingIndexesByKeyCache = new WeakMap<
  ResolvedKeybindingsConfig,
  ReadonlyMap<string, readonly number[]>
>();

function bindingIndexesByKey(
  keybindings: ResolvedKeybindingsConfig,
): ReadonlyMap<string, readonly number[]> {
  let indexesByKey = bindingIndexesByKeyCache.get(keybindings);
  if (indexesByKey) return indexesByKey;
  const built = new Map<string, number[]>();
  keybindings.forEach((binding, index) => {
    const indexes = built.get(binding.shortcut.key);
    if (indexes) indexes.push(index);
    else built.set(binding.shortcut.key, [index]);
  });
  indexesByKey = built;
  bindingIndexesByKeyCache.set(keybindings, indexesByKey);
  return indexesByKey;
}

const SHORTCUT_SYMBOL_KEYS: ReadonlySet<string> = new Set(Object.values(EVENT_CODE_SHORTCUT_KEYS));

function matchShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options: ShortcutResolveOptions | undefined,
  allowDottedIFallback: boolean,
  filterCommands: boolean,
): KeybindingCommand | null {
  const { keys, matches: matchesEvent } = createKeybindingShortcutMatcher(
    event,
    resolvePlatform(options),
    options?.keyboardLayoutMap ?? getKeyboardLayoutMap(),
    allowDottedIFallback,
  );
  const indexesByKey = bindingIndexesByKey(keybindings);
  const candidates: number[] = [];
  for (const key of keys) {
    const indexes = indexesByKey.get(key);
    if (indexes) candidates.push(...indexes);
  }
  if (candidates.length === 0) return null;
  // A typed symbol ranks first, then the bracket a Shift-typed brace stands for; the US position
  // is only a fallback (a JIS "[" key sits at BracketRight and must not resolve to "]").
  const typedKey = normalizeEventKey(event.key);
  const bracketKey = shiftedBracketKey(event);
  const typedSymbol = SHORTCUT_SYMBOL_KEYS.has(typedKey) || bracketKey ? typedKey : undefined;
  const typedRank = (index: number) => {
    const key = keybindings[index]?.shortcut.key;
    return key === typedSymbol ? 2 : key === bracketKey ? 1 : 0;
  };
  candidates.sort((left, right) => typedRank(right) - typedRank(left) || right - left);
  const matchesKey = (binding: ResolvedKeybindingRule) => {
    const modifierShortcut = resolveShortcutForComposerModifier(binding, true);
    return (
      matchesEvent(binding.shortcut) ||
      (modifierShortcut !== binding.shortcut && matchesEvent(modifierShortcut))
    );
  };
  const matchCommand = filterCommands ? options?.matchCommand : undefined;
  if (
    matchCommand &&
    !candidates.some((index) => {
      const binding = keybindings[index];
      return binding !== undefined && matchCommand(binding.command) && matchesKey(binding);
    })
  ) {
    return null;
  }
  // Most keydowns match no shortcut, so the when-clause context is only built once one does.
  let context: ShortcutMatchContext | undefined;
  const readContext = () => {
    if (context) return context;
    const extraContext = options?.readContext?.();
    const resolved = resolveContext(
      extraContext ? { ...options, context: { ...options?.context, ...extraContext } } : options,
    );
    if (
      (extraContext?.editableFocus ?? options?.context?.editableFocus) === undefined &&
      typeof document !== "undefined"
    ) {
      resolved.editableFocus = isEditableFocused(event.target ?? document.activeElement);
    }
    context = resolved;
    return resolved;
  };

  for (const index of candidates) {
    const binding = keybindings[index];
    if (!binding) continue;
    if (!matchesKey(binding)) continue;
    const bindingContext = readContext();
    const contextDependent = resolveShortcutForComposerModifier(binding, true) !== binding.shortcut;
    if (contextDependent && !matchesEvent(shortcutForContext(binding, bindingContext))) continue;
    if (!matchesWhenClause(binding.whenAst, bindingContext)) continue;
    return binding.command;
  }
  return null;
}

export function resolveChatShortcutCommand(
  event: ShortcutEventLike,
  primaryKeybindings: ResolvedKeybindingsConfig,
  activeKeybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): KeybindingCommand | null {
  const primaryCommand = resolveShortcutCommand(event, primaryKeybindings, options);
  if (primaryCommand !== null && projectScriptIdFromCommand(primaryCommand) === null) {
    return primaryCommand;
  }

  const activeCommand = resolveShortcutCommand(event, activeKeybindings, {
    ...options,
    matchCommand: (command) =>
      projectScriptIdFromCommand(command) !== null && (options?.matchCommand?.(command) ?? true),
  });
  if (activeCommand === null || projectScriptIdFromCommand(activeCommand) === null) return null;
  // An app shortcut the caller ignores must still shadow a script bound to the same keys.
  const { matchCommand: _, ...unfiltered } = options ?? {};
  const shadow = primaryCommand ?? resolveShortcutCommand(event, primaryKeybindings, unfiltered);
  return shadow !== null && projectScriptIdFromCommand(shadow) === null ? shadow : activeCommand;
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
  const entry = resolveEffectiveShortcutsEntry(keybindings, platform, resolvedOptions);
  const cachedLabel = entry.labelsByCommand.get(command);
  if (cachedLabel !== undefined) {
    return cachedLabel;
  }
  const shortcut = entry.byCommand.get(command)?.[0] ?? null;
  const label = shortcut ? formatShortcutLabel(shortcut, platform) : null;
  entry.labelsByCommand.set(command, label);
  return label;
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
  options?: ShortcutResolveOptions,
): boolean {
  if (!matchesCommandShortcut(event, keybindings, "sidebar.toggle", options)) return false;
  // A focused terminal owns Ctrl chords, such as tmux's Ctrl+B prefix; Cmd never reaches it.
  return !(
    event.ctrlKey &&
    (options?.readContext?.().terminalFocus ?? options?.context?.terminalFocus)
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
