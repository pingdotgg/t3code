import { diffWordsWithSpace } from "diff";

interface ReviewDiffOperation {
  readonly value: string;
  readonly added?: true;
  readonly removed?: true;
}

interface ReviewDiffHighlightRange {
  readonly start: number;
  readonly end: number;
}

const REVIEW_MAX_WORD_ALT_LINE_LENGTH = 1_000;

function cleanLineEnding(value: string): string {
  return value.endsWith("\n") ? value.slice(0, -1) : value;
}

function pushOrJoinSpan(input: {
  readonly operation: ReviewDiffOperation;
  readonly spans: Array<[0 | 1, string]>;
  readonly enableJoin: boolean;
  readonly isNeutral?: boolean;
  readonly isLastOperation?: boolean;
}): void {
  const { operation, spans, enableJoin, isNeutral = false, isLastOperation = false } = input;
  const lastSpan = spans.at(-1);

  if (!lastSpan || isLastOperation || !enableJoin) {
    spans.push([isNeutral ? 0 : 1, operation.value]);
    return;
  }

  const lastSpanIsNeutral = lastSpan[0] === 0;
  if (
    isNeutral === lastSpanIsNeutral ||
    (isNeutral && operation.value.length === 1 && !lastSpanIsNeutral)
  ) {
    lastSpan[1] += operation.value;
    return;
  }

  spans.push([isNeutral ? 0 : 1, operation.value]);
}

function spansToRanges(
  spans: ReadonlyArray<readonly [0 | 1, string]>,
): ReadonlyArray<ReviewDiffHighlightRange> {
  const ranges: ReviewDiffHighlightRange[] = [];
  let offset = 0;

  spans.forEach(([kind, value]) => {
    const nextOffset = offset + value.length;
    if (kind === 1 && value.length > 0) {
      ranges.push({ start: offset, end: nextOffset });
    }
    offset = nextOffset;
  });

  return ranges;
}

function mergeNearbyRanges(
  ranges: ReadonlyArray<ReviewDiffHighlightRange>,
): ReadonlyArray<ReviewDiffHighlightRange> {
  if (ranges.length <= 1) {
    return ranges;
  }

  const merged: ReviewDiffHighlightRange[] = [];

  ranges.forEach((range) => {
    const previous = merged.at(-1);
    if (previous && range.start - previous.end <= 1) {
      merged[merged.length - 1] = { start: previous.start, end: range.end };
      return;
    }
    merged.push({ ...range });
  });

  return merged;
}

export function computeWordAltDiffRanges(input: {
  readonly deletionLine: string;
  readonly additionLine: string;
}): {
  readonly deletion: ReadonlyArray<ReviewDiffHighlightRange>;
  readonly addition: ReadonlyArray<ReviewDiffHighlightRange>;
} {
  const deletionLine = cleanLineEnding(input.deletionLine);
  const additionLine = cleanLineEnding(input.additionLine);

  if (deletionLine.length === 0 && additionLine.length === 0) {
    return { deletion: [], addition: [] };
  }

  if (
    deletionLine.length > REVIEW_MAX_WORD_ALT_LINE_LENGTH ||
    additionLine.length > REVIEW_MAX_WORD_ALT_LINE_LENGTH
  ) {
    return { deletion: [], addition: [] };
  }

  const operations = diffWordsWithSpace(
    deletionLine,
    additionLine,
  ) as ReadonlyArray<ReviewDiffOperation>;
  const deletionSpans: Array<[0 | 1, string]> = [];
  const additionSpans: Array<[0 | 1, string]> = [];
  const lastOperation = operations.at(-1);

  operations.forEach((operation) => {
    const isLastOperation = operation === lastOperation;
    if (!operation.added && !operation.removed) {
      pushOrJoinSpan({
        operation,
        spans: deletionSpans,
        enableJoin: true,
        isNeutral: true,
        isLastOperation,
      });
      pushOrJoinSpan({
        operation,
        spans: additionSpans,
        enableJoin: true,
        isNeutral: true,
        isLastOperation,
      });
      return;
    }

    if (operation.removed) {
      pushOrJoinSpan({
        operation,
        spans: deletionSpans,
        enableJoin: true,
        isLastOperation,
      });
      return;
    }

    pushOrJoinSpan({
      operation,
      spans: additionSpans,
      enableJoin: true,
      isLastOperation,
    });
  });

  return {
    deletion: mergeNearbyRanges(spansToRanges(deletionSpans)),
    addition: mergeNearbyRanges(spansToRanges(additionSpans)),
  };
}
