const MAX_REMEMBERED_DRAFTS = 50;
// Longer lines wrap anyway, so a long draft is not read to its end for its breaks.
const MAX_SCANNED_CHARACTERS = 1_000;

/** Keeps the size a client last measured for each draft, for the 50 drafts measured last. */
export function createDraftSizeMemory<Size>() {
  const sizes = new Map<string, Size>();
  return {
    get: (key: string) => sizes.get(key),
    remember: (key: string, size: Size) => {
      sizes.delete(key);
      sizes.set(key, size);
      const oldest = sizes.keys().next();
      if (sizes.size > MAX_REMEMBERED_DRAFTS && !oldest.done) sizes.delete(oldest.value);
    },
  };
}

/** The lines a draft's own breaks give it, up to `max`: the least it needs before it is measured. */
export function draftLineCount(text: string, max: number): number {
  return text.slice(0, MAX_SCANNED_CHARACTERS).split("\n", max).length;
}
