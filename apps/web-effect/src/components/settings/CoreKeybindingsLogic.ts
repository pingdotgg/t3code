import {
  STATIC_KEYBINDING_COMMANDS,
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";
import { type ClientSettings } from "@t3tools/contracts/settings";
import { type ServerRemoveKeybindingInput } from "@t3tools/contracts/server";
import { mSource, msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  duplicateSymbolLetterKey,
  isMacPlatform,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
  resolveShortcutForComposerModifier,
  shortcutKeyFromEvent,
  type ShortcutEventLike,
  US_SHIFTED_TO_UNSHIFTED_KEYS,
} from "@t3tools/shared/keybindings";
import {
  createKeybindingShortcutMatcher,
  ctrlShiftPunctuationKey,
  normalizeEventKey,
} from "@t3tools/shared/keybindingMatching";
import { getKeyboardLayoutMap } from "@t3tools/shared/keyboardLayout";
import { foldSearchText } from "@t3tools/shared/path";

// Ported from apps/web/src/components/settings/KeybindingsSettings.logic.ts and keybindings.ts.

export type KeybindingSource = "Default" | "Custom" | "Project";

export interface KeybindingRow {
  readonly id: string;
  readonly command: KeybindingCommand;
  readonly key: string;
  readonly when: string;
  readonly source: KeybindingSource;
  readonly isUnassigned: boolean;
  readonly defaultKey: string | null;
  readonly defaultWhen: string;
  /** Null for a command that has no shortcut at all. */
  readonly binding: ResolvedKeybindingRule | null;
  readonly conflicts: ReadonlyArray<string>;
}

export interface KeybindingGroup {
  readonly id: string;
  readonly title: Marked;
  readonly rows: ReadonlyArray<KeybindingRow>;
}

export function currentPlatform(): string {
  return typeof navigator === "undefined" ? "" : navigator.platform;
}

function shortcutToKeybindingParts(shortcut: KeybindingShortcut): ReadonlyArray<string> {
  const parts: string[] = [];
  if (shortcut.modKey) parts.push("mod");
  if (shortcut.metaKey) parts.push("meta");
  if (shortcut.ctrlKey) parts.push("ctrl");
  if (shortcut.altKey) parts.push("alt");
  if (shortcut.shiftKey) parts.push("shift");
  parts.push(shortcut.key === " " ? "space" : shortcut.key === "escape" ? "esc" : shortcut.key);
  return parts;
}

export function shortcutToKeybindingInput(shortcut: KeybindingShortcut): string {
  return shortcutToKeybindingParts(shortcut).join("+");
}

function wrapWhenExpression(node: KeybindingWhenNode): string {
  if (node.type === "identifier" || node.type === "not") return whenAstToExpression(node);
  return `(${whenAstToExpression(node)})`;
}

export function whenAstToExpression(node: KeybindingWhenNode | undefined): string {
  if (!node) return "";
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!${wrapWhenExpression(node.node)}`;
    case "and":
      return `${wrapWhenExpression(node.left)} && ${wrapWhenExpression(node.right)}`;
    case "or":
      return `${wrapWhenExpression(node.left)} || ${wrapWhenExpression(node.right)}`;
  }
}

/** Null when the draft parses; otherwise the `msg()` to show under the field. */
export function whenExpressionError(expression: string): string | null {
  const trimmed = expression.trim();
  if (trimmed.length === 0) return null;
  return parseKeybindingWhenExpression(trimmed)
    ? null
    : msg("Use variables with !, &&, ||, and parentheses.");
}

const CORE_WHEN_VARIABLES = [
  "terminalFocus",
  "terminalOpen",
  "previewOpen",
  "composerEmpty",
  "isWeb",
  "isDesktop",
  "true",
  "false",
];

function collectWhenIdentifiers(node: KeybindingWhenNode | undefined, into: Set<string>): void {
  if (!node) return;
  switch (node.type) {
    case "identifier":
      into.add(node.name);
      return;
    case "not":
      collectWhenIdentifiers(node.node, into);
      return;
    case "and":
    case "or":
      collectWhenIdentifiers(node.left, into);
      collectWhenIdentifiers(node.right, into);
      return;
  }
}

const KNOWN_WHEN_VARIABLES = new Set<string>(CORE_WHEN_VARIABLES);
for (const binding of DEFAULT_RESOLVED_KEYBINDINGS) {
  collectWhenIdentifiers(binding.whenAst, KNOWN_WHEN_VARIABLES);
}

export function unknownWhenVariables(expression: string): ReadonlyArray<string> {
  const ast = expression.trim() ? parseKeybindingWhenExpression(expression.trim()) : null;
  if (!ast) return [];
  const identifiers = new Set<string>();
  collectWhenIdentifiers(ast, identifiers);
  return [...identifiers].filter((identifier) => !KNOWN_WHEN_VARIABLES.has(identifier)).toSorted();
}

export function shortcutConflictKey(shortcut: KeybindingShortcut, platform: string): string {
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

function formatShortcutKeyLabel(key: string): string {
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

/** The keys of a shortcut as the keyboard shows them, one entry per key cap. */
export function shortcutKeyCaps(shortcut: KeybindingShortcut, platform: string): string[] {
  const useMetaForMod = isMacPlatform(platform);
  const showMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const showCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  const keyLabel = formatShortcutKeyLabel(shortcut.key);
  if (useMetaForMod) {
    return [
      ...(showCtrl ? ["⌃"] : []),
      ...(shortcut.altKey ? ["⌥"] : []),
      ...(shortcut.shiftKey ? ["⇧"] : []),
      ...(showMeta ? ["⌘"] : []),
      keyLabel,
    ];
  }
  return [
    ...(showCtrl ? ["Ctrl"] : []),
    ...(shortcut.altKey ? ["Alt"] : []),
    ...(shortcut.shiftKey ? ["Shift"] : []),
    ...(showMeta ? ["Meta"] : []),
    keyLabel,
  ];
}

export function formatShortcutLabel(shortcut: KeybindingShortcut, platform: string): string {
  const caps = shortcutKeyCaps(shortcut, platform);
  return isMacPlatform(platform) ? caps.join("") : caps.join("+");
}

const COMMAND_LABELS: Partial<Record<string, string>> = {
  "workspace.focusNext": msg("Focus Next Workspace Area"),
  "workspace.focusPrevious": msg("Focus Previous Workspace Area"),
  "composer.sendAlternate": msg("Composer: Opposite Queue or Steer Action"),
  "composer.sendBackground": msg("Composer: Start in Background"),
  "composer.sendAndNewThread": msg("Composer: Send and Start New Thread"),
  "composer.sendAndNextThread": msg("Composer: Send and Go to Next Thread"),
  "composer.dictation": msg("Composer: Start or Finish Dictation"),
  "thread.steerQueuedMessage": msg("Queue: Send First Queued Message"),
  "thread.editQueuedMessage": msg("Queue: Edit Last Queued Message"),
  "thread.copyReference": msg("Copy Link: Right Panel or Thread"),
  "sidebar.toggle": msg("Sidebar: Toggle"),
  "navigation.back": msg("Navigation: Back"),
  "navigation.forward": msg("Navigation: Forward"),
  "terminal.toggle": msg("Terminal: Toggle"),
  "terminal.split": msg("Terminal: Split"),
  "terminal.splitVertical": msg("Terminal: Split Vertical"),
  "terminal.new": msg("Terminal: New"),
  "terminal.close": msg("Terminal: Close"),
  "rightPanel.toggle": msg("Right Panel: Toggle"),
  "rightPanel.new": msg("Right Panel: New"),
  "threadPanel.toggle": msg("Thread Panel: Toggle"),
  "rightPanel.toggleMaximized": msg("Right Panel: Toggle Maximized"),
  "rightPanel.close": msg("Right Panel: Close"),
  "pullRequest.copyNumber": msg("Pull Request: Copy Number"),
  "diff.toggle": msg("Diff: Toggle"),
  "preview.toggle": msg("Preview: Toggle"),
  "preview.refresh": msg("Preview: Refresh"),
  "preview.zoomIn": msg("Preview: Zoom In"),
  "preview.zoomOut": msg("Preview: Zoom Out"),
  "preview.resetZoom": msg("Preview: Reset Zoom"),
  "commandPalette.toggle": msg("Command Palette: Toggle"),
  "filePicker.toggle": msg("File Picker: Toggle"),
  "projectSearch.toggle": msg("Project Search: Toggle"),
  "usage.open": msg("Usage: Toggle"),
  "theme.select": msg("Theme: Select"),
  "appearance.cycle": msg("Appearance: Cycle"),
  "themeEditor.toggle": msg("Theme Editor: Toggle"),
  "composer.stash": msg("Composer: Stash"),
  "composer.host": msg("Composer: Host"),
  "composer.cycleHost": msg("Composer: Cycle Host"),
  "composer.effort": msg("Composer: Effort"),
  "composer.increaseEffort": msg("Composer: Increase Effort"),
  "composer.decreaseEffort": msg("Composer: Decrease Effort"),
  "composer.mode": msg("Composer: Mode"),
  "composer.workspace": msg("Composer: Workspace"),
  "composer.previousWorktree": msg("Composer: Previous Worktree"),
  "composer.branch": msg("Composer: Branch"),
  "chat.new": msg("Chat: New"),
  "chat.newLocal": msg("Chat: New Local"),
  "chat.newWithoutProject": msg("Chat: New Without Project"),
  "chat.find": msg("Chat: Find"),
  "chat.citeSelection": msg("Chat: Cite Selection"),
  "editor.openFavorite": msg("Editor: Open Favorite"),
  "modelPicker.toggle": msg("Model Picker: Toggle"),
  "modelPicker.previousProvider": msg("Model Picker: Previous Provider"),
  "modelPicker.nextProvider": msg("Model Picker: Next Provider"),
  "thread.stop": msg("Thread: Stop"),
  "thread.previous": msg("Thread: Previous"),
  "thread.next": msg("Thread: Next"),
  "thread.recent.next": msg("Recent Threads: Next"),
  "thread.recent.previous": msg("Recent Threads: Previous"),
  "thread.toggleRead": msg("Thread: Toggle Read/Unread"),
  "thread.settle": msg("Thread: Settle"),
  "thread.pin": msg("Thread: Pin"),
  "thread.regenerateTitle": msg("Thread: Regenerate Title"),
  "thread.undo": msg("Thread: Undo"),
  "usage.cost": msg("Usage: Cost"),
  "usage.tokens": msg("Usage: Tokens"),
  "usage.limits": msg("Usage: Limits"),
  "usage.period.day": msg("Usage: Period: Past 24h"),
  "usage.period.week": msg("Usage: Period: 7 days"),
  "usage.period.month": msg("Usage: Period: 30 days"),
  "usage.period.quarter": msg("Usage: Period: 90 days"),
  "view.reopenClosed": msg("Reopen Closed Tab"),
  "preview.focusUrl": msg("Preview: Focus URL"),
  "preview.find": msg("Preview: Find on Page"),
};

function titleCaseCommandSegment(segment: string): string {
  const words: Array<string> = [];
  for (const part of segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[-_\s]+/)) {
    if (part.length > 0) words.push(part.slice(0, 1).toUpperCase() + part.slice(1));
  }
  return words.join(" ");
}

export function commandLabel(command: string, resolve: M = mSource): string {
  const label = COMMAND_LABELS[command];
  if (label) return resolve(label);
  if (command.startsWith("thread.jump.")) {
    return resolve(msg`Thread: Jump: ${{ n: command.slice("thread.jump.".length) }}`);
  }
  if (command.startsWith("modelPicker.jump.")) {
    return resolve(msg`Model Picker: Jump: ${{ n: command.slice("modelPicker.jump.".length) }}`);
  }
  if (command.startsWith("script.") && command.endsWith(".run")) {
    return resolve(
      msg`Run Script: ${{ name: titleCaseCommandSegment(command.slice("script.".length, -".run".length)) }}`,
    );
  }
  return command.split(".").map(titleCaseCommandSegment).join(": ");
}

const USAGE_COMMAND_ORDER = [
  "usage.open",
  "usage.cost",
  "usage.tokens",
  "usage.limits",
  "usage.period.day",
  "usage.period.week",
  "usage.period.month",
  "usage.period.quarter",
];
const usageRank = new Map(USAGE_COMMAND_ORDER.map((command, index) => [command, index]));

function compareCommands(
  left: string,
  right: string,
  key: (command: string) => string = (command) => command,
): number {
  const leftRank = usageRank.get(left);
  const rightRank = usageRank.get(right);
  if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
  const first = USAGE_COMMAND_ORDER[1]!;
  return key(leftRank === undefined ? left : first).localeCompare(
    key(rightRank === undefined ? right : first),
  );
}

function sameBinding(left: ResolvedKeybindingRule, right: ResolvedKeybindingRule): boolean {
  return (
    left.command === right.command &&
    shortcutToKeybindingInput(left.shortcut) === shortcutToKeybindingInput(right.shortcut) &&
    whenAstToExpression(left.whenAst) === whenAstToExpression(right.whenAst)
  );
}

function sourceForBinding(binding: ResolvedKeybindingRule): KeybindingSource {
  if (String(binding.command).startsWith("script.")) return "Project";
  return DEFAULT_RESOLVED_KEYBINDINGS.some((entry) => sameBinding(entry, binding))
    ? "Default"
    : "Custom";
}

function defaultBindingForBinding(
  binding: ResolvedKeybindingRule,
  keybindings: ResolvedKeybindingsConfig,
): ResolvedKeybindingRule | undefined {
  const bindingKey = shortcutToKeybindingInput(binding.shortcut);
  const bindingWhen = whenAstToExpression(binding.whenAst);
  const isBound = (entry: ResolvedKeybindingRule) =>
    keybindings.some(
      (other) =>
        other.command === entry.command &&
        shortcutToKeybindingInput(other.shortcut) === shortcutToKeybindingInput(entry.shortcut) &&
        [whenAstToExpression(entry.whenAst), "false"].includes(whenAstToExpression(other.whenAst)),
    );
  const findDefault = (matches: (entry: ResolvedKeybindingRule) => boolean) =>
    DEFAULT_RESOLVED_KEYBINDINGS.find((entry) => matches(entry) && !isBound(entry)) ??
    DEFAULT_RESOLVED_KEYBINDINGS.find(matches);
  return (
    DEFAULT_RESOLVED_KEYBINDINGS.find((entry) => sameBinding(entry, binding)) ??
    (bindingWhen === "false"
      ? DEFAULT_RESOLVED_KEYBINDINGS.find(
          (entry) =>
            entry.command === binding.command &&
            shortcutToKeybindingInput(entry.shortcut) === bindingKey,
        )
      : undefined) ??
    findDefault(
      (entry) =>
        entry.command === binding.command && whenAstToExpression(entry.whenAst) === bindingWhen,
    ) ??
    findDefault((entry) => entry.command === binding.command)
  );
}

function conflictsWithWhen(leftWhen: string, rightWhen: string): boolean {
  if (leftWhen === "false" || rightWhen === "false") return false;
  return leftWhen.length === 0 || rightWhen.length === 0 || leftWhen === rightWhen;
}

export function keybindingRowId(command: string, key: string, when: string): string {
  return `${command}\u0000${key}\u0000${when}`;
}

export function keybindingConflictLabels(
  rows: ReadonlyArray<KeybindingRow>,
  input: { readonly rowId: string; readonly key: string; readonly when: string },
  platform: string,
  resolve: M = mSource,
): ReadonlyArray<string> {
  if (input.key.trim().length === 0) return [];
  const shortcut = parseKeybindingShortcut(input.key);
  if (!shortcut) return [];
  const conflictKey = shortcutConflictKey(shortcut, platform);
  const conflicts = new Set<string>();
  for (const candidate of rows) {
    if (
      candidate.id !== input.rowId &&
      candidate.binding &&
      shortcutConflictKey(candidate.binding.shortcut, platform) === conflictKey &&
      conflictsWithWhen(candidate.when, input.when)
    ) {
      conflicts.add(commandLabel(candidate.command, resolve));
    }
  }
  return [...conflicts].toSorted();
}

export function buildKeybindingRows(
  keybindings: ResolvedKeybindingsConfig,
  platform: string,
  resolve: M = mSource,
): ReadonlyArray<KeybindingRow> {
  const rowsById = new Map<string, KeybindingRow>();
  for (const binding of keybindings) {
    const defaultBinding = defaultBindingForBinding(binding, keybindings);
    const key = shortcutToKeybindingInput(binding.shortcut);
    const when = whenAstToExpression(binding.whenAst);
    const id = keybindingRowId(binding.command, key, when);
    rowsById.set(id, {
      id,
      command: binding.command,
      key,
      when,
      source: sourceForBinding(binding),
      isUnassigned:
        when === "false" &&
        defaultBinding !== undefined &&
        key === shortcutToKeybindingInput(defaultBinding.shortcut),
      defaultKey: defaultBinding ? shortcutToKeybindingInput(defaultBinding.shortcut) : null,
      defaultWhen: whenAstToExpression(defaultBinding?.whenAst),
      binding,
      conflicts: [],
    });
  }
  // List commands with no shortcut so search finds them and they can be assigned in place.
  const boundCommands = new Set(keybindings.map((binding) => binding.command));
  for (const command of STATIC_KEYBINDING_COMMANDS) {
    if (boundCommands.has(command)) continue;
    const id = keybindingRowId(command, "", "");
    rowsById.set(id, {
      id,
      command,
      key: "",
      when: "",
      source: "Default",
      isUnassigned: true,
      defaultKey: null,
      defaultWhen: "",
      binding: null,
      conflicts: [],
    });
  }
  const rows = [...rowsById.values()];
  return rows
    .map((row) => {
      const conflicts = keybindingConflictLabels(
        rows,
        { rowId: row.id, key: row.key, when: row.when },
        platform,
        resolve,
      );
      return conflicts.length > 0 ? { ...row, conflicts } : row;
    })
    .toSorted(
      (left, right) =>
        compareCommands(left.command, right.command) || left.key.localeCompare(right.key),
    );
}

const shortcutSearchAliases = new Map([
  ["cmd", "meta"],
  ["command", "meta"],
  ["⌘", "meta"],
  ["control", "ctrl"],
  ["⌃", "ctrl"],
  ["option", "alt"],
  ["⌥", "alt"],
  ["⇧", "shift"],
  ["escape", "esc"],
]);

function shortcutSearchToken(part: string): string {
  const token = foldSearchText(part);
  return shortcutSearchAliases.get(token) ?? token;
}

function shortcutMatchesQuery(
  shortcut: KeybindingShortcut,
  tokens: ReadonlyArray<string>,
  platform: string,
): boolean {
  if (tokens.length === 0) return false;
  const parts = [
    ...shortcutToKeybindingParts(shortcut),
    ...shortcutKeyCaps(shortcut, platform),
  ].map(shortcutSearchToken);
  return tokens.every((token) => parts.includes(token));
}

export function filterKeybindingRows(
  rows: ReadonlyArray<KeybindingRow>,
  query: string,
  resolve: M = mSource,
  platform: string = currentPlatform(),
): ReadonlyArray<KeybindingRow> {
  const textQuery = foldSearchText(query.trim());
  if (textQuery.length === 0) return rows;
  if (textQuery === "+") {
    return rows.filter((row) => !row.isUnassigned && row.binding?.shortcut.key === "+");
  }
  const matches = (text: string) => foldSearchText(text).includes(textQuery);
  const matchesUnassigned = matches(
    resolve(msg({ context: "keyboard shortcut with no key assigned" })`Unassigned`),
  );
  const matchesAlways = matches(resolve(msg("Always")));
  const shortcutTokens = textQuery
    .replace(/[⌘⌃⌥⇧]/g, " $& ")
    .split(/[+\s]+/)
    .filter(Boolean)
    .map(shortcutSearchToken);
  // A leading +, a doubled separator (cmd++), or a trailing + in ⌘+ denotes the key itself.
  if (/^\+|\+\s*\+|[⌘⌃⌥⇧]\s*\+$/.test(textQuery)) shortcutTokens.push("+");
  return rows.filter(
    (row) =>
      matches(row.command) ||
      matches(commandLabel(row.command, resolve)) ||
      // An unassigned row hides its old shortcut and condition, so neither may match.
      (row.isUnassigned
        ? matchesUnassigned
        : matches(row.key) ||
          matches(row.when) ||
          (!row.when && matchesAlways) ||
          (row.binding !== null &&
            (matches(formatShortcutLabel(row.binding.shortcut, platform)) ||
              shortcutMatchesQuery(row.binding.shortcut, shortcutTokens, platform)))) ||
      matches(row.source) ||
      (row.source !== "Default" && matches(resolve(KEYBINDING_SOURCE_LABELS[row.source]))),
  );
}

// Queries often omit accents and labels can arrive decomposed, so "creer" and "cre\u0301er" match "Créer".
function matchesSearchQuery(text: string, query: string): boolean {
  return foldSearchText(text).includes(foldSearchText(query.trim()));
}

export const commandMatchesQuery = (command: string, query: string, resolve: M = mSource) =>
  matchesSearchQuery(`${command} ${commandLabel(command, resolve)}`, query);

export const KEYBINDING_SOURCE_LABELS = {
  Custom: msg({ context: "keybinding source badge" })`Custom`,
  Project: msg({ context: "keybinding source badge" })`Project`,
};

const KEYBINDING_GROUPS = [
  {
    id: "navigation",
    title: msg("Navigation"),
    prefixes: [
      "navigation",
      "sidebar",
      "rightPanel",
      "commandPalette",
      "filePicker",
      "projectSearch",
      "editor",
    ],
  },
  { id: "threads", title: msg("Threads"), prefixes: ["thread", "chat", "pullRequest"] },
  { id: "composer", title: msg("Composer"), prefixes: ["composer", "modelPicker"] },
  { id: "terminal", title: msg("Terminal"), prefixes: ["terminal"] },
  { id: "preview", title: msg("Preview & diff"), prefixes: ["preview", "diff"] },
  { id: "appearance", title: msg("Appearance"), prefixes: ["theme", "appearance", "themeEditor"] },
  { id: "scripts", title: msg("Project scripts"), prefixes: ["script"] },
];
const OTHER_KEYBINDING_GROUP = {
  id: "other",
  title: msg({ context: "keybinding group" })`Other`,
  prefixes: [],
};

export function groupKeybindingRows(
  rows: ReadonlyArray<KeybindingRow>,
): ReadonlyArray<KeybindingGroup> {
  const byGroup = new Map<string, Array<KeybindingRow>>();
  for (const row of rows) {
    const prefix = String(row.command).split(".")[0] ?? "";
    const group =
      KEYBINDING_GROUPS.find((candidate) => candidate.prefixes.includes(prefix)) ??
      OTHER_KEYBINDING_GROUP;
    const bucket = byGroup.get(group.id);
    if (bucket) bucket.push(row);
    else byGroup.set(group.id, [row]);
  }
  return [...KEYBINDING_GROUPS, OTHER_KEYBINDING_GROUP].flatMap((group) => {
    const groupRows = byGroup.get(group.id);
    return groupRows ? [{ id: group.id, title: group.title, rows: groupRows }] : [];
  });
}

export function keybindingCommandOptions(
  keybindings: ResolvedKeybindingsConfig,
  resolve: M = mSource,
): ReadonlyArray<KeybindingCommand> {
  const commands = new Set<KeybindingCommand>(STATIC_KEYBINDING_COMMANDS);
  for (const binding of keybindings) commands.add(binding.command);
  const labels = new Map<string, string>();
  const label = (command: string) => {
    const cached = labels.get(command);
    if (cached !== undefined) return cached;
    const text = commandLabel(command, resolve);
    labels.set(command, text);
    return text;
  };
  return [...commands].toSorted((left, right) => compareCommands(left, right, label));
}

export interface CommandShortcut {
  readonly id: string;
  readonly label: string;
  readonly when: string;
}

/**
 * apps/web's row `previewLabels` by command: each binding's shortcut unless a later binding of
 * the same keys, with no condition or the same one, shadows it, for the user's send shortcut.
 */
export function keybindingCommandShortcuts(
  keybindings: ResolvedKeybindingsConfig,
  platform: string,
  sendShortcut: ClientSettings["sendShortcut"] = "enter",
): ReadonlyMap<KeybindingCommand, ReadonlyArray<CommandShortcut>> {
  // Multiline sending can use either shortcut; settings have no active composer prompt.
  const modifierModes =
    sendShortcut === "mod-enter-multiline" ? [false, true] : [sendShortcut === "mod-enter"];
  const labels = keybindings.map(() => new Set<string>());
  for (const composerRequiresModifier of modifierModes) {
    const later = new Set<string>();
    for (let index = keybindings.length - 1; index >= 0; index--) {
      const binding = keybindings[index]!;
      const when = whenAstToExpression(binding.whenAst);
      if (when === "false") continue;
      const shortcut = resolveShortcutForComposerModifier(binding, composerRequiresModifier);
      const key = shortcutConflictKey(shortcut, platform);
      const condition = `${key}:${when === "true" ? "" : when}`;
      if (!later.has(`${key}:`) && !later.has(condition)) {
        labels[index]!.add(formatShortcutLabel(shortcut, platform));
      }
      later.add(condition);
    }
  }
  const rows = new Map<string, { command: KeybindingCommand; when: string; labels: Set<string> }>();
  for (const [index, binding] of keybindings.entries()) {
    const when = whenAstToExpression(binding.whenAst);
    const id = keybindingRowId(binding.command, shortcutToKeybindingInput(binding.shortcut), when);
    rows.set(id, { command: binding.command, when, labels: labels[index]! });
  }
  const byCommand = new Map<KeybindingCommand, CommandShortcut[]>();
  for (const [id, row] of rows) {
    for (const label of row.labels) {
      const shortcuts = byCommand.get(row.command) ?? [];
      shortcuts.push({ id: `${id}:${label}`, label, when: row.when });
      byCommand.set(row.command, shortcuts);
    }
  }
  return byCommand;
}

export function rowKeybindingTarget(row: {
  readonly command: KeybindingCommand;
  readonly key: string;
  readonly when: string;
}): ServerRemoveKeybindingInput {
  return {
    command: row.command,
    key: row.key,
    ...(row.when.trim().length > 0 ? { when: row.when } : {}),
  };
}

const MODIFIER_KEYS = new Set(["meta", "control", "ctrl", "shift", "alt", "option", "os"]);
const NAMED_KEYS = new Set([
  "enter",
  "tab",
  "backspace",
  "delete",
  "home",
  "end",
  "insert",
  "pageup",
  "pagedown",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
]);

/** apps/web's `shortcutKeyFromEvent`: the layout map recovers a letter Option turned into a glyph. */
function shortcutKeyFromPress(event: ShortcutEventLike, platform: string): string {
  const layoutMap = getKeyboardLayoutMap();
  return (
    duplicateSymbolLetterKey(event, layoutMap) ??
    shortcutKeyFromEvent(event, isMacPlatform(platform) && event.altKey ? layoutMap : undefined)
  );
}

function recordedLayoutShortcutKey(event: ShortcutEventLike, platform: string): string {
  const letterKey = duplicateSymbolLetterKey(event, getKeyboardLayoutMap());
  if (letterKey) return letterKey;
  const physicalKey = shortcutKeyFromPress(event, platform);
  // AZERTY's Shift+Comma types "."; Dvorak's Ctrl+Shift+W/E type "<" and ">".
  const layoutKey = ctrlShiftPunctuationKey(event) ?? normalizeEventKey(event.key);
  if (layoutKey.length !== 1 || (event.altKey && isMacPlatform(platform))) return physicalKey;
  // A non-Latin letter (Cyrillic, Greek, ...) stops matching once the user switches to a Latin layout.
  if (/^\p{L}$/u.test(layoutKey) && !/\p{Script=Latin}/u.test(layoutKey)) {
    return /^Key[A-Z]$/.test(event.code ?? "")
      ? (event.code ?? "").slice(3).toLowerCase()
      : physicalKey;
  }
  if (event.altKey) return physicalKey;
  // Normalize only US shifted glyphs at their US position.
  const unshiftedKey = event.shiftKey ? US_SHIFTED_TO_UNSHIFTED_KEYS.get(layoutKey) : undefined;
  return unshiftedKey === physicalKey ? physicalKey : layoutKey;
}

/**
 * The keybinding string a key press records, or null for a bare modifier. `layoutCharacter`
 * records the character the layout types, as apps/web's keybinding and script recorders do.
 */
export function keybindingFromKeyPress(
  press: {
    readonly key: string;
    readonly code?: string | undefined;
    readonly meta: boolean;
    readonly ctrl: boolean;
    readonly alt: boolean;
    readonly shift: boolean;
    readonly altGraph?: boolean | undefined;
  },
  platform: string,
  options?: { readonly layoutCharacter?: boolean },
): string | null {
  const event: ShortcutEventLike = {
    key: press.key,
    code: press.code ?? "",
    metaKey: press.meta,
    ctrlKey: press.ctrl,
    altKey: press.alt,
    shiftKey: press.shift,
    getModifierState: (modifier) => modifier === "AltGraph" && press.altGraph === true,
  };
  // AltGr text can look like a plain letter or Ctrl+Alt chord that will never match this press.
  if (createKeybindingShortcutMatcher(event, platform).keys.size === 0) return null;
  const key = options?.layoutCharacter
    ? recordedLayoutShortcutKey(event, platform)
    : shortcutKeyFromPress(event, platform);
  // A dead letter key (US Mac Option+E) records its letter.
  const deadLetter =
    key === "dead" && (press.alt || press.meta || press.ctrl)
      ? event.code?.match(/^Key([A-Z])$/)?.[1]
      : undefined;
  const normalized = (deadLetter ?? key).toLowerCase();
  if (MODIFIER_KEYS.has(normalized)) return null;
  const token =
    normalized === " "
      ? "space"
      : normalized === "escape"
        ? "esc"
        : normalized.length === 1 || /^f\d{1,2}$/.test(normalized) || NAMED_KEYS.has(normalized)
          ? normalized
          : null;
  if (!token) return null;
  const parts: string[] = [];
  if (isMacPlatform(platform)) {
    if (press.meta) parts.push("mod");
    if (press.ctrl) parts.push("ctrl");
  } else {
    if (press.ctrl) parts.push("mod");
    if (press.meta) parts.push("meta");
  }
  if (press.alt) parts.push("alt");
  if (press.shift) parts.push("shift");
  parts.push(token);
  return parts.join("+");
}

export type WhenOperator = "and" | "or";

/** A group's operands: the chain of `operator` nodes flattened, as the builder lists them. */
export function flattenWhenChildren(
  node: KeybindingWhenNode,
  operator: WhenOperator,
): ReadonlyArray<KeybindingWhenNode> {
  if (node.type !== operator) return [node];
  return [
    ...flattenWhenChildren(node.left, operator),
    ...flattenWhenChildren(node.right, operator),
  ];
}

export function buildWhenExpressionGroup(
  children: ReadonlyArray<KeybindingWhenNode>,
  operator: WhenOperator,
): KeybindingWhenNode | undefined {
  const [first, ...rest] = children;
  if (first === undefined) return undefined;
  return rest.reduce<KeybindingWhenNode>((left, right) => ({ type: operator, left, right }), first);
}

/** A plain condition: a variable, maybe negated. Null for a group. */
export function whenConditionParts(
  node: KeybindingWhenNode,
): { readonly identifier: string; readonly negated: boolean } | null {
  if (node.type === "identifier") return { identifier: node.name, negated: false };
  if (node.type === "not" && node.node.type === "identifier") {
    return { identifier: node.node.name, negated: true };
  }
  return null;
}

export function whenCondition(identifier: string, negated: boolean): KeybindingWhenNode {
  const node: KeybindingWhenNode = { type: "identifier", name: identifier };
  return negated ? { type: "not", node } : node;
}

export function defaultWhenCondition(): KeybindingWhenNode {
  return whenCondition(whenVariableOptions()[0] ?? "terminalFocus", false);
}

export function defaultWhenGroup(operator: WhenOperator): KeybindingWhenNode {
  return {
    type: operator,
    left: defaultWhenCondition(),
    right: { type: "not", node: defaultWhenCondition() },
  };
}

/** The `msg()` for a node's remove button, as apps/web labels it. */
export function whenNodeRemoveLabel(node: KeybindingWhenNode, depth: number): string {
  if (depth === 0) return msg("Clear all conditions");
  return whenConditionParts(node)
    ? msg("Remove condition")
    : msg("Remove group and its conditions");
}

/** The parsed when draft; undefined for an empty one, null when it doesn't parse. */
export function parseWhenDraft(expression: string): KeybindingWhenNode | undefined | null {
  const trimmed = expression.trim();
  if (trimmed.length === 0) return undefined;
  return parseKeybindingWhenExpression(trimmed);
}

export function isKnownWhenVariable(identifier: string): boolean {
  return KNOWN_WHEN_VARIABLES.has(identifier);
}

/** The variables the condition picker offers, core ones first. */
export function whenVariableOptions(): ReadonlyArray<string> {
  return [...KNOWN_WHEN_VARIABLES]
    .filter((name) => name !== "true" && name !== "false")
    .toSorted((left, right) => {
      const leftCore = CORE_WHEN_VARIABLES.indexOf(left);
      const rightCore = CORE_WHEN_VARIABLES.indexOf(right);
      if (leftCore !== -1 || rightCore !== -1) {
        return (
          (leftCore === -1 ? Number.MAX_SAFE_INTEGER : leftCore) -
          (rightCore === -1 ? Number.MAX_SAFE_INTEGER : rightCore)
        );
      }
      return left.localeCompare(right);
    });
}
