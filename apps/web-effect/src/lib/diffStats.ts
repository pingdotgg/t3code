import { msg, type M } from "gt-i18n";

/** Added and removed line counts of one file's change, without loading the diff renderer. */
export interface DiffLineCounts {
  readonly additions: number;
  readonly deletions: number;
}

const NONE: DiffLineCounts = { additions: 0, deletions: 0 };

/** Counts the `+` and `-` lines inside a unified patch's hunks. */
function countPatchLines(patch: string): DiffLineCounts | null {
  let additions = 0;
  let deletions = 0;
  let hunks = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      hunks += 1;
      continue;
    }
    if (hunks === 0) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return hunks === 0 ? null : { additions, deletions };
}

const linesOf = (text: string) => {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

// Past this many cells the middle counts as fully replaced rather than diffed line by line.
const MAX_LCS_CELLS = 4_000_000;

/** A minimal line diff's counts: lines outside the longest common subsequence. */
function countLineChanges(oldText: string, newText: string): DiffLineCounts {
  const before = linesOf(oldText);
  const after = linesOf(newText);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const removed = before.slice(start, endBefore);
  const added = after.slice(start, endAfter);
  if (removed.length === 0 || added.length === 0 || removed.length * added.length > MAX_LCS_CELLS) {
    return { additions: added.length, deletions: removed.length };
  }
  let previous = new Uint32Array(added.length + 1);
  let current = new Uint32Array(added.length + 1);
  for (const line of removed) {
    for (let column = 1; column <= added.length; column += 1) {
      current[column] =
        line === added[column - 1]
          ? previous[column - 1]! + 1
          : Math.max(previous[column]!, current[column - 1]!);
    }
    [previous, current] = [current, previous];
  }
  const common = previous[added.length]!;
  return { additions: added.length - common, deletions: removed.length - common };
}

/** A tool call's edit counts: from its patch when it has one, else from both file texts. */
export function countDiffLines(input: {
  readonly diffStr: string;
  readonly oldStr: string;
  readonly newStr: string;
}): DiffLineCounts {
  const fromPatch = input.diffStr.trim().length > 0 ? countPatchLines(input.diffStr) : null;
  if (fromPatch !== null) return fromPatch;
  if (input.oldStr.length === 0 && input.newStr.length === 0) return NONE;
  return countLineChanges(input.oldStr, input.newStr);
}

/** What a screen reader hears for a `+N -N` pair, as apps/web. */
export const diffCountsLabel = (m: M, counts: DiffLineCounts) =>
  m(
    msg`${{ additions: counts.additions }} additions, ${{ deletions: counts.deletions }} deletions`,
  );
