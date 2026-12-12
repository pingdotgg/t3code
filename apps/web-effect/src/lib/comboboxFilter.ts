// apps/web's combobox filter: Base UI's collator match, ignoring case, accents and punctuation.
const collator = new Intl.Collator(undefined, {
  usage: "search",
  sensitivity: "base",
  ignorePunctuation: true,
});

/**
 * Whether `text` contains `query`. Both are composed first: the match compares query-length
 * slices, so an accent stored as a separate mark (as in macOS folder names) would never line up
 * with the composed accent a keyboard types.
 */
export function comboboxContains(text: string, query: string): boolean {
  if (query === "") return true;
  const label = text.normalize("NFC");
  const needle = query.normalize("NFC");
  for (let index = 0; index <= label.length - needle.length; index += 1) {
    if (collator.compare(label.slice(index, index + needle.length), needle) === 0) return true;
  }
  return false;
}
