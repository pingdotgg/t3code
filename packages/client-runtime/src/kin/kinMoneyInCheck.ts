import type { KinMoneyInCheckCard, KinWidget } from "@t3tools/contracts";

import { kinSentences } from "./kinScreenState.ts";

type Group = KinMoneyInCheckCard["lines"][number]["group"];

/** A long check opens to this many lines under Show all. */
const KIN_MONEY_IN_FOLD = 10;

const HEADINGS: Record<Group, string> = {
  matched: "Matches",
  bankOnly: "At the bank, not in Avalon Flow",
  kinOnly: "In Avalon Flow, not at the bank",
  notSeenYet: "In Avalon Flow, not seen at the bank yet",
  differs: "Differs",
};
const GROUPS = Object.keys(HEADINGS) as ReadonlyArray<Group>;
const isGroup = (value: unknown): value is Group =>
  typeof value === "string" && Object.hasOwn(HEADINGS, value);

export const KIN_MONEY_IN_COPY = {
  title: "Money in, against the bank",
  superseded: "A newer check is below.",
  showAll: (count: number) => `Show all ${count}`,
  showLess: "Show less",
} as const;

export interface KinMoneyInRow {
  readonly key: string;
  /** The group this row starts; null while the group continues or the card has no groups. */
  readonly heading: string | null;
  readonly text: string;
}

export interface KinMoneyInCheckView {
  readonly title: string;
  /** "Since the check on …" or "Nothing changed since …"; null on a first check. */
  readonly changes: string | null;
  /** A newer check replaced this one: the card reads quiet. */
  readonly superseded: boolean;
  readonly rows: ReadonlyArray<KinMoneyInRow>;
  readonly accessibilityLabel: string;
}

const words = (value: unknown) => (typeof value === "string" ? value.trim() : "");

// The bank's own words (`printed`) are never drawn: each line's text starts with its Kin key.
function lineRows(lines: ReadonlyArray<unknown>): ReadonlyArray<KinMoneyInRow> {
  const read = lines.flatMap((line, index) => {
    if (typeof line !== "object" || line === null) return [];
    const text = words(Reflect.get(line, "text"));
    if (text === "") return [];
    const group: unknown = Reflect.get(line, "group");
    const id = words(Reflect.get(line, "id"));
    return [{ key: id === "" ? `line:${index}` : id, group: isGroup(group) ? group : null, text }];
  });
  const order = (group: Group | null) => (group === null ? GROUPS.length : GROUPS.indexOf(group));
  return [...read]
    .sort((a, b) => order(a.group) - order(b.group))
    .map((row, index, all) => ({
      key: row.key,
      heading:
        row.group === null || all[index - 1]?.group === row.group ? null : HEADINGS[row.group],
      text: row.text,
    }));
}

// A card without readable lines still has the host's plain text: each of its lines but the head.
function textRows(text: string, skip: ReadonlySet<string>): ReadonlyArray<KinMoneyInRow> {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !skip.has(line))
    .map((line, index) => ({ key: `text:${index}`, heading: null, text: line }));
}

/** Null only when the state carries nothing to show, so the card falls back to plain text. */
export function kinMoneyInCheckView(widget: KinWidget): KinMoneyInCheckView | null {
  const state: unknown = widget.state;
  if (typeof state !== "object" || state === null) return null;
  const title = words(Reflect.get(state, "title"));
  const changes = words(Reflect.get(state, "changes"));
  const superseded = Reflect.get(state, "superseded") === true;
  const lines: unknown = Reflect.get(state, "lines");
  const rows = Array.isArray(lines)
    ? lineRows(lines)
    : textRows(
        words(Reflect.get(state, "text")),
        new Set([title, changes, KIN_MONEY_IN_COPY.superseded]),
      );
  if (title === "" && changes === "" && rows.length === 0) return null;
  const shownTitle = title === "" ? KIN_MONEY_IN_COPY.title : title;
  return {
    title: shownTitle,
    changes: changes === "" ? null : changes,
    superseded,
    rows,
    accessibilityLabel: kinSentences([
      superseded ? KIN_MONEY_IN_COPY.superseded : null,
      shownTitle,
      changes,
      ...rows.flatMap((row) => [row.heading, row.text]),
    ]),
  };
}

/** The rows a card draws: a long check folds to its first lines until Show all. */
export function kinMoneyInShown(view: KinMoneyInCheckView, open: boolean) {
  const folds = view.rows.length > KIN_MONEY_IN_FOLD;
  return {
    rows: folds && !open ? view.rows.slice(0, KIN_MONEY_IN_FOLD) : view.rows,
    toggle: !folds
      ? null
      : open
        ? KIN_MONEY_IN_COPY.showLess
        : KIN_MONEY_IN_COPY.showAll(view.rows.length),
  };
}
