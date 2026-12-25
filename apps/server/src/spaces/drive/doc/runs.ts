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

/**
 * Lengths of the common start and end of two strings in UTF-16 units, never splitting a surrogate
 * pair and never overlapping.
 */
export function commonEnds(before: string, after: string): { prefix: number; suffix: number } {
  const limit = Math.min(before.length, after.length);
  const high = (code: number) => code >= 0xd800 && code <= 0xdbff;
  const low = (code: number) => code >= 0xdc00 && code <= 0xdfff;
  let prefix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  if (prefix > 0 && high(before.charCodeAt(prefix - 1))) prefix--;
  let suffix = 0;
  while (suffix < limit - prefix && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++;
  if (suffix > 0 && low(before.charCodeAt(before.length - suffix))) suffix--;
  return { prefix, suffix };
}

type Rows = ReadonlyArray<ReadonlyArray<ReadonlyArray<DriveRun>>>;

/** Pairs old table rows with new ones: equal rows first, the rest between them in order. */
export function alignRows(before: Rows, after: Rows) {
  const key = (row: Rows[number]) => JSON.stringify(row.map(runsText));
  const a = before.map(key);
  const b = after.map(key);
  const table = Array.from({ length: a.length + 1 }, () => Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i]![j] =
        a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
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
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush();
      pairs.push([i++, j++]);
    } else if (j >= b.length || (i < a.length && table[i + 1]![j]! >= table[i]![j + 1]!))
      gapA.push(i++);
    else gapB.push(j++);
  }
  flush();
  return pairs;
}
