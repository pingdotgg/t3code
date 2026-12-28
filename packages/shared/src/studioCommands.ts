/** A Studio app's command, read from its `engine.commands` list, whatever shape the app uses. */
export interface StudioCommandInfo {
  readonly id: string;
  readonly label?: string;
  readonly menu?: string;
  readonly params?: string;
  readonly enabled?: boolean;
  readonly disabledReason?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((part) => typeof part === "string"))
    return value.join(" > ");
  return undefined;
};

const firstText = (record: Record<string, unknown>, keys: ReadonlyArray<string>) => {
  for (const key of keys) {
    const text = textOf(record[key]);
    if (text !== undefined && text !== "") return text;
  }
  return undefined;
};

const entriesOf = (raw: unknown): ReadonlyArray<unknown> => {
  if (Array.isArray(raw)) return raw;
  if (!isRecord(raw)) return [];
  if (Array.isArray(raw.commands)) return raw.commands;
  return Object.entries(raw).map(([id, value]) => (isRecord(value) ? { id, ...value } : { id }));
};

/** `engine.commands` shapes differ by app; this takes an array or `{ commands }`, of ids or objects. */
export const normalizeStudioCommands = (raw: unknown): ReadonlyArray<StudioCommandInfo> =>
  entriesOf(raw).flatMap((entry): ReadonlyArray<StudioCommandInfo> => {
    if (typeof entry === "string") return [{ id: entry }];
    if (!isRecord(entry)) return [];
    const id = firstText(entry, ["id", "command", "name"]);
    if (id === undefined) return [];
    const label = firstText(entry, ["label", "title", "name"]);
    const menu = firstText(entry, ["menu", "menuPath", "category", "group"]);
    const paramsValue = entry.params ?? entry.args ?? entry.parameters ?? entry.schema;
    const params =
      paramsValue === undefined
        ? undefined
        : typeof paramsValue === "string"
          ? paramsValue
          : JSON.stringify(paramsValue);
    const disabledReason = firstText(entry, ["disabled_reason", "disabledReason"]);
    return [
      {
        id,
        ...(label === undefined || label === id ? {} : { label }),
        ...(menu === undefined ? {} : { menu }),
        ...(params === undefined ? {} : { params }),
        ...(typeof entry.enabled === "boolean" ? { enabled: entry.enabled } : {}),
        ...(disabledReason === undefined ? {} : { disabledReason }),
      },
    ];
  });

/** True when the app listed no commands at all, as opposed to a list this module can't read. */
export const isEmptyStudioCommandList = (raw: unknown) =>
  (Array.isArray(raw) && raw.length === 0) ||
  (isRecord(raw) &&
    (Array.isArray(raw.commands) ? raw.commands.length === 0 : Object.keys(raw).length === 0));

const tokensOf = (text: string | undefined): ReadonlyArray<string> =>
  text === undefined
    ? []
    : text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((token) => token !== "");

/** 0 exact id, 1 whole id segments, 2 whole words of id, label or menu, 3 substrings; else none. */
const tierOf = (command: StudioCommandInfo, needle: string, words: ReadonlyArray<string>) => {
  if (command.id.toLowerCase() === needle) return 0;
  const idTokens = tokensOf(command.id);
  if (words.length > 0 && words.every((word) => idTokens.includes(word))) return 1;
  const allTokens = [...idTokens, ...tokensOf(command.label), ...tokensOf(command.menu)];
  if (words.length > 0 && words.every((word) => allTokens.includes(word))) return 2;
  const fields = [command.id, command.label, command.menu].flatMap((text) =>
    text === undefined ? [] : [text.toLowerCase()],
  );
  if (fields.some((text) => text.includes(needle))) return 3;
  if (words.length > 0 && words.every((word) => allTokens.some((token) => token.includes(word))))
    return 3;
  return undefined;
};

const byShortThenLexicalId = (a: StudioCommandInfo, b: StudioCommandInfo) =>
  a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface RankedStudioCommand {
  readonly command: StudioCommandInfo;
  /** The query is this command's id, ignoring case. */
  readonly exact: boolean;
}

/**
 * The commands matching `query`, best first: the exact id, then ids holding every query word as a
 * whole segment, then commands holding every word across id, label and menu, then substrings.
 * Ties go to the shorter id, then the id in code-point order. A blank query lists every command in
 * the app's order.
 */
export const rankStudioCommands = (
  commands: ReadonlyArray<StudioCommandInfo>,
  query: string,
): ReadonlyArray<RankedStudioCommand> => {
  const needle = query.trim().toLowerCase();
  if (needle === "") return commands.map((command) => ({ command, exact: false }));
  const words = tokensOf(needle);
  const matches = commands.flatMap((command) => {
    const tier = tierOf(command, needle, words);
    return tier === undefined ? [] : [{ command, tier }];
  });
  return matches
    .sort((a, b) => a.tier - b.tier || byShortThenLexicalId(a.command, b.command))
    .map(({ command, tier }) => ({ command, exact: tier === 0 }));
};

const editDistance = (a: string, b: string) => {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
};

/** 1 for the same word, less for a prefix or a close spelling, 0 for anything else. */
const closeness = (word: string, token: string) => {
  if (word === token) return 1;
  if (
    Math.min(word.length, token.length) >= 3 &&
    (token.startsWith(word) || word.startsWith(token))
  )
    return 0.8;
  const longest = Math.max(word.length, token.length);
  if (longest < 4) return 0;
  const similarity = 1 - editDistance(word, token) / longest;
  return similarity >= 0.66 ? similarity * 0.7 : 0;
};

const MIN_WHOLE_ID_SIMILARITY = 0.66;

/**
 * Up to `max` real command ids for a query that matched none: the ones sharing the query's rarer
 * words, or spelled close to it. Never a made-up id.
 */
export const suggestStudioCommands = (
  commands: ReadonlyArray<StudioCommandInfo>,
  query: string,
  max = 3,
): ReadonlyArray<StudioCommandInfo> => {
  const needle = query.trim().toLowerCase();
  const words = tokensOf(needle);
  if (words.length === 0 || commands.length === 0) return [];
  const tokens = commands.map((command) => [
    ...new Set([...tokensOf(command.id), ...tokensOf(command.label)]),
  ]);
  const best = words.map((word) =>
    tokens.map((own) => Math.max(0, ...own.map((token) => closeness(word, token)))),
  );
  // A word most commands share (e.g. track) says less than a rare one (e.g. tempo).
  const weight = best.map((scores) => {
    const sharing = scores.filter((score) => score > 0).length;
    return Math.log(1 + commands.length / (1 + sharing));
  });
  return commands
    .map((command, index) => {
      const id = command.id.toLowerCase();
      const wholeId = 1 - editDistance(needle, id) / Math.max(needle.length, id.length);
      const score =
        best.reduce((sum, scores, word) => sum + scores[index]! * weight[word]!, 0) +
        (wholeId >= MIN_WHOLE_ID_SIMILARITY ? wholeId * 2 : 0);
      return { command, score, same: id === needle };
    })
    .filter(({ score, same }) => score > 0 && !same)
    .sort((a, b) => b.score - a.score || byShortThenLexicalId(a.command, b.command))
    .slice(0, max)
    .map(({ command }) => command);
};
