import {
  STATIC_KEYBINDING_COMMANDS,
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";
import type { ClientSettings } from "@t3tools/contracts/settings";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  createKeybindingShortcutMatcher,
  ctrlShiftPunctuationKey,
  duplicateSymbolLetterKey,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
  US_SHIFTED_TO_UNSHIFTED_KEYS,
} from "@t3tools/shared/keybindings";
import { foldSearchText } from "@t3tools/shared/path";
import { mSource, msg, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import {
  formatShortcutKeyParts,
  formatShortcutLabel,
  shortcutConflictKey,
  shortcutForContext,
  shortcutKeyFromEvent,
} from "../../keybindings";
import { getKeyboardLayoutMap } from "@t3tools/shared/keyboardLayout";
import { isMacPlatform } from "../../lib/utils";
import { METRIC_OPTIONS, WINDOW_OPTIONS } from "../usage/usageShortcuts";

// Rank every usage command; mixing rank and alphabetical comparisons makes order input-dependent.
const usageCommandOrder = new Map<KeybindingCommand, number>(
  [
    "usage.open" as const,
    ...[...METRIC_OPTIONS, ...WINDOW_OPTIONS].map((option) => option.command),
  ].map((command, index) => [command, index]),
);

const firstUsageCommand = METRIC_OPTIONS[0].command;

function compareCommands(
  left: KeybindingCommand,
  right: KeybindingCommand,
  key: (command: KeybindingCommand) => string,
): number {
  const leftRank = usageCommandOrder.get(left);
  const rightRank = usageCommandOrder.get(right);
  if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
  return key(leftRank === undefined ? left : firstUsageCommand).localeCompare(
    key(rightRank === undefined ? right : firstUsageCommand),
  );
}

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
  readonly previewLabels: ReadonlyArray<string>;
}

export type WhenVariableOption = string;
export type KeybindingCommandOption = KeybindingCommand;

const CORE_WHEN_VARIABLES = [
  "terminalFocus",
  "terminalOpen",
  "previewOpen",
  "composerEmpty",
  "isWeb",
  "isDesktop",
  "true",
  "false",
] as const;

const DEFAULT_WHEN_VARIABLES = new Set<string>(CORE_WHEN_VARIABLES);
for (const binding of DEFAULT_RESOLVED_KEYBINDINGS) {
  collectWhenIdentifiersFromNode(binding.whenAst, DEFAULT_WHEN_VARIABLES);
}

export const DEFAULT_WHEN_VARIABLE =
  [...DEFAULT_WHEN_VARIABLES].find(
    (identifier) => identifier !== "true" && identifier !== "false",
  ) ?? "terminalFocus";
const KNOWN_WHEN_VARIABLES = new Set(DEFAULT_WHEN_VARIABLES);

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

export function whenNodeRemoveLabel(
  node: KeybindingWhenNode,
  depth: number,
  resolve: MessageResolver = mSource,
): string {
  if (depth === 0) return resolve(msg("Clear all conditions"));
  if (node.type === "identifier" || (node.type === "not" && node.node.type === "identifier")) {
    return resolve(msg("Remove condition"));
  }
  return resolve(msg("Remove group and its conditions"));
}

function wrapWhenExpression(node: KeybindingWhenNode): string {
  if (node.type === "identifier" || node.type === "not") return whenAstToExpression(node);
  return `(${whenAstToExpression(node)})`;
}

export function parseWhenExpressionDraft(
  expression: string,
  resolve: MessageResolver = mSource,
): { ok: true; value: KeybindingWhenNode | undefined } | { ok: false; message: string } {
  const trimmed = expression.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };

  const ast = parseKeybindingWhenExpression(trimmed);
  if (!ast) {
    return {
      ok: false,
      message: resolve(msg("Use variables with !, &&, ||, and parentheses.")),
    };
  }

  return { ok: true, value: ast };
}

export const KEYBINDING_SOURCE_LABELS = {
  Custom: msg({ context: "keybinding source badge" })`Changed`,
  Project: msg({ context: "keybinding source badge" })`Project`,
};

/** Each condition as people would say it, when it holds and when it must not. */
const WHEN_WORDS: Readonly<Record<string, readonly [holds: string, not: string]>> = {
  terminalFocus: [msg("in the terminal"), msg("outside the terminal")],
  terminalOpen: [msg("with the terminal open"), msg("with the terminal closed")],
  previewFocus: [msg("in the browser preview"), msg("outside the browser preview")],
  previewOpen: [msg("with the preview open"), msg("with the preview closed")],
  composerFocus: [msg("in the composer"), msg("outside the composer")],
  composerEmpty: [msg("with an empty composer"), msg("with text in the composer")],
  editableFocus: [msg("in a text field"), msg("outside text fields")],
  draftThreadRoute: [msg("in a new thread"), msg("in a thread that has started")],
  turnRunning: [msg("while the agent works"), msg("while the agent is idle")],
  modelPickerOpen: [msg("with the model picker open"), msg("with the model picker closed")],
  rightPanelOpen: [msg("with the side panel open"), msg("with the side panel closed")],
  usagePageOpen: [msg("on the Usage page"), msg("outside the Usage page")],
  isDesktop: [msg("in the desktop app"), msg("in the browser")],
  isWeb: [msg("in the browser"), msg("in the desktop app")],
  isMac: [msg("on a Mac"), msg("on Windows and Linux")],
  true: [msg("anywhere"), msg("never")],
  false: [msg("never"), msg("anywhere")],
};

/** Settles the parts of a condition that this computer already answers. */
function settleWhen(node: KeybindingWhenNode, platform: string): KeybindingWhenNode | boolean {
  switch (node.type) {
    case "identifier":
      if (node.name === "isMac") return isMacPlatform(platform);
      return node.name === "true" ? true : node.name === "false" ? false : node;
    case "not": {
      const inner = settleWhen(node.node, platform);
      return typeof inner === "boolean" ? !inner : { type: "not", node: inner };
    }
    case "and":
    case "or": {
      const left = settleWhen(node.left, platform);
      const right = settleWhen(node.right, platform);
      const decides = node.type === "or";
      if (left === decides || right === decides) return decides;
      if (typeof left === "boolean") return right;
      if (typeof right === "boolean") return left;
      return { type: node.type, left, right };
    }
  }
}

function whenPhrase(node: KeybindingWhenNode, negated: boolean, resolve: MessageResolver): string {
  if (node.type === "not") return whenPhrase(node.node, !negated, resolve);
  if (node.type === "identifier") {
    const words = WHEN_WORDS[node.name];
    if (words) return resolve(words[negated ? 1 : 0]);
    return negated ? resolve(msg`not ${{ condition: node.name }}`) : node.name;
  }
  const left = whenPhrase(node.left, negated, resolve);
  const right = whenPhrase(node.right, negated, resolve);
  return (node.type === "and") === negated
    ? resolve(msg`${{ left }} or ${{ right }}`)
    : resolve(msg`${{ left }}, ${{ right }}`);
}

/** Where a shortcut works, in words, leaving out what is always true on this computer. */
export function whenInWords(
  node: KeybindingWhenNode | undefined,
  resolve: MessageResolver = mSource,
  platform = navigator.platform,
): string {
  const settled = node === undefined ? true : settleWhen(node, platform);
  const phrase =
    typeof settled === "boolean"
      ? resolve(WHEN_WORDS[String(settled)]![0])
      : whenPhrase(settled, false, resolve);
  return phrase.slice(0, 1).toLocaleUpperCase() + phrase.slice(1);
}

export function whenVariableInWords(name: string, resolve: MessageResolver = mSource): string {
  const words = WHEN_WORDS[name];
  return words ? resolve(words[0]) : name;
}

/** A default made for the other platform, such as Ctrl+Shift+C in a Linux terminal. */
export function isForOtherPlatform(row: KeybindingRow, platform = navigator.platform): boolean {
  return (
    row.source === "Default" &&
    row.when !== "false" &&
    row.binding?.whenAst !== undefined &&
    settleWhen(row.binding.whenAst, platform) === false
  );
}

export type KeybindingFilter = "all" | "changed" | "conflicts" | "unassigned";

export function keybindingRowPassesFilter(row: KeybindingRow, filter: KeybindingFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "changed":
      return row.source === "Custom";
    case "conflicts":
      return row.conflicts.length > 0;
    case "unassigned":
      return row.isUnassigned;
  }
}

const JUMP_COMMAND = /^(thread|modelPicker)\.jump\.(\d+)$/;

/** The numbered jump shortcuts share one line until one of them is changed. */
export function foldJumpRows(
  rows: ReadonlyArray<KeybindingRow>,
): ReadonlyArray<KeybindingRow | ReadonlyArray<KeybindingRow>> {
  const folded: Array<KeybindingRow | KeybindingRow[]> = [];
  for (const row of rows) {
    const family = JUMP_COMMAND.exec(row.command)?.[1];
    if (!family || row.source !== "Default" || row.isUnassigned || row.conflicts.length > 0) {
      folded.push(row);
      continue;
    }
    const last = folded.at(-1);
    if (Array.isArray(last) && last[0]?.command.startsWith(`${family}.`)) last.push(row);
    else folded.push([row]);
  }
  return folded.flatMap((entry) => (Array.isArray(entry) && entry.length < 3 ? entry : [entry]));
}

function sourceForBinding(binding: ResolvedKeybindingRule): KeybindingSource {
  if (String(binding.command).startsWith("script.")) {
    const source: KeybindingSource = "Project";
    return source;
  }

  const bindingKey = shortcutToKeybindingInput(binding.shortcut);
  const bindingWhen = whenAstToExpression(binding.whenAst);
  const isDefault = DEFAULT_RESOLVED_KEYBINDINGS.some(
    (entry) =>
      entry.command === binding.command &&
      shortcutToKeybindingInput(entry.shortcut) === bindingKey &&
      whenAstToExpression(entry.whenAst) === bindingWhen,
  );

  const source: KeybindingSource = isDefault ? "Default" : "Custom";
  return source;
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
  // An edited row does not record which default it replaced; a default the command still has,
  // or that is unassigned, cannot be it.
  const findDefault = (matches: (entry: ResolvedKeybindingRule) => boolean) =>
    DEFAULT_RESOLVED_KEYBINDINGS.find((entry) => matches(entry) && !isBound(entry)) ??
    DEFAULT_RESOLVED_KEYBINDINGS.find(matches);

  return (
    DEFAULT_RESOLVED_KEYBINDINGS.find(
      (entry) =>
        entry.command === binding.command &&
        shortcutToKeybindingInput(entry.shortcut) === bindingKey &&
        whenAstToExpression(entry.whenAst) === bindingWhen,
    ) ??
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

function keybindingRowId(command: KeybindingCommand, key: string, when: string): string {
  return `${command}\u0000${key}\u0000${when}`;
}

function conflictsWithWhen(leftWhen: string, rightWhen: string): boolean {
  if (leftWhen === "false" || rightWhen === "false") return false;
  // An empty condition and "true" are both always active.
  const always = (when: string) => when.length === 0 || when === "true";
  return always(leftWhen) || always(rightWhen) || leftWhen === rightWhen;
}

export function keybindingConflictLabels(
  rows: ReadonlyArray<KeybindingRow>,
  input: { readonly rowId: string; readonly key: string; readonly when: string },
  platform = navigator.platform,
  resolve: MessageResolver = mSource,
): ReadonlyArray<string> {
  if (input.key.trim().length === 0) return [];
  const shortcut = parseKeybindingShortcut(input.key);
  if (!shortcut) return [];
  // Compare resolved chords so mod+k and ctrl+k collide where mod is Ctrl.
  const conflictKey = shortcutConflictKey(shortcut, platform);
  const conflicts: Array<string> = [];
  for (const candidate of rows) {
    if (
      candidate.id !== input.rowId &&
      candidate.binding &&
      shortcutConflictKey(candidate.binding.shortcut, platform) === conflictKey &&
      conflictsWithWhen(candidate.when, input.when)
    ) {
      conflicts.push(commandLabel(candidate.command, resolve));
    }
  }
  return [...new Set(conflicts)].toSorted();
}

export interface KeybindingGroup {
  readonly id: string;
  readonly title: string | Msg;
  readonly rows: ReadonlyArray<KeybindingRow>;
}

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
  {
    id: "appearance",
    title: msg("Appearance"),
    prefixes: ["theme", "appearance", "themeEditor"],
  },
  { id: "scripts", title: msg("Project scripts"), prefixes: ["script"] },
] as const;
const OTHER_KEYBINDING_GROUP = {
  id: "other",
  title: msg({ context: "keybinding group" })`Other`,
} as const;

function keybindingGroupFor(command: KeybindingCommand): { id: string; title: string | Msg } {
  const prefix = String(command).split(".")[0] ?? "";
  return (
    KEYBINDING_GROUPS.find((group) => (group.prefixes as ReadonlyArray<string>).includes(prefix)) ??
    OTHER_KEYBINDING_GROUP
  );
}

export function keybindingGroupId(command: KeybindingCommand): string {
  return keybindingGroupFor(command).id;
}

export function groupKeybindingRows(
  rows: ReadonlyArray<KeybindingRow>,
): ReadonlyArray<KeybindingGroup> {
  const rowsByGroup = new Map<string, Array<KeybindingRow>>();
  for (const row of rows) {
    const group = keybindingGroupFor(row.command);
    const bucket = rowsByGroup.get(group.id);
    if (bucket) bucket.push(row);
    else rowsByGroup.set(group.id, [row]);
  }
  return [...KEYBINDING_GROUPS, OTHER_KEYBINDING_GROUP].flatMap((group) => {
    const groupRows = rowsByGroup.get(group.id);
    return groupRows ? [{ id: group.id, title: group.title, rows: groupRows }] : [];
  });
}

export function buildKeybindingRows(
  keybindings: ResolvedKeybindingsConfig,
  platform = navigator.platform,
  sendShortcut: ClientSettings["sendShortcut"] = "enter",
  resolve: MessageResolver = mSource,
): ReadonlyArray<KeybindingRow> {
  // Multiline sending can use either shortcut; settings have no active composer prompt.
  const modifierModes =
    sendShortcut === "mod-enter-multiline" ? [false, true] : [sendShortcut === "mod-enter"];
  const previewLabels = keybindings.map(() => new Set<string>());
  for (const composerRequiresModifier of modifierModes) {
    const laterBindings = new Set<string>();
    for (let index = keybindings.length - 1; index >= 0; index--) {
      const binding = keybindings[index]!;
      const when = whenAstToExpression(binding.whenAst);
      if (when === "false") continue;
      const shortcut = shortcutForContext(binding, { composerRequiresModifier });
      const key = shortcutConflictKey(shortcut, platform);
      const conditionKey = `${key}:${when === "true" ? "" : when}`;
      // Distinct conditions may still apply in other focus contexts.
      if (!laterBindings.has(`${key}:`) && !laterBindings.has(conditionKey)) {
        previewLabels[index]!.add(formatShortcutLabel(shortcut, platform));
      }
      laterBindings.add(conditionKey);
    }
  }
  const rowsById = new Map<string, KeybindingRow>();
  for (const [index, binding] of keybindings.entries()) {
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
      previewLabels: [...previewLabels[index]!],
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
      previewLabels: [],
    });
  }
  const rows = [...rowsById.values()];

  // Defaults that share keys do so on purpose, such as next thread and next terminal.
  const changedRows = rows.filter((row) => row.source !== "Default");
  const rowsWithConflicts = rows.map((row) => {
    const conflicts = keybindingConflictLabels(
      row.source === "Default" ? changedRows : rows,
      {
        rowId: row.id,
        key: row.key,
        when: row.when,
      },
      platform,
      resolve,
    );
    return conflicts.length > 0
      ? Object.assign({}, row, { conflicts: [...new Set(conflicts)].toSorted() })
      : row;
  });

  rowsWithConflicts.sort((left, right) => {
    const commandCompare = compareCommands(left.command, right.command, (command) => command);
    if (commandCompare !== 0) return commandCompare;
    return left.key.localeCompare(right.key);
  });

  return rowsWithConflicts;
}

// Queries often omit accents and labels can arrive decomposed, so "creer" and "cre\u0301er" match "Créer".
function matchesSearchQuery(text: string, query: string): boolean {
  return foldSearchText(text).includes(foldSearchText(query.trim()));
}

export function commandMatchesQuery(
  command: KeybindingCommand,
  query: string,
  resolve: MessageResolver = mSource,
): boolean {
  return matchesSearchQuery(`${command} ${commandLabel(command, resolve)}`, query);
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
    ...formatShortcutKeyParts(shortcut, platform),
  ].map(shortcutSearchToken);
  return tokens.every((token) => parts.includes(token));
}

export function filterKeybindingRows(
  rows: ReadonlyArray<KeybindingRow>,
  query: string,
  resolve: MessageResolver = mSource,
  platform = navigator.platform,
): ReadonlyArray<KeybindingRow> {
  const textQuery = foldSearchText(query.trim());
  if (textQuery.length === 0) return rows;
  if (textQuery === "+") return rows.filter((row) => row.binding?.shortcut.key === "+");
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
  return rows.filter((row) => {
    return (
      matches(row.command) ||
      matches(commandLabel(row.command, resolve)) ||
      matches(row.key) ||
      ((row.isUnassigned || row.binding === null) && matchesUnassigned) ||
      (row.binding !== null &&
        (matches(formatShortcutLabel(row.binding.shortcut, platform)) ||
          shortcutMatchesQuery(row.binding.shortcut, shortcutTokens, platform))) ||
      matches(row.when) ||
      (row.binding !== null && matches(whenInWords(row.binding.whenAst, resolve, platform))) ||
      (!row.isUnassigned && !row.when && matchesAlways) ||
      matches(row.source) ||
      (row.source !== "Default" && matches(resolve(KEYBINDING_SOURCE_LABELS[row.source])))
    );
  });
}

function collectWhenIdentifiersFromNode(
  node: KeybindingWhenNode | undefined,
  identifiers: Set<string>,
): void {
  if (!node) return;
  switch (node.type) {
    case "identifier":
      identifiers.add(node.name);
      return;
    case "not":
      collectWhenIdentifiersFromNode(node.node, identifiers);
      return;
    case "and":
    case "or":
      collectWhenIdentifiersFromNode(node.left, identifiers);
      collectWhenIdentifiersFromNode(node.right, identifiers);
      return;
  }
}

export function isKnownWhenVariable(identifier: string): boolean {
  return KNOWN_WHEN_VARIABLES.has(identifier);
}

export function unknownWhenVariables(node: KeybindingWhenNode | undefined): ReadonlyArray<string> {
  const identifiers = new Set<string>();
  collectWhenIdentifiersFromNode(node, identifiers);
  return [...identifiers].filter((identifier) => !isKnownWhenVariable(identifier)).toSorted();
}

export function buildWhenVariableOptions(): ReadonlyArray<WhenVariableOption> {
  return [...KNOWN_WHEN_VARIABLES].toSorted((left, right) => {
    const leftCoreIndex = CORE_WHEN_VARIABLES.indexOf(left as (typeof CORE_WHEN_VARIABLES)[number]);
    const rightCoreIndex = CORE_WHEN_VARIABLES.indexOf(
      right as (typeof CORE_WHEN_VARIABLES)[number],
    );
    if (leftCoreIndex !== -1 || rightCoreIndex !== -1) {
      return (
        (leftCoreIndex === -1 ? Number.MAX_SAFE_INTEGER : leftCoreIndex) -
        (rightCoreIndex === -1 ? Number.MAX_SAFE_INTEGER : rightCoreIndex)
      );
    }
    return left.localeCompare(right);
  });
}

export function buildKeybindingCommandOptions(
  keybindings: ResolvedKeybindingsConfig,
  resolve: MessageResolver = mSource,
): ReadonlyArray<KeybindingCommandOption> {
  const commands = new Set<KeybindingCommand>(STATIC_KEYBINDING_COMMANDS);
  for (const binding of keybindings) {
    commands.add(binding.command);
  }
  const labels = new Map<KeybindingCommand, string>();
  const label = (command: KeybindingCommand) => {
    const cached = labels.get(command);
    if (cached !== undefined) return cached;
    const text = commandLabel(command, resolve);
    labels.set(command, text);
    return text;
  };
  return [...commands].toSorted((left, right) => compareCommands(left, right, label));
}

const COMMAND_LABELS: Partial<Record<KeybindingCommand, string>> = {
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
  "thread.recent.next": msg("Recent Threads: Next"),
  "thread.recent.previous": msg("Recent Threads: Previous"),
  "sidebar.toggle": msg("Sidebar: Toggle"),
  "navigation.back": msg("Navigation: Back"),
  "navigation.forward": msg("Navigation: Forward"),
  "terminal.toggle": msg("Terminal: Toggle"),
  "terminal.split": msg("Terminal: Split"),
  "terminal.splitVertical": msg("Terminal: Split Vertical"),
  "terminal.new": msg("Terminal: New"),
  "terminal.close": msg("Terminal: Close"),
  "terminal.previous": msg("Terminal: Previous"),
  "terminal.next": msg("Terminal: Next"),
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
  "thread.previousTurn": msg("Thread: Previous Turn"),
  "thread.nextTurn": msg("Thread: Next Turn"),
  "thread.toggleRead": msg("Thread: Toggle Read/Unread"),
  "thread.settle": msg("Thread: Settle"),
  "thread.pin": msg("Thread: Pin"),
  "thread.popout": msg("Thread: Pop Out into Window"),
  "thread.regenerateTitle": msg("Thread: Regenerate Title"),
  "thread.undo": msg("Thread: Undo"),
};

// Whole labels: search titles keep the encoded message, which cannot nest another one.
const USAGE_COMMAND_LABELS: Record<
  (typeof METRIC_OPTIONS)[number]["command"] | (typeof WINDOW_OPTIONS)[number]["command"],
  string
> = {
  "usage.cost": msg("Usage: Cost"),
  "usage.tokens": msg("Usage: Tokens"),
  "usage.limits": msg("Usage: Limits"),
  "usage.period.day": msg("Usage: Period: Past 24h"),
  "usage.period.week": msg("Usage: Period: 7 days"),
  "usage.period.month": msg("Usage: Period: 30 days"),
  "usage.period.quarter": msg("Usage: Period: 90 days"),
};

const LATE_COMMAND_LABELS: Partial<Record<KeybindingCommand, string>> = {
  "view.reopenClosed": msg("Reopen Closed Tab"),
  "preview.focusUrl": msg("Preview: Focus URL"),
  "preview.find": msg("Preview: Find on Page"),
};

export function commandLabel(
  command: KeybindingCommand,
  resolve: MessageResolver = mSource,
): string {
  const label = COMMAND_LABELS[command];
  if (label) return resolve(label);
  const usageLabel = USAGE_COMMAND_LABELS[command as keyof typeof USAGE_COMMAND_LABELS];
  if (usageLabel) return resolve(usageLabel);
  const lateLabel = LATE_COMMAND_LABELS[command];
  if (lateLabel) return resolve(lateLabel);
  const raw = String(command);
  if (raw.startsWith("thread.jump.")) {
    return resolve(msg`Thread: Jump: ${{ n: raw.slice("thread.jump.".length) }}`);
  }
  if (raw.startsWith("modelPicker.jump.")) {
    return resolve(msg`Model Picker: Jump: ${{ n: raw.slice("modelPicker.jump.".length) }}`);
  }
  if (raw.startsWith("script.") && raw.endsWith(".run")) {
    return resolve(
      msg`Run Script: ${{ name: titleCaseCommandSegment(raw.slice("script.".length, -".run".length)) }}`,
    );
  }
  return raw.split(".").map(titleCaseCommandSegment).join(": ");
}

function titleCaseCommandSegment(segment: string): string {
  const words: Array<string> = [];
  for (const part of segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[-_\s]+/)) {
    if (part.length > 0) {
      words.push(part.slice(0, 1).toUpperCase() + part.slice(1));
    }
  }
  return words.join(" ");
}

function recordedLayoutShortcutKey(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  platform: string,
): string {
  const letterKey = duplicateSymbolLetterKey(event, getKeyboardLayoutMap());
  if (letterKey) return letterKey;
  const physicalKey = shortcutKeyFromEvent(event, platform);
  const layoutKey = ctrlShiftPunctuationKey(event) ?? event.key.toLowerCase();
  if (layoutKey.length !== 1 || (event.altKey && isMacPlatform(platform))) return physicalKey;
  // A non-Latin letter (Cyrillic, Greek, ...) stops matching once the user switches to a Latin layout.
  if (/^\p{L}$/u.test(layoutKey) && !/\p{Script=Latin}/u.test(layoutKey)) {
    return /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : physicalKey;
  }
  if (event.altKey) return physicalKey;
  // Normalize only US shifted glyphs at their US position. Other layouts can
  // produce the same glyph without Shift or at a different position.
  const unshiftedKey = event.shiftKey ? US_SHIFTED_TO_UNSHIFTED_KEYS.get(layoutKey) : undefined;
  return unshiftedKey === physicalKey ? physicalKey : layoutKey;
}

function normalizeShortcutKeyToken(key: string): string | null {
  const normalized = key.toLowerCase();
  if (
    normalized === "meta" ||
    normalized === "control" ||
    normalized === "ctrl" ||
    normalized === "shift" ||
    normalized === "alt" ||
    normalized === "option"
  ) {
    return null;
  }
  if (normalized === " ") return "space";
  if (normalized === "escape") return "esc";
  if (normalized === "arrowup") return "arrowup";
  if (normalized === "arrowdown") return "arrowdown";
  if (normalized === "arrowleft") return "arrowleft";
  if (normalized === "arrowright") return "arrowright";
  if (normalized.length === 1) return normalized;
  if (/^f\d{1,2}$/.test(normalized)) return normalized;
  if (normalized === "enter" || normalized === "tab" || normalized === "backspace") {
    return normalized;
  }
  if (normalized === "delete" || normalized === "home" || normalized === "end") {
    return normalized;
  }
  if (normalized === "insert") return normalized;
  if (normalized === "pageup" || normalized === "pagedown") return normalized;
  return null;
}

export function keybindingFromKeyboardEvent(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> &
    Partial<Pick<KeyboardEvent, "getModifierState">>,
  platform: string,
  options?: {
    readonly layoutCharacter?: boolean;
  },
): string | null {
  // AltGr text can look like a plain letter or Ctrl+Alt chord that will never match this press.
  if (createKeybindingShortcutMatcher(event, platform).keys.size === 0) return null;
  const key = options?.layoutCharacter
    ? recordedLayoutShortcutKey(event, platform)
    : shortcutKeyFromEvent(event, platform);
  // Matching resolves a dead letter key (US Mac Option+E) to its letter.
  const deadLetter =
    key === "dead" && (event.altKey || event.metaKey || event.ctrlKey)
      ? event.code.match(/^Key([A-Z])$/)?.[1]
      : undefined;
  const keyToken = normalizeShortcutKeyToken(deadLetter ?? key);
  if (!keyToken) return null;

  const parts: string[] = [];
  if (isMacPlatform(platform)) {
    if (event.metaKey) parts.push("mod");
    if (event.ctrlKey) parts.push("ctrl");
  } else {
    if (event.ctrlKey) parts.push("mod");
    if (event.metaKey) parts.push("meta");
  }
  if (event.altKey) parts.push("alt");
  if (event.shiftKey) parts.push("shift");
  parts.push(keyToken);
  return parts.join("+");
}
