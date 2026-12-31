/**
 * The words a person asked Ping to notify them about: whole words, in any case. The server counts
 * with this and clients notify and highlight with it, so all three agree.
 */
const WORD = "[\\p{L}\\p{N}\\p{M}_]";
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Trimmed, without blanks or the same word twice, in the order they were added. */
export function cleanPingKeywords(keywords: ReadonlyArray<string>): ReadonlyArray<string> {
  const byWord = new Map<string, string>();
  for (const keyword of keywords) {
    const word = keyword.normalize("NFC").trim().replace(/\s+/gu, " ");
    if (word && !byWord.has(word.toLowerCase())) byWord.set(word.toLowerCase(), word);
  }
  return [...byWord.values()];
}

export interface PingKeywordRange {
  readonly start: number;
  readonly end: number;
}

export interface PingKeywordMatcher {
  readonly matches: (text: string) => boolean;
  readonly ranges: (text: string) => ReadonlyArray<PingKeywordRange>;
}

/** The text with its accents apart, and where each of its places is in the original. */
function decompose(text: string) {
  const decomposed = text.normalize("NFD");
  if (decomposed === text) return { decomposed, at: (index: number) => index };
  const places: number[] = [];
  let from = 0;
  // A letter with its marks: normalizing moves nothing across the edge of one.
  for (const [letter] of text.matchAll(/\P{M}\p{M}*|\p{M}+/gsu)) {
    for (let unit = letter.normalize("NFD").length; unit > 0; unit -= 1) places.push(from);
    from += letter.length;
  }
  return { decomposed, at: (index: number) => places[index] ?? text.length };
}

/** Null when there is nothing to look for. */
export function pingKeywordMatcher(keywords: ReadonlyArray<string>): PingKeywordMatcher | null {
  // Longest first, so "release notes" isn't taken for "release".
  const words = [...cleanPingKeywords(keywords)].sort((a, b) => b.length - a.length);
  if (words.length === 0) return null;
  const any = words
    .map((word) => word.normalize("NFD").split(" ").map(escape).join("\\s+"))
    .join("|");
  const source = `(?<!${WORD})(?:${any})(?!${WORD})`;
  const first = new RegExp(source, "iu");
  const every = new RegExp(source, "giu");
  return {
    matches: (text) => first.test(text.normalize("NFD")),
    ranges: (text) => {
      const { decomposed, at } = decompose(text);
      return Array.from(decomposed.matchAll(every), (match) => ({
        start: at(match.index),
        end: at(match.index + match[0].length),
      }));
    },
  };
}
