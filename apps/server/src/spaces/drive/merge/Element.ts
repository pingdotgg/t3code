// oxlint-disable effecttsgo/node-builtin-import -- the merge is pure and synchronous, so it hashes with the platform SHA-256.
import * as NodeCrypto from "node:crypto";

import type { DriveElement, DriveRun } from "../types.ts";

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

function bigrams(text: string) {
  const counts = new Map<string, number>();
  for (let index = 0; index < text.length - 1; index++) {
    const gram = text.slice(index, index + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

/** Dice coefficient over character pairs, from 0 to 1. */
export function driveElementSimilarity(left: DriveElement, right: DriveElement): number {
  if (driveElementFamily(left) !== driveElementFamily(right)) return 0;
  const a = driveElementText(left);
  const b = driveElementText(right);
  if (a === b) return a === "" ? 0 : 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = bigrams(a);
  let shared = 0;
  for (let index = 0; index < b.length - 1; index++) {
    const gram = b.slice(index, index + 2);
    const count = grams.get(gram) ?? 0;
    if (count > 0) {
      shared++;
      grams.set(gram, count - 1);
    }
  }
  return (2 * shared) / (a.length + b.length - 2);
}
