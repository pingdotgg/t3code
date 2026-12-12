import {
  canonicalJsonDigest,
  type KeybindingRule,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  MAX_KEYBINDINGS_COUNT,
  MAX_WHEN_EXPRESSION_DEPTH,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts";

export {
  createKeybindingShortcutMatcher,
  duplicateSymbolLetterKey,
  EVENT_CODE_SHORTCUT_KEYS,
  isMacPlatform,
  matchesKeybindingShortcut,
  matchesKeybindingShortcutModifiers,
  normalizeEventKey,
  resolveEventKeys,
  shiftedBracketKey,
  shortcutKeyFromEvent,
  type ShortcutEventLike,
  type ShortcutModifierStateLike,
  type ShortcutKeyboardLayoutMap,
} from "./keybindingMatching.ts";

export const US_SHIFTED_TO_UNSHIFTED_KEYS: ReadonlyMap<string, string> = new Map([
  ["!", "1"],
  ["@", "2"],
  ["#", "3"],
  ["$", "4"],
  ["%", "5"],
  ["^", "6"],
  ["&", "7"],
  ["*", "8"],
  ["(", "9"],
  [")", "0"],
  ["~", "`"],
  ["_", "-"],
  ["+", "="],
  ["{", "["],
  ["}", "]"],
  ["|", "\\"],
  [":", ";"],
  ['"', "'"],
  ["<", ","],
  [">", "."],
  ["?", "/"],
]);

type WhenToken =
  | { type: "identifier"; value: string }
  | { type: "not" }
  | { type: "and" }
  | { type: "or" }
  | { type: "lparen" }
  | { type: "rparen" };

export const DEFAULT_KEYBINDINGS: ReadonlyArray<KeybindingRule> = [
  // alt+cmd aliases for the hold menu: T terminal (cmd+J), W close (cmd+W).
  // First, so the main keys (later rules win) are the ones labels show.
  { key: "mod+alt+t", command: "terminal.toggle" },
  { key: "mod+alt+w", command: "tab.close" },
  { key: "mod+b", command: "sidebar.toggle" },
  { key: "f6", command: "workspace.focusNext" },
  { key: "shift+f6", command: "workspace.focusPrevious" },
  // Some browsers keep plain F6 for their own toolbars; mod+F6 reaches the page in all of them.
  { key: "mod+f6", command: "workspace.focusNext" },
  { key: "mod+shift+f6", command: "workspace.focusPrevious" },
  { key: "mod+[", command: "navigation.back", when: "!terminalFocus" },
  { key: "mod+]", command: "navigation.forward", when: "!terminalFocus" },
  { key: "mod+j", command: "terminal.toggle" },
  { key: "mod+alt+b", command: "rightPanel.toggle" },
  { key: "mod+alt+e", command: "rightPanel.toggleMaximized" },
  { key: "mod+shift+b", command: "threadPanel.toggle", when: "!terminalFocus" },
  { key: "mod+d", command: "terminal.split", when: "terminalFocus" },
  { key: "mod+shift+d", command: "terminal.splitVertical", when: "terminalFocus" },
  { key: "mod+shift+d", command: "composer.dictation", when: "!terminalFocus" },
  { key: "mod+n", command: "terminal.new", when: "terminalFocus" },
  { key: "mod+w", command: "terminal.close", when: "terminalFocus" },
  { key: "ctrl+alt+[", command: "terminal.previous", when: "terminalFocus && !isMac" },
  { key: "ctrl+alt+]", command: "terminal.next", when: "terminalFocus && !isMac" },
  // cmd+W closes the focused tab.
  { key: "mod+w", command: "tab.close", when: "!terminalFocus" },
  { key: "mod+shift+t", command: "view.reopenClosed" },
  { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
  // The browser keeps mod+l for its address bar while it has focus.
  { key: "mod+l", command: "pullRequests.toggle", when: "!terminalFocus && !previewFocus" },
  // Layout panes: cmd+\ opens a new pane to the right, alt+cmd+shift+D below.
  { key: "mod+\\", command: "layout.splitRight", when: "!terminalFocus" },
  { key: "mod+alt+shift+d", command: "layout.splitDown", when: "!terminalFocus" },
  { key: "mod+alt+f", command: "layout.fill" },
  // alt+cmd looks, ctrl+alt+cmd moves (niri's map). Off macOS mod is ctrl,
  // so arrows use alt+shift to focus and ctrl+alt+shift to move. H J K L
  // repeat the arrows on the desktop app only: the web keeps alt+cmd+J and
  // alt+cmd+I for the browser's devtools.
  ...(
    [
      ["arrowleft", "h", "Left"],
      ["arrowright", "l", "Right"],
      ["arrowup", "k", "Up"],
      ["arrowdown", "j", "Down"],
    ] as const
  ).flatMap(([arrow, letter, direction]): KeybindingRule[] => [
    { key: `mod+alt+${arrow}`, command: `layout.focus${direction}` as const, when: "isMac" },
    { key: `alt+shift+${arrow}`, command: `layout.focus${direction}` as const, when: "!isMac" },
    { key: `mod+ctrl+alt+${arrow}`, command: `layout.move${direction}` as const, when: "isMac" },
    { key: `mod+alt+shift+${arrow}`, command: `layout.move${direction}` as const, when: "!isMac" },
    {
      key: `mod+alt+${letter}`,
      command: `layout.focus${direction}` as const,
      when: "isMac && isDesktop",
    },
    {
      key: `mod+ctrl+alt+${letter}`,
      command: `layout.move${direction}` as const,
      when: "isMac && isDesktop",
    },
  ]),
  { key: "mod+alt+home", command: "layout.focusFirstColumn" },
  { key: "mod+alt+end", command: "layout.focusLastColumn" },
  { key: "mod+alt+r", command: "layout.cycleColumnWidth" },
  { key: "mod+alt+c", command: "layout.centerColumn" },
  // Off macOS these are ctrl+alt+[ and ], which cycle terminals while one has focus.
  { key: "mod+alt+[", command: "layout.pullLeft", when: "!terminalFocus || isMac" },
  { key: "mod+alt+]", command: "layout.pullRight", when: "!terminalFocus || isMac" },
  { key: "mod+/", command: "layout.shortcutSheet" },
  // Workspaces stack vertically: U goes down to the next, I up (niri).
  { key: "mod+alt+u", command: "layout.focusWorkspaceDown" },
  { key: "mod+alt+i", command: "layout.focusWorkspaceUp" },
  { key: "mod+ctrl+alt+u", command: "layout.moveToWorkspaceDown", when: "isMac" },
  { key: "mod+ctrl+alt+i", command: "layout.moveToWorkspaceUp", when: "isMac" },
  { key: "mod+alt+shift+u", command: "layout.moveToWorkspaceDown", when: "!isMac" },
  { key: "mod+alt+shift+i", command: "layout.moveToWorkspaceUp", when: "!isMac" },
  { key: "mod+alt+shift+u", command: "layout.moveWorkspaceDown", when: "isMac" },
  { key: "mod+alt+shift+i", command: "layout.moveWorkspaceUp", when: "isMac" },
  { key: "mod+alt+o", command: "layout.overview" },
  { key: "mod+shift+j", command: "preview.toggle" },
  { key: "mod+r", command: "preview.refresh", when: "previewFocus" },
  { key: "mod+l", command: "preview.focusUrl", when: "previewFocus" },
  { key: "mod+=", command: "preview.zoomIn", when: "previewFocus" },
  { key: "mod++", command: "preview.zoomIn", when: "previewFocus" },
  { key: "mod+-", command: "preview.zoomOut", when: "previewFocus" },
  { key: "mod+0", command: "preview.resetZoom", when: "previewFocus" },
  { key: "mod+f", command: "preview.find", when: "previewFocus" },
  { key: "mod+k", command: "commandPalette.toggle", when: "!terminalFocus" },
  { key: "mod+p", command: "filePicker.toggle", when: "!terminalFocus" },
  { key: "mod+shift+f", command: "projectSearch.toggle", when: "!terminalFocus" },
  { key: "mod+u", command: "usage.open", when: "!terminalFocus" },
  { key: "mod+alt+a", command: "theme.select", when: "!terminalFocus" },
  { key: "mod+alt+shift+a", command: "appearance.cycle", when: "!terminalFocus" },
  { key: "mod+alt+shift+t", command: "themeEditor.toggle" },
  { key: "mod+s", command: "composer.stash", when: "!terminalFocus" },
  {
    key: "escape",
    command: "thread.stop",
    when: "!terminalFocus && !previewFocus && (!editableFocus || (composerFocus && composerEmpty))",
  },
  { key: "mod+shift+enter", command: "thread.steerQueuedMessage", when: "!terminalFocus" },
  { key: "alt+arrowup", command: "thread.editQueuedMessage", when: "composerFocus" },
  { key: "mod+enter", command: "composer.sendAlternate", when: "composerFocus && turnRunning" },
  {
    key: "mod+enter",
    command: "composer.sendBackground",
    when: "composerFocus && draftThreadRoute",
  },
  {
    key: "mod+alt+enter",
    command: "composer.sendBackground",
    when: "composerFocus && draftThreadRoute",
  },
  {
    key: "mod+alt+enter",
    command: "composer.sendAndNewThread",
    when: "composerFocus && !draftThreadRoute",
  },
  {
    key: "mod+enter",
    command: "composer.sendAndNextThread",
    when: "composerFocus && !draftThreadRoute && !turnRunning",
  },
  {
    key: "ctrl+enter",
    command: "thread.steerQueuedMessage",
    when: "!terminalFocus && (!editableFocus || composerFocus) && (isMac || !composerFocus || composerEmpty)",
  },
  { key: "mod+n", command: "chat.new", when: "!terminalFocus" },
  { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" },
  { key: "mod+shift+n", command: "chat.newLocal", when: "!terminalFocus" },
  { key: "mod+alt+n", command: "chat.newWithoutProject", when: "!terminalFocus" },
  { key: "mod+t", command: "tab.new", when: "!terminalFocus" },
  { key: "ctrl+tab", command: "tab.next" },
  { key: "ctrl+shift+tab", command: "tab.previous" },
  { key: "mod+f", command: "chat.find", when: "!terminalFocus && !previewFocus" },
  { key: "mod+shift+m", command: "modelPicker.toggle", when: "!terminalFocus" },
  { key: "mod+shift+h", command: "composer.host", when: "!terminalFocus" },
  { key: "mod+shift+e", command: "composer.effort", when: "!terminalFocus" },
  { key: "mod+shift+a", command: "composer.mode", when: "!terminalFocus" },
  { key: "mod+shift+x", command: "composer.workspace", when: "!terminalFocus" },
  { key: "mod+shift+g", command: "composer.branch", when: "!terminalFocus" },
  // A selected assistant passage takes the chord from the worktree switch.
  {
    key: "mod+shift+l",
    command: "composer.previousWorktree",
    when: "!terminalFocus && !assistantSelection",
  },
  { key: "mod+shift+l", command: "chat.citeSelection", when: "assistantSelection" },
  { key: "mod+shift+k", command: "pullRequest.copyNumber", when: "!terminalFocus" },
  { key: "mod+shift+arrowup", command: "modelPicker.previousProvider", when: "modelPickerOpen" },
  { key: "mod+shift+arrowdown", command: "modelPicker.nextProvider", when: "modelPickerOpen" },
  { key: "mod+o", command: "editor.openFavorite" },
  { key: "mod+shift+[", command: "thread.previous" },
  { key: "mod+shift+]", command: "thread.next" },
  { key: "cmd+shift+[", command: "terminal.previous", when: "terminalFocus && isMac" },
  { key: "cmd+shift+]", command: "terminal.next", when: "terminalFocus && isMac" },
  { key: "mod+shift+c", command: "thread.copyReference", when: "!terminalFocus" },
  { key: "mod+shift+s", command: "thread.settle", when: "!terminalFocus" },
  { key: "mod+shift+p", command: "thread.pin", when: "!terminalFocus" },
  { key: "mod+z", command: "thread.undo", when: "!terminalFocus && !editableFocus" },
  ...THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
    key: `mod+${index + 1}`,
    command,
    when: "!modelPickerOpen && isDesktop",
  })),
  ...MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
    key: `mod+${index + 1}`,
    command,
    when: "modelPickerOpen && isDesktop",
  })),
  { key: "c", command: "usage.cost", when: "usagePageOpen" },
  { key: "t", command: "usage.tokens", when: "usagePageOpen" },
  { key: "l", command: "usage.limits", when: "usagePageOpen" },
  { key: "mod+shift+1", command: "usage.period.day", when: "usagePageOpen" },
  { key: "mod+shift+2", command: "usage.period.week", when: "usagePageOpen" },
  { key: "mod+shift+3", command: "usage.period.month", when: "usagePageOpen" },
  { key: "mod+shift+4", command: "usage.period.quarter", when: "usagePageOpen" },
];

function normalizeKeyToken(token: string): string {
  if (token === "space") return " ";
  if (token === "esc") return "escape";
  return token;
}

export function parseKeybindingShortcut(value: string): KeybindingShortcut | null {
  const rawTokens = value
    .toLowerCase()
    .split("+")
    .map((token) => token.trim());
  const tokens = [...rawTokens];
  let trailingEmptyCount = 0;
  while (tokens[tokens.length - 1] === "") {
    trailingEmptyCount += 1;
    tokens.pop();
  }
  if (trailingEmptyCount === 2) {
    tokens.push("+");
  } else if (trailingEmptyCount !== 0) {
    return null;
  }
  if (tokens.some((token) => token.length === 0)) {
    return null;
  }
  if (tokens.length === 0) return null;

  let key: string | null = null;
  let metaKey = false;
  let ctrlKey = false;
  let shiftKey = false;
  let altKey = false;
  let modKey = false;

  for (const token of tokens) {
    switch (token) {
      case "cmd":
      case "meta":
        metaKey = true;
        break;
      case "ctrl":
      case "control":
        ctrlKey = true;
        break;
      case "shift":
        shiftKey = true;
        break;
      case "alt":
      case "option":
        altKey = true;
        break;
      case "mod":
        modKey = true;
        break;
      default: {
        if (key !== null || /\s/.test(token)) return null;
        key = normalizeKeyToken(token);
      }
    }
  }

  if (key === null) return null;
  return {
    key,
    metaKey,
    ctrlKey,
    shiftKey,
    altKey,
    modKey,
  };
}

function tokenizeWhenExpression(expression: string): WhenToken[] | null {
  const tokens: WhenToken[] = [];
  let index = 0;

  while (index < expression.length) {
    const current = expression[index];
    if (!current) break;

    if (/\s/.test(current)) {
      index += 1;
      continue;
    }
    if (expression.startsWith("&&", index)) {
      tokens.push({ type: "and" });
      index += 2;
      continue;
    }
    if (expression.startsWith("||", index)) {
      tokens.push({ type: "or" });
      index += 2;
      continue;
    }
    if (current === "!") {
      tokens.push({ type: "not" });
      index += 1;
      continue;
    }
    if (current === "(") {
      tokens.push({ type: "lparen" });
      index += 1;
      continue;
    }
    if (current === ")") {
      tokens.push({ type: "rparen" });
      index += 1;
      continue;
    }

    const identifier = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(expression.slice(index));
    if (!identifier) {
      return null;
    }
    tokens.push({ type: "identifier", value: identifier[0] });
    index += identifier[0].length;
  }

  return tokens;
}

export function parseKeybindingWhenExpression(expression: string): KeybindingWhenNode | null {
  const tokens = tokenizeWhenExpression(expression);
  if (!tokens || tokens.length === 0) return null;
  let index = 0;

  const parsePrimary = (depth: number): KeybindingWhenNode | null => {
    if (depth > MAX_WHEN_EXPRESSION_DEPTH) {
      return null;
    }
    const token = tokens[index];
    if (!token) return null;

    if (token.type === "identifier") {
      index += 1;
      return { type: "identifier", name: token.value };
    }

    if (token.type === "lparen") {
      index += 1;
      const expressionNode = parseOr(depth + 1);
      const closeToken = tokens[index];
      if (!expressionNode || !closeToken || closeToken.type !== "rparen") {
        return null;
      }
      index += 1;
      return expressionNode;
    }

    return null;
  };

  const parseUnary = (depth: number): KeybindingWhenNode | null => {
    let notCount = 0;
    while (tokens[index]?.type === "not") {
      index += 1;
      notCount += 1;
      if (notCount > MAX_WHEN_EXPRESSION_DEPTH) {
        return null;
      }
    }

    let node = parsePrimary(depth);
    if (!node) return null;

    while (notCount > 0) {
      node = { type: "not", node };
      notCount -= 1;
    }

    return node;
  };

  const parseAnd = (depth: number): KeybindingWhenNode | null => {
    let left = parseUnary(depth);
    if (!left) return null;

    while (tokens[index]?.type === "and") {
      index += 1;
      const right = parseUnary(depth);
      if (!right) return null;
      left = { type: "and", left, right };
    }

    return left;
  };

  const parseOr = (depth: number): KeybindingWhenNode | null => {
    let left = parseAnd(depth);
    if (!left) return null;

    while (tokens[index]?.type === "or") {
      index += 1;
      const right = parseAnd(depth);
      if (!right) return null;
      left = { type: "or", left, right };
    }

    return left;
  };

  const ast = parseOr(0);
  if (!ast || index !== tokens.length) return null;
  return ast;
}

export function compileResolvedKeybindingRule(rule: KeybindingRule): ResolvedKeybindingRule | null {
  const shortcut = parseKeybindingShortcut(rule.key);
  if (!shortcut) return null;

  if (rule.when !== undefined) {
    const whenAst = parseKeybindingWhenExpression(rule.when);
    if (!whenAst) return null;
    return {
      command: rule.command,
      shortcut,
      whenAst,
    };
  }

  return {
    command: rule.command,
    shortcut,
  };
}

export function compileResolvedKeybindingsConfig(
  config: ReadonlyArray<KeybindingRule>,
): ResolvedKeybindingsConfig {
  const compiled: ResolvedKeybindingRule[] = [];
  for (const rule of config) {
    const result = compileResolvedKeybindingRule(rule);
    if (result) {
      compiled.push(result);
    }
  }
  return compiled.slice(-MAX_KEYBINDINGS_COUNT);
}

export const DEFAULT_RESOLVED_KEYBINDINGS = compileResolvedKeybindingsConfig(DEFAULT_KEYBINDINGS);

/**
 * Former defaults that a newer default took over. Startup backfill wrote
 * them into keybindings.json, where they would outrank the new default, so
 * the server drops an exact copy of one on startup (a rule the user changed
 * in any way stays).
 */
export const RETIRED_DEFAULT_KEYBINDINGS: ReadonlyArray<KeybindingRule> = [
  // Without !assistantSelection a saved copy outranks cite on a selected passage.
  { key: "mod+shift+l", command: "composer.previousWorktree", when: "!terminalFocus" },
  // cmd+D toggles the diff again, as on main; a new pane right moved to cmd+\.
  { key: "mod+d", command: "layout.splitRight", when: "!terminalFocus" },
  // cmd+W closes the focused tab, the side pane's surface first.
  { key: "mod+w", command: "rightPanel.close", when: "!terminalFocus" },
  // cmd+T opens a new tab in the focused pane; surfaces are ordinary tabs now.
  { key: "mod+t", command: "rightPanel.new", when: "rightPanelOpen && !terminalFocus" },
];

const retiredResolvedKeybindings = compileResolvedKeybindingsConfig(RETIRED_DEFAULT_KEYBINDINGS);

/** Compiled defaults digest gating overrides-only wire keybindings; mismatches fall back to full rules. */
export const KEYBINDINGS_DEFAULTS_DIGEST = canonicalJsonDigest({
  maxCount: MAX_KEYBINDINGS_COUNT,
  defaults: DEFAULT_RESOLVED_KEYBINDINGS,
});

export function resolveShortcutForComposerModifier(
  binding: ResolvedKeybindingRule,
  composerRequiresModifier: boolean,
): KeybindingShortcut {
  const { shortcut } = binding;
  // Resolve persisted Mod+Enter against send preference without rewriting saved shortcuts.
  if (
    composerRequiresModifier &&
    (binding.command === "composer.sendAlternate" ||
      binding.command === "composer.sendBackground" ||
      binding.command === "composer.sendAndNextThread") &&
    shortcut.key === "enter" &&
    shortcut.modKey &&
    !shortcut.metaKey &&
    !shortcut.ctrlKey &&
    !shortcut.altKey &&
    !shortcut.shiftKey
  ) {
    return { ...shortcut, shiftKey: true };
  }
  return shortcut;
}

function sameWhenAst(
  left: KeybindingWhenNode | undefined,
  right: KeybindingWhenNode | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.type !== right.type) return false;
  switch (left.type) {
    case "identifier":
      return right.type === "identifier" && left.name === right.name;
    case "not":
      return right.type === "not" && sameWhenAst(left.node, right.node);
    case "and":
      return (
        right.type === "and" &&
        sameWhenAst(left.left, right.left) &&
        sameWhenAst(left.right, right.right)
      );
    case "or":
      return (
        right.type === "or" &&
        sameWhenAst(left.left, right.left) &&
        sameWhenAst(left.right, right.right)
      );
  }
}

function sameResolvedKeybindingRule(
  left: ResolvedKeybindingRule,
  right: ResolvedKeybindingRule,
): boolean {
  return (
    left.command === right.command &&
    left.shortcut.key === right.shortcut.key &&
    left.shortcut.metaKey === right.shortcut.metaKey &&
    left.shortcut.ctrlKey === right.shortcut.ctrlKey &&
    left.shortcut.shiftKey === right.shortcut.shiftKey &&
    left.shortcut.altKey === right.shortcut.altKey &&
    left.shortcut.modKey === right.shortcut.modKey &&
    sameWhenAst(left.whenAst, right.whenAst)
  );
}

function sameResolvedKeybindingList(
  left: ReadonlyArray<ResolvedKeybindingRule>,
  right: ReadonlyArray<ResolvedKeybindingRule>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (!sameResolvedKeybindingRule(left[index]!, right[index]!)) return false;
  }
  return true;
}

function groupByCommand(
  bindings: ReadonlyArray<ResolvedKeybindingRule>,
): Map<string, Array<ResolvedKeybindingRule>> {
  const grouped = new Map<string, Array<ResolvedKeybindingRule>>();
  for (const binding of bindings) {
    const entries = grouped.get(binding.command);
    if (entries) {
      entries.push(binding);
    } else {
      grouped.set(binding.command, [binding]);
    }
  }
  return grouped;
}

// Group by modifiers only: resolveEventKeys can match one event to distinct key strings (e.g. "ü"/"[", "!"/"1").
function shortcutModifierKey(shortcut: KeybindingShortcut, isMac: boolean): string {
  const meta = shortcut.metaKey || (isMac && shortcut.modKey);
  const ctrl = shortcut.ctrlKey || (!isMac && shortcut.modKey);
  return `${meta ? 1 : 0}|${ctrl ? 1 : 0}|${shortcut.shiftKey ? 1 : 0}|${shortcut.altKey ? 1 : 0}`;
}

function groupByShortcutModifiers(
  bindings: ReadonlyArray<ResolvedKeybindingRule>,
  isMac: boolean,
  composerRequiresModifier: boolean,
): Map<string, Array<ResolvedKeybindingRule>> {
  const grouped = new Map<string, Array<ResolvedKeybindingRule>>();
  for (const binding of bindings) {
    const modifiers = shortcutModifierKey(
      resolveShortcutForComposerModifier(binding, composerRequiresModifier),
      isMac,
    );
    const entries = grouped.get(modifiers);
    if (entries) {
      entries.push(binding);
    } else {
      grouped.set(modifiers, [binding]);
    }
  }
  return grouped;
}

function sameGroupedRules(
  left: ReadonlyMap<string, ReadonlyArray<ResolvedKeybindingRule>>,
  right: ReadonlyMap<string, ReadonlyArray<ResolvedKeybindingRule>>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, leftEntries] of left) {
    const rightEntries = right.get(key);
    if (rightEntries === undefined || !sameResolvedKeybindingList(leftEntries, rightEntries)) {
      return false;
    }
  }
  return true;
}

const DEFAULT_KEYBINDINGS_BY_COMMAND: ReadonlyMap<
  string,
  ReadonlyArray<ResolvedKeybindingRule>
> = groupByCommand(DEFAULT_RESOLVED_KEYBINDINGS);

export function mergeWithDefaultKeybindings(
  custom: ResolvedKeybindingsConfig,
): ResolvedKeybindingsConfig {
  // Older servers still send saved defaults that would shadow the client replacements.
  custom = custom.filter(
    (binding) =>
      !retiredResolvedKeybindings.some((retired) => sameResolvedKeybindingRule(binding, retired)),
  );
  if (custom.length === 0) {
    return [...DEFAULT_RESOLVED_KEYBINDINGS];
  }

  const overriddenCommands = new Set(custom.map((binding) => binding.command));
  const retainedDefaults = DEFAULT_RESOLVED_KEYBINDINGS.filter(
    (binding) => !overriddenCommands.has(binding.command),
  );
  const merged = [...retainedDefaults, ...custom];

  if (merged.length <= MAX_KEYBINDINGS_COUNT) {
    return merged;
  }

  return merged.slice(-MAX_KEYBINDINGS_COUNT);
}

/**
 * Strips commands whose resolved rules match `DEFAULT_RESOLVED_KEYBINDINGS` so wire payloads
 * carry only overrides; falls back to `resolved` if re-merging would alter shortcut precedence.
 */
export function extractKeybindingOverrides(
  resolved: ResolvedKeybindingsConfig,
): ResolvedKeybindingsConfig {
  const resolvedByCommand = groupByCommand(resolved);
  const overriddenCommands = new Set<string>();
  for (const [command, bindings] of resolvedByCommand) {
    const defaults = DEFAULT_KEYBINDINGS_BY_COMMAND.get(command);
    if (defaults === undefined || !sameResolvedKeybindingList(bindings, defaults)) {
      overriddenCommands.add(command);
    }
  }
  if (overriddenCommands.size === 0 && resolved.length === DEFAULT_RESOLVED_KEYBINDINGS.length) {
    if (sameResolvedKeybindingList(resolved, DEFAULT_RESOLVED_KEYBINDINGS)) {
      return [];
    }
  }
  const overrides = resolved.filter((binding) => overriddenCommands.has(binding.command));
  if (overrides.length >= resolved.length) {
    return resolved;
  }
  const merged = mergeWithDefaultKeybindings(overrides);
  if (
    merged.length === resolved.length &&
    sameGroupedRules(groupByCommand(merged), resolvedByCommand) &&
    sameGroupedRules(
      groupByShortcutModifiers(merged, true, false),
      groupByShortcutModifiers(resolved, true, false),
    ) &&
    sameGroupedRules(
      groupByShortcutModifiers(merged, true, true),
      groupByShortcutModifiers(resolved, true, true),
    ) &&
    sameGroupedRules(
      groupByShortcutModifiers(merged, false, false),
      groupByShortcutModifiers(resolved, false, false),
    ) &&
    sameGroupedRules(
      groupByShortcutModifiers(merged, false, true),
      groupByShortcutModifiers(resolved, false, true),
    )
  ) {
    return overrides;
  }
  return resolved;
}
