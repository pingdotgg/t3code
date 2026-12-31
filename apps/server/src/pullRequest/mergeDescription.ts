import { diffArrays } from "diff";

interface Change {
  readonly start: number;
  readonly end: number;
  readonly lines: ReadonlyArray<string>;
}

// A diff costs lines times edits, so two unrelated texts would hold up the server.
const MAX_LINE_EDITS = 2_000;

// Hosts can answer with CRLF where a text field gives LF, which is not an edit.
function comparableLines(text: string): ReadonlyArray<string> {
  const lines = text.split(/\r\n|\n/);
  return lines.slice(0, lines.findLastIndex((line) => line !== "") + 1);
}

function changesBetween(
  base: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
): ReadonlyArray<Change> | null {
  const parts = diffArrays([...base], [...next], { maxEditLength: MAX_LINE_EDITS });
  if (parts === undefined) return null;
  const changes: Array<Change> = [];
  let at = 0;
  for (const part of parts) {
    const start = at;
    if (!part.added) at += part.value.length;
    if (!part.added && !part.removed) continue;
    const lines = part.added ? part.value : [];
    const last = changes.at(-1);
    if (last !== undefined && last.end === start) {
      changes[changes.length - 1] = { ...last, end: at, lines: [...last.lines, ...lines] };
    } else {
      changes.push({ start, end: at, lines });
    }
  }
  return changes;
}

const sameChange = (one: Change, other: Change) =>
  one.start === other.start &&
  one.end === other.end &&
  one.lines.length === other.lines.length &&
  one.lines.every((line, index) => line === other.lines[index]);

const shareText = (one: Change, other: Change) =>
  one.lines.some((line) => line !== "" && other.lines.includes(line));

export function mergeDescription(input: {
  readonly base: string;
  readonly mine: string;
  readonly current: string;
}): string | null {
  if (input.current === input.base || input.current === input.mine) return input.mine;
  const base = comparableLines(input.base);
  const mine = changesBetween(base, comparableLines(input.mine));
  const theirs = changesBetween(base, comparableLines(input.current));
  if (mine === null || theirs === null) return null;
  const merged: Array<string> = [];
  let at = 0;
  let previous: Change | null = null;
  for (const change of [...mine, ...theirs].sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (previous !== null && sameChange(previous, change)) continue;
    if (change.start < at) return null;
    if (previous !== null && change.start === at && shareText(previous, change)) return null;
    merged.push(...base.slice(at, change.start), ...change.lines);
    at = change.end;
    previous = change;
  }
  return [...merged, ...base.slice(at)].join("\n");
}
