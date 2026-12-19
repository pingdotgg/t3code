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
  DEFAULT_RESOLVED_KEYBINDINGS,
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
import { getKeyboardLayoutMap } from "@t3tools/shared/keyboardLayout";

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

const PLATFORM_WHEN_IDENTIFIERS = new Set(["isMac", "isDesktop", "isWeb"]);

/**
 * The focus or panel state the latest rule for a command that can apply here requires, so a
 * label can name a binding that only applies there. Platform identifiers keep their real values.
 */
export function shortcutContextForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): Partial<ShortcutMatchContext> {
  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const rule = keybindings[index];
    if (rule?.command !== command) continue;
    const context: Partial<ShortcutMatchContext> = { ...options?.context };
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
    if (effectiveShortcutsForCommand(keybindings, command, { ...options, context }).length > 0) {
      return context;
    }
  }
  return options?.context ?? {};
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

/** The command's effective shortcut with the fewest modifiers, as `⌘N` rather than `⌘⇧O`. */
export function simplestShortcutLabelForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
): string | null {
  const modifierCount = (shortcut: KeybindingShortcut) =>
    [
      shortcut.metaKey,
      shortcut.ctrlKey,
      shortcut.altKey,
      shortcut.shiftKey,
      shortcut.modKey,
    ].filter(Boolean).length;
  const [simplest] = effectiveShortcutsForCommand(keybindings, command).toSorted(
    (left, right) => modifierCount(left) - modifierCount(right),
  );
  return simplest ? formatShortcutLabel(simplest) : null;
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

/**
 * The mark chords the rich-text composer binds: Mod+B, Mod+I, Mod+E and Mod+Shift+S, plus
 * Mod+Shift+B and Mod+Shift+I, which Tiptap's uppercase Mod-B and Mod-I bindings also claim.
 */
export function isRichTextFormattingShortcut(event: ShortcutEventLike): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  const keys = resolveEventKeys(event);
  if (event.shiftKey) return keys.has("s") || keys.has("b") || keys.has("i");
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

/** Cmd+F on macOS. Elsewhere Ctrl+Shift+F, like the terminal's copy and select all, so Ctrl+F still reaches the shell. */
export function isTerminalFindShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  if (event.type !== undefined && event.type !== "keydown") return false;
  if (event.altKey || !resolveEventKeys(event).has("f")) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey && !event.shiftKey
    : event.ctrlKey && event.shiftKey && !event.metaKey;
}

export function isUseSelectionForFindShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  return (
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    isMacPlatform(platform) &&
    resolveEventKeys(event).has("e")
  );
}

/** Mod+G steps an open find bar to the next match and Mod+Shift+G to the previous one. */
export function findStepFromShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): 1 | -1 | null {
  if (event.type !== undefined && event.type !== "keydown") return null;
  if (event.altKey || !resolveEventKeys(event).has("g")) return null;
  const mod = isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  if (!mod) return null;
  return event.shiftKey ? -1 : 1;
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

const DEFAULT_KEYBINDING_COMMANDS: ReadonlySet<KeybindingCommand> = new Set(
  DEFAULT_RESOLVED_KEYBINDINGS.map((binding) => binding.command),
);

/**
 * Older servers reject keybinding commands they do not know when decoding the RPC payload.
 * Every server that knows a defaulted command includes it in its resolved config, so skip
 * connected servers that omit it while at least one server in scope supports it.
 */
export function keybindingMutationTargets<
  T extends {
    readonly serverConfig: { readonly keybindings: ResolvedKeybindingsConfig } | null;
  },
>(connectedEnvironments: ReadonlyArray<T>, command: KeybindingCommand): ReadonlyArray<T> {
  if (!DEFAULT_KEYBINDING_COMMANDS.has(command)) return connectedEnvironments;
  const supported = connectedEnvironments.filter((target) =>
    target.serverConfig?.keybindings.some((binding) => binding.command === command),
  );
  return supported.length > 0 ? supported : connectedEnvironments;
}

/**
 * When the representative server is older and omits a defaulted command such as `bot.toggle`,
 * inherit that command's rules from the first connected server that includes it.
 */
export function resolveScopedServerKeybindings(
  primaryKeybindings: ResolvedKeybindingsConfig | undefined,
  connectedEnvironments: ReadonlyArray<{
    readonly serverConfig: { readonly keybindings: ResolvedKeybindingsConfig } | null;
  }>,
): ResolvedKeybindingsConfig {
  const base = primaryKeybindings ?? [];
  if (connectedEnvironments.length === 0) return base;
  const presentCommands = new Set(base.map((binding) => binding.command));
  const inherited: ResolvedKeybindingRule[] = [];
  for (const command of DEFAULT_KEYBINDING_COMMANDS) {
    if (presentCommands.has(command)) continue;
    const provider = connectedEnvironments.find((target) =>
      target.serverConfig?.keybindings.some((binding) => binding.command === command),
    );
    if (!provider?.serverConfig) continue;
    for (const binding of provider.serverConfig.keybindings) {
      if (binding.command === command) inherited.push(binding);
    }
  }
  return inherited.length > 0 ? [...base, ...inherited] : base;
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
