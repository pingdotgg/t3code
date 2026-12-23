export type RankedSearchResult<T> = {
  item: T;
  score: number;
  tieBreaker: string;
};

// A dot is only a prefix as "./" or "../"; ".github" and ".env" name dotfiles.
export const PATH_QUERY_PREFIX_PATTERN = /^(?:[@/]|\.{1,2}(?=\/|$))+/;

const NON_ASCII = /[^\x00-\x7f]/;

/** Accents dropped, lower case, spaces collapsed: for matching names as typed. */
export function normalizeSearchText(value: string): string {
  // ASCII is unchanged by NFKD, mark removal, and the final-sigma fold.
  if (!NON_ASCII.test(value)) {
    return value.toLowerCase().replace(/\s+/g, " ").trim();
  }
  return (
    value
      .normalize("NFKD")
      // Fold accents, presentation selectors and optional Arabic marks, not vowel signs that distinguish words.
      .replace(/(?=\p{M})[\p{Diacritic}\p{Variation_Selector}\p{scx=Arabic}]/gu, "")
      .toLowerCase()
      .replace(/ς/g, "σ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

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

/**
 * Drops the prefix of a pasted path. File trees match the rest literally, so unlike
 * PATH_QUERY_PREFIX_PATTERN this keeps the "@" of "@types".
 */
export function normalizeFileSearchQuery(input: string): string {
  return input.trim().replace(/^(?:\.?\/)+/, "");
}

function isSurrogatePairAt(value: string, index: number, unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff && (value.charCodeAt(index + 1) & 0xfc00) === 0xdc00;
}

function findLoneSurrogateIndex(value: string, start: number, target: number): number {
  for (let index = start; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (isSurrogatePairAt(value, index, unit)) index += 1;
    else if (unit === target) return index;
  }
  return -1;
}

export function scoreSubsequenceMatch(
  value: string,
  query: string,
  options?: { ignorePosition?: boolean },
): number | null {
  if (!query) return 0;

  let queryIndex = 0;
  let searchFrom = 0;
  let firstMatchIndex = -1;
  let previousMatchIndex = -1;
  let gapPenalty = 0;

  // indexOf could land on half of a surrogate pair, so a lone surrogate keeps the full scan.
  while (queryIndex < query.length) {
    if (value.length - searchFrom < query.length - queryIndex) return null;
    const unit = query.charCodeAt(queryIndex);
    const isPair = isSurrogatePairAt(query, queryIndex, unit);
    const valueStep = isPair ? 2 : 1;
    const valueIndex =
      !isPair && unit >= 0xd800 && unit <= 0xdfff
        ? findLoneSurrogateIndex(value, searchFrom, unit)
        : value.indexOf(
            isPair ? query.slice(queryIndex, queryIndex + 2) : query[queryIndex]!,
            searchFrom,
          );
    if (valueIndex === -1) return null;

    if (firstMatchIndex === -1) {
      firstMatchIndex = valueIndex;
    }
    if (previousMatchIndex !== -1) {
      gapPenalty += valueIndex - previousMatchIndex - 1;
    }

    previousMatchIndex = valueIndex + valueStep - 1;
    searchFrom = previousMatchIndex + 1;
    queryIndex += valueStep;
    if (queryIndex === query.length) {
      const spanPenalty = previousMatchIndex - firstMatchIndex + 1 - query.length;
      if (options?.ignorePosition) {
        return gapPenalty * 3 + spanPenalty;
      }
      const lengthPenalty = Math.min(64, value.length - query.length);
      return firstMatchIndex * 2 + gapPenalty * 3 + spanPenalty + lengthPenalty;
    }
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
  firstMatchIndex: number,
): number | null {
  if (boundaryMarkers.length === 0) return null;

  for (
    let matchIndex = firstMatchIndex;
    matchIndex !== -1;
    matchIndex = value.indexOf(query, matchIndex + 1)
  ) {
    for (const marker of boundaryMarkers) {
      const start = matchIndex - marker.length;
      if (start >= 0 && value.startsWith(marker, start)) return matchIndex;
    }
  }

  return null;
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
  if (left.tieBreaker === right.tieBreaker) return 0;
  return left.tieBreaker.localeCompare(right.tieBreaker);
}

function findInsertionIndex<T>(
  rankedEntries: RankedSearchResult<T>[],
  candidate: RankedSearchResult<T>,
  highBound = rankedEntries.length,
): number {
  let low = 0;
  let high = highBound;

  while (low < high) {
    const middle = (low + high) >>> 1;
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

  const length = rankedEntries.length;
  // A full list rejects most candidates with one comparison against its last entry.
  const last = rankedEntries[limit - 1];
  if (last !== undefined) {
    if (compareRankedSearchResults(candidate, last) >= 0) {
      return;
    }
    const insertionIndex = findInsertionIndex(rankedEntries, candidate, limit - 1);
    for (let index = length - 1; index > insertionIndex; index -= 1) {
      rankedEntries[index] = rankedEntries[index - 1]!;
    }
    rankedEntries[insertionIndex] = candidate;
    return;
  }

  if (length === 0 || compareRankedSearchResults(candidate, rankedEntries[length - 1]!) >= 0) {
    rankedEntries.push(candidate);
    return;
  }

  const insertionIndex = findInsertionIndex(rankedEntries, candidate, length - 1);
  rankedEntries.push(rankedEntries[length - 1]!);
  for (let index = length - 1; index > insertionIndex; index -= 1) {
    rankedEntries[index] = rankedEntries[index - 1]!;
  }
  rankedEntries[insertionIndex] = candidate;
}
