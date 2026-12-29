export interface ReviewDiffCache<Diff> {
  /** The kept diff while its text and locale are unchanged, otherwise what `parse` returns. */
  readonly getOrParse: (input: {
    readonly key: string;
    readonly text: string | null | undefined;
    readonly locale: string;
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
    { readonly text: string; readonly locale: string; readonly diff: Diff }
  >();
  let characters = 0;
  const remove = (key: string) => {
    characters -= kept.get(key)?.text.length ?? 0;
    kept.delete(key);
  };

  return {
    getOrParse: ({ key, text, locale, parse }) => {
      // A section has no text while it loads again; its kept diff may still match what arrives.
      if (!text) return options.empty;
      const previous = kept.get(key);
      const entry =
        previous?.text === text && previous.locale === locale
          ? previous
          : { text, locale, diff: parse() };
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

/**
 * Remembers the last result of applying a preview's metadata to each parsed diff. `version`
 * identifies the file totals: the server's `diffHash` covers them, so they are not compared.
 */
export function createReviewMetadataCache<Diff extends object>() {
  const applied = new WeakMap<
    Diff,
    { readonly version: unknown; readonly notice: string | null; readonly result: Diff }
  >();
  return (diff: Diff, version: unknown, notice: string | null, apply: () => Diff): Diff => {
    const previous = applied.get(diff);
    if (previous && previous.version === version && previous.notice === notice) {
      return previous.result;
    }
    const result = apply();
    applied.set(diff, { version, notice, result });
    return result;
  };
}

// File ids are scoped to one diff text, so a refresh renames every file. The occurrence index
// keeps apart entries that share a path, such as the deletion and addition of a symlink swap.
export function reviewFileKeys(files: ReadonlyArray<{ readonly path: string }>, scope = "") {
  const seen = new Map<string, number>();
  const prefix = scope ? `${scope}\0` : "";
  return files.map((file) => {
    const occurrence = seen.get(file.path) ?? 0;
    seen.set(file.path, occurrence + 1);
    return `${prefix}${occurrence}:${file.path}`;
  });
}

export function resolveReviewFileIds(
  files: ReadonlyArray<{ readonly id: string }>,
  keys: ReadonlyArray<string>,
  storedKeys: ReadonlyArray<string> | ReadonlySet<string> | undefined,
) {
  if (!storedKeys) return [];
  const stored = storedKeys instanceof Set ? storedKeys : new Set(storedKeys);
  if (stored.size === 0) return [];
  return files
    .filter((_, index) => {
      const key = keys[index];
      return key !== undefined && stored.has(key);
    })
    .map((file) => file.id);
}
