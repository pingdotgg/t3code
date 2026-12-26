import { diffWordsWithSpace } from "diff";

import type { DriveRun } from "../types.ts";

// Docs strips these from inserted text, which would shift every later index.
const STRIPPED = /[\u0000-\u0008\u000c-\u001f\ue000-\uf8ff]/g;

export const sanitizeDriveText = (text: string): string =>
  text.replace(/\r\n?/g, "\n").replace(STRIPPED, "");

/** Only these survive on both sides; anything else is not a synced link. */
export const driveLink = (href: unknown): string | undefined =>
  typeof href === "string" && /^(https?|mailto):/i.test(href) ? href : undefined;

export const sameStyle = (a: DriveRun, b: DriveRun): boolean =>
  a.bold === b.bold && a.italic === b.italic && a.strike === b.strike && a.link === b.link;

/** Drops empty runs and joins neighbours, so equal content always has one shape. */
export function normalizeRuns(runs: ReadonlyArray<DriveRun>): ReadonlyArray<DriveRun> {
  const out: Array<DriveRun> = [];
  for (const run of runs) {
    if (run.text === "") continue;
    const last = out.at(-1);
    if (last && sameStyle(last, run)) out[out.length - 1] = { ...last, text: last.text + run.text };
    else out.push(run);
  }
  return out;
}

export const runsText = (runs: ReadonlyArray<DriveRun>): string =>
  runs.map((run) => run.text).join("");

const graphemes = new Intl.Segmenter();

/**
 * Lengths of the common start and end of two strings in UTF-16 units, never overlapping and never
 * inside a grapheme cluster of either: Docs moves an insert made inside one to after it.
 */
export function commonEnds(before: string, after: string): { prefix: number; suffix: number } {
  const limit = Math.min(before.length, after.length);
  const oldSegments = graphemes.segment(before);
  const newSegments = graphemes.segment(after);
  const starts = (segments: Intl.Segments, length: number, index: number) =>
    index === length || segments.containing(index)!.index === index;
  let prefix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  while (
    prefix > 0 &&
    !(starts(oldSegments, before.length, prefix) && starts(newSegments, after.length, prefix))
  )
    prefix--;
  let suffix = 0;
  while (suffix < limit - prefix && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++;
  while (
    suffix > 0 &&
    !(
      starts(oldSegments, before.length, before.length - suffix) &&
      starts(newSegments, after.length, after.length - suffix)
    )
  )
    suffix--;
  return { prefix, suffix };
}

/** Past this many word edits, everything between the common ends counts as rewritten. */
const MAX_WORD_EDITS = 2_000;

export interface UnchangedSpan {
  readonly from: number;
  readonly to: number;
  readonly length: number;
}

/** The stretches of `before` that are still in `after`: where each was and where it is now. */
export function unchangedSpans(before: string, after: string): ReadonlyArray<UnchangedSpan> {
  const changes = diffWordsWithSpace(before, after, { maxEditLength: MAX_WORD_EDITS }) ?? [
    { value: before, removed: true, added: false },
    { value: after, removed: false, added: true },
  ];
  const spans: Array<UnchangedSpan> = [];
  const keep = (from: number, to: number, length: number) => {
    if (length === 0) return;
    const last = spans.at(-1);
    if (last && last.from + last.length === from && last.to + last.length === to)
      spans[spans.length - 1] = { ...last, length: last.length + length };
    else spans.push({ from, to, length });
  };
  let from = 0;
  let to = 0;
  let removed = "";
  let added = "";
  // A rewritten word still keeps the ends it shares with what replaced it.
  const rewritten = () => {
    const { prefix, suffix } = commonEnds(removed, added);
    keep(from, to, prefix);
    keep(from + removed.length - suffix, to + added.length - suffix, suffix);
    from += removed.length;
    to += added.length;
    removed = added = "";
  };
  for (const change of changes) {
    if (change.removed) removed += change.value;
    else if (change.added) added += change.value;
    else {
      rewritten();
      keep(from, to, change.value.length);
      from += change.value.length;
      to += change.value.length;
    }
  }
  rewritten();
  return spans;
}

type Rows = ReadonlyArray<ReadonlyArray<ReadonlyArray<DriveRun>>>;

/** A table's columns, shaped as rows so that they align the same way. */
export const columnsOf = (rows: Rows): Rows =>
  (rows[0] ?? []).map((_, column) => rows.map((row) => row[column]!));

/** How much two rows are the same one: above any partial match when equal, 0 when nothing is. */
function likeness(a: ReadonlyArray<string>, b: ReadonlyArray<string>) {
  if (a.length === b.length && a.every((text, index) => text === b[index])) return 2;
  const shared = a.filter((text) => text !== "" && b.includes(text)).length;
  return shared / Math.max(a.length, b.length);
}

/**
 * Pairs old table rows with new ones: those sharing cells first, the rest between them in order.
 * Cells are counted wherever they sit, so a row is still found after a column came or went.
 */
export function alignRows(before: Rows, after: Rows) {
  const a = before.map((row) => row.map(runsText));
  const b = after.map((row) => row.map(runsText));
  const scores = a.map((row) => b.map((other) => likeness(row, other)));
  const table = Array.from({ length: a.length + 1 }, () => Array<number>(b.length + 1).fill(0));
  const paired = (i: number, j: number) => scores[i]![j]! + table[i + 1]![j + 1]!;
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i]![j] = Math.max(
        table[i + 1]![j]!,
        table[i]![j + 1]!,
        scores[i]![j]! > 0 ? paired(i, j) : 0,
      );
  const pairs: Array<[number | null, number | null]> = [];
  let i = 0;
  let j = 0;
  let gapA: number[] = [];
  let gapB: number[] = [];
  const flush = () => {
    for (let k = 0; k < Math.max(gapA.length, gapB.length); k++)
      pairs.push([gapA[k] ?? null, gapB[k] ?? null]);
    gapA = [];
    gapB = [];
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && scores[i]![j]! > 0 && table[i]![j] === paired(i, j)) {
      flush();
      pairs.push([i++, j++]);
    } else if (j >= b.length || (i < a.length && table[i + 1]![j]! >= table[i]![j + 1]!))
      gapA.push(i++);
    else gapB.push(j++);
  }
  flush();
  return pairs;
}
