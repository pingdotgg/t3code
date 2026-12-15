export type RankedSearchResult<T> = {
  item: T;
  score: number;
  tieBreaker: string;
};

// A dot is only a prefix as "./" or "../"; ".github" and ".env" name dotfiles.
export const PATH_QUERY_PREFIX_PATTERN = /^(?:[@/]|\.{1,2}(?=\/|$))+/;

export function normalizeSearchQuery(
  input: string,
  options?: {
    trimLeadingPattern?: RegExp;
  },
): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return "";
  }
  return options?.trimLeadingPattern
    ? trimmed.replace(options.trimLeadingPattern, "").toLowerCase()
    : trimmed.toLowerCase();
}

export function scoreSubsequenceMatch(
  value: string,
  query: string,
  options?: { ignorePosition?: boolean },
): number | null {
  if (!query) return 0;

  let queryIndex = 0;
  let queryCodePoint = query.codePointAt(0);
  let firstMatchIndex = -1;
  let previousMatchIndex = -1;
  let gapPenalty = 0;

  for (let valueIndex = 0, valueStep = 1; valueIndex < value.length; valueIndex += valueStep) {
    const valueCodePoint = value.codePointAt(valueIndex)!;
    valueStep = valueCodePoint > 0xffff ? 2 : 1;
    if (valueCodePoint !== queryCodePoint) {
      continue;
    }

    if (firstMatchIndex === -1) {
      firstMatchIndex = valueIndex;
    }
    if (previousMatchIndex !== -1) {
      gapPenalty += valueIndex - previousMatchIndex - 1;
    }

    previousMatchIndex = valueIndex + valueStep - 1;
    queryIndex += valueStep;
    if (queryIndex === query.length) {
      const spanPenalty = previousMatchIndex - firstMatchIndex + 1 - query.length;
      if (options?.ignorePosition) {
        return gapPenalty * 3 + spanPenalty;
      }
      const lengthPenalty = Math.min(64, value.length - query.length);
      return firstMatchIndex * 2 + gapPenalty * 3 + spanPenalty + lengthPenalty;
    }
    queryCodePoint = query.codePointAt(queryIndex);
  }

  return null;
}

function lengthPenalty(value: string, query: string): number {
  return Math.min(64, Math.max(0, value.length - query.length));
}

const DEFAULT_BOUNDARY_MARKERS = [" ", "-", "_", "/"] as const;

function findBoundaryMatchIndex(
  value: string,
  query: string,
  boundaryMarkers: readonly string[],
  firstIncludesIndex: number,
): number | null {
  for (const marker of boundaryMarkers) {
    if (
      firstIncludesIndex >= marker.length &&
      value.startsWith(marker, firstIncludesIndex - marker.length)
    ) {
      return firstIncludesIndex;
    }
  }

  // Walking every later occurrence is far slower than native search when the query repeats mid-word.
  let bestIndex: number | null = null;
  for (const marker of boundaryMarkers) {
    const index = value.indexOf(`${marker}${query}`, firstIncludesIndex + 1 - marker.length);
    if (index === -1) {
      continue;
    }

    const matchIndex = index + marker.length;
    if (bestIndex === null || matchIndex < bestIndex) {
      bestIndex = matchIndex;
    }
  }

  return bestIndex;
}

/** value and query must already be trimmed and lowercased. */
export function scoreQueryMatch(input: {
  value: string;
  query: string;
  exactBase: number;
  prefixBase?: number;
  boundaryBase?: number;
  includesBase?: number;
  fuzzyBase?: number;
  boundaryMarkers?: readonly string[];
  ignorePosition?: boolean;
}): number | null {
  const { value, query } = input;
  const ignorePosition = input.ignorePosition === true;
  const penalty = ignorePosition ? 0 : lengthPenalty(value, query);

  if (!value || !query) {
    return null;
  }

  if (value === query) {
    return input.exactBase;
  }

  if (input.prefixBase !== undefined && value.startsWith(query)) {
    return input.prefixBase + penalty;
  }

  const includesIndex =
    input.boundaryBase !== undefined || input.includesBase !== undefined
      ? value.indexOf(query)
      : -1;
  if (input.boundaryBase !== undefined && includesIndex !== -1) {
    const boundaryIndex = findBoundaryMatchIndex(
      value,
      query,
      input.boundaryMarkers ?? DEFAULT_BOUNDARY_MARKERS,
      includesIndex,
    );
    if (boundaryIndex !== null) {
      return input.boundaryBase + (ignorePosition ? 0 : boundaryIndex * 2) + penalty;
    }
  }

  if (input.includesBase !== undefined && includesIndex !== -1) {
    return input.includesBase + (ignorePosition ? 0 : includesIndex * 2) + penalty;
  }

  if (input.fuzzyBase !== undefined) {
    const fuzzyScore = scoreSubsequenceMatch(value, query, { ignorePosition });
    if (fuzzyScore !== null) {
      return input.fuzzyBase + fuzzyScore;
    }
  }

  return null;
}

function compareRankedSearchResults<T>(
  left: RankedSearchResult<T>,
  right: RankedSearchResult<T>,
): number {
  const scoreDelta = left.score - right.score;
  if (scoreDelta !== 0) return scoreDelta;
  return left.tieBreaker.localeCompare(right.tieBreaker);
}

function findInsertionIndex<T>(
  rankedEntries: RankedSearchResult<T>[],
  candidate: RankedSearchResult<T>,
): number {
  let low = 0;
  let high = rankedEntries.length;

  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const current = rankedEntries[middle];
    if (!current) {
      break;
    }

    if (compareRankedSearchResults(candidate, current) < 0) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }

  return low;
}

export function insertRankedSearchResult<T>(
  rankedEntries: RankedSearchResult<T>[],
  candidate: RankedSearchResult<T>,
  limit: number,
): void {
  if (limit <= 0) {
    return;
  }

  const insertionIndex = findInsertionIndex(rankedEntries, candidate);
  if (rankedEntries.length < limit) {
    rankedEntries.splice(insertionIndex, 0, candidate);
    return;
  }

  if (insertionIndex >= limit) {
    return;
  }

  rankedEntries.splice(insertionIndex, 0, candidate);
  rankedEntries.pop();
}
