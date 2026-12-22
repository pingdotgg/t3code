export interface ReviewDiffCache<Diff> {
  /** The kept diff while its text and language are unchanged, otherwise what `parse` returns. */
  readonly getOrParse: (input: {
    readonly key: string;
    readonly text: string | null | undefined;
    readonly language: unknown;
    readonly parse: () => Diff;
  }) => Diff;
  readonly clear: () => void;
}

/**
 * Keeps recently shown diffs parsed. Native diff rows and word highlights are cached on the parsed
 * object, so returning the same object keeps those too.
 */
export function createReviewDiffCache<Diff>(options: {
  readonly empty: Diff;
  readonly maxDiffs: number;
  /** Bounds the source text of all kept diffs together. A longer diff is never kept. */
  readonly maxCharacters: number;
}): ReviewDiffCache<Diff> {
  // Least recently used first.
  const kept = new Map<
    string,
    { readonly text: string; readonly language: unknown; readonly diff: Diff }
  >();
  let characters = 0;
  const remove = (key: string) => {
    characters -= kept.get(key)?.text.length ?? 0;
    kept.delete(key);
  };

  return {
    getOrParse: ({ key, text, language, parse }) => {
      // A section has no text while it loads again; its kept diff may still match what arrives.
      if (!text) return options.empty;
      const previous = kept.get(key);
      const entry =
        previous?.text === text && previous.language === language
          ? previous
          : { text, language, diff: parse() };
      remove(key);
      if (text.length > options.maxCharacters) return entry.diff;
      kept.set(key, entry);
      characters += text.length;
      for (const oldest of kept.keys()) {
        if (kept.size <= options.maxDiffs && characters <= options.maxCharacters) break;
        remove(oldest);
      }
      return entry.diff;
    },
    clear: () => {
      kept.clear();
      characters = 0;
    },
  };
}

interface ReviewFileTotals {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

type ReviewFiles = ReadonlyArray<ReviewFileTotals> | undefined;

// A refetched preview decodes into a new array with equal totals.
function hasSameTotals(a: ReviewFiles, b: ReviewFiles): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  return a.every((file, index) => {
    const other = b[index];
    return (
      file.path === other?.path &&
      file.additions === other.additions &&
      file.deletions === other.deletions
    );
  });
}

/** Remembers the last result of applying a preview's file totals and notice to each parsed diff. */
export function createReviewMetadataCache<Diff extends object>() {
  const applied = new WeakMap<
    Diff,
    { readonly files: ReviewFiles; readonly notice: string | null; readonly result: Diff }
  >();
  return (diff: Diff, files: ReviewFiles, notice: string | null, apply: () => Diff): Diff => {
    const previous = applied.get(diff);
    if (previous && previous.notice === notice && hasSameTotals(previous.files, files)) {
      return previous.result;
    }
    const result = apply();
    applied.set(diff, { files, notice, result });
    return result;
  };
}
