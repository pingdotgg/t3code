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
