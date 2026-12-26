// oxlint-disable effecttsgo/node-builtin-import -- the merge is pure and synchronous, so it hashes with the platform SHA-256.
import * as NodeCrypto from "node:crypto";

import type { DriveBaseEntry, DriveElement, DriveRun } from "../types.ts";

const sha256 = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Google splits runs wherever it likes, so only the formatting boundaries count. */
function runsKey(runs: ReadonlyArray<DriveRun>) {
  const merged: Array<[string, boolean, boolean, boolean, string]> = [];
  for (const run of runs) {
    if (run.text === "") continue;
    const format = [!!run.bold, !!run.italic, !!run.strike, run.link ?? ""] as const;
    const last = merged.at(-1);
    if (last && format.every((value, index) => value === last[index + 1])) last[0] += run.text;
    else merged.push([run.text, ...format]);
  }
  return merged;
}

/** Leaves out todo `checked` and table `headerRow`, which Google cannot round trip. */
export function hashDriveElement(element: DriveElement): string {
  switch (element.kind) {
    case "paragraph":
      return sha256([element.kind, runsKey(element.runs)]);
    case "heading":
      return sha256([element.kind, element.level, runsKey(element.runs)]);
    case "bulleted_item":
    case "numbered_item":
    case "todo_item":
      return sha256([element.kind, element.depth, runsKey(element.runs)]);
    case "table":
      return sha256([element.kind, element.rows.map((row) => row.map(runsKey))]);
    case "divider":
      return sha256([element.kind]);
    case "image":
      return sha256([element.kind, element.objectId]);
  }
}

/** Whether a side with this hash still holds what the entry recorded. */
export function driveEntryHolds(entry: DriveBaseEntry, hash: string): boolean {
  const { element, deeper } = entry;
  return (
    hash === entry.hash ||
    (deeper !== undefined &&
      "depth" in element &&
      hash === hashDriveElement({ ...element, depth: deeper }))
  );
}

export function driveElementText(element: DriveElement): string {
  const join = (runs: ReadonlyArray<DriveRun>) => runs.map((run) => run.text).join("");
  switch (element.kind) {
    case "table":
      return element.rows.map((row) => row.map(join).join("\t")).join("\n");
    case "divider":
    case "image":
      return "";
    default:
      return join(element.runs);
  }
}

/** Only elements of one family can be the same block edited. */
export function driveElementFamily(element: DriveElement) {
  return element.kind === "table" || element.kind === "divider" || element.kind === "image"
    ? element.kind
    : "text";
}

// One pass per element, however many others it is compared with.
const prepared = new WeakMap<DriveElement, { readonly text: string; readonly grams: Int32Array }>();

/** The text with its character pairs as sorted numbers. */
function prepare(element: DriveElement) {
  let found = prepared.get(element);
  if (!found) {
    const text = driveElementText(element);
    const grams = new Int32Array(Math.max(0, text.length - 1));
    for (let index = 0; index < grams.length; index++)
      grams[index] = (text.charCodeAt(index) << 16) | text.charCodeAt(index + 1);
    prepared.set(element, (found = { text, grams: grams.sort() }));
  }
  return found;
}

/** Dice coefficient over character pairs, from 0 to 1. */
export function driveElementSimilarity(left: DriveElement, right: DriveElement): number {
  if (driveElementFamily(left) !== driveElementFamily(right)) return 0;
  const a = prepare(left);
  const b = prepare(right);
  if (a.text === b.text) return a.text === "" ? 0 : 1;
  if (a.text.length < 2 || b.text.length < 2) return 0;
  // A short line typed on is still that line, though few of its pairs are in the longer one.
  const [short, long] = a.text.length < b.text.length ? [a.text, b.text] : [b.text, a.text];
  const grown = short.length >= 3 && (long.startsWith(short) || long.endsWith(short));
  let shared = 0;
  for (let i = 0, j = 0; i < a.grams.length && j < b.grams.length;) {
    const difference = a.grams[i]! - b.grams[j]!;
    if (difference === 0) shared++;
    if (difference <= 0) i++;
    if (difference >= 0) j++;
  }
  const dice = (2 * shared) / (a.grams.length + b.grams.length);
  return grown ? Math.max(dice, 0.5) : dice;
}
