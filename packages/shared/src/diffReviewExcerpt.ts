/**
 * Finds the diff rows a review comment quotes after a refresh moved them. Rows and excerpt lines
 * are compared as `<marker><content>` strings, the form a comment's `@@` excerpt stores them in.
 */

export interface DiffReviewExcerptAnchor {
  /** Rows recorded next to the excerpt when the comment was made, if any. */
  readonly before: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
  /** Where the comment's stored position puts its first and last row now. */
  readonly preferredStart: number;
  readonly preferredEnd: number;
}

/**
 * The quoted rows of a comment's `@@` excerpt, or null when it has none. An excerpt spanning
 * hunks has a header per run; quoted rows always start with a marker, so headers drop out.
 */
export function diffReviewExcerptLines(diff: string): ReadonlyArray<string> | null {
  const lines = diff.replace(/\n+$/, "").split("\n");
  if (!lines[0]?.startsWith("@@")) return null;
  const excerpt = lines.filter((line) => !line.startsWith("@@"));
  return excerpt.length > 0 ? excerpt : null;
}

/** Start indexes of every occurrence of `needle` in `rows`, in linear time (KMP). */
export function findDiffReviewExcerptOccurrences(
  rows: ReadonlyArray<string>,
  needle: ReadonlyArray<string>,
): number[] {
  const fallback = Array.from({ length: needle.length }, () => 0);
  for (let index = 1, length = 0; index < needle.length;) {
    if (needle[index] === needle[length]) {
      length += 1;
      fallback[index] = length;
      index += 1;
    } else if (length > 0) {
      length = fallback[length - 1]!;
    } else {
      index += 1;
    }
  }
  const occurrences: number[] = [];
  for (let index = 0, matched = 0; index < rows.length;) {
    if (rows[index] === needle[matched]) {
      index += 1;
      matched += 1;
      if (matched === needle.length) {
        occurrences.push(index - matched);
        matched = fallback[matched - 1]!;
      }
    } else if (matched > 0) {
      matched = fallback[matched - 1]!;
    } else {
      index += 1;
    }
  }
  return occurrences;
}

/**
 * The occurrence of `needle` whose neighbours best match the recorded ones, or -1 when copies
 * tie. The copy at `preferredIndex` wins with every recorded neighbour intact, or when it ties.
 * Any other copy needs a matching neighbour when some were recorded.
 */
function locateRows(
  rows: ReadonlyArray<string>,
  needle: ReadonlyArray<string>,
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
  preferredIndex: number,
): number {
  let best = -1;
  let bestScore = -1;
  let tied = false;
  for (const index of findDiffReviewExcerptOccurrences(rows, needle)) {
    let beforeScore = 0;
    while (
      beforeScore < before.length &&
      rows[index - 1 - beforeScore] === before[before.length - 1 - beforeScore]
    ) {
      beforeScore += 1;
    }
    let afterScore = 0;
    const end = index + needle.length;
    while (afterScore < after.length && rows[end + afterScore] === after[afterScore]) {
      afterScore += 1;
    }
    const score = beforeScore + afterScore;
    if (index === preferredIndex && score === before.length + after.length) return index;
    if (score > bestScore) {
      best = index;
      bestScore = score;
      tied = false;
    } else if (score === bestScore && best !== preferredIndex) {
      tied = index !== preferredIndex;
      if (!tied) best = index;
    }
  }
  if (tied) return -1;
  const unsupported = bestScore === 0 && before.length + after.length > 0;
  return unsupported && best !== preferredIndex ? -1 : best;
}

/** Whether rows `startIndex..endIndex` are `excerpt` with one run of rows inserted inside it. */
function isExcerptSplit(
  rows: ReadonlyArray<string>,
  excerpt: ReadonlyArray<string>,
  startIndex: number,
  endIndex: number,
): boolean {
  if (startIndex < 0 || endIndex - startIndex + 1 <= excerpt.length) return false;
  let prefix = 0;
  while (prefix < excerpt.length && rows[startIndex + prefix] === excerpt[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < excerpt.length &&
    rows[endIndex - suffix] === excerpt[excerpt.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return prefix + suffix >= excerpt.length;
}

/** The first and last row index of `excerpt` in `rows`, or null when it cannot be placed. */
export function locateDiffReviewExcerpt(
  rows: ReadonlyArray<string>,
  excerpt: ReadonlyArray<string>,
  { before, after, preferredStart, preferredEnd }: DiffReviewExcerptAnchor,
): { readonly startIndex: number; readonly endIndex: number } | null {
  const startIndex = locateRows(rows, excerpt, before, after, preferredStart);
  if (startIndex >= 0) return { startIndex, endIndex: startIndex + excerpt.length - 1 };
  if (excerpt.length < 2 || findDiffReviewExcerptOccurrences(rows, excerpt).length > 0) return null;
  // Lines inserted inside the range: each end is found by its outer neighbours.
  const splitStart = locateRows(rows, excerpt.slice(0, 1), before, [], preferredStart);
  const splitEnd = locateRows(rows, excerpt.slice(-1), [], after, preferredEnd);
  return isExcerptSplit(rows, excerpt, splitStart, splitEnd)
    ? { startIndex: splitStart, endIndex: splitEnd }
    : null;
}
