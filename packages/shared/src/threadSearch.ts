// A typed straight apostrophe or double quote finds a curly one: iOS keyboards type "’" and "“”".
const FOLDABLE_CHARACTER = /[ς‘’“”]/;
const foldCharacters = (text: string) =>
  FOLDABLE_CHARACTER.test(text)
    ? text.replace(/ς/g, "σ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    : text;

// Lowercasing İ adds a combining dot, the only case change that alters length. Fold it to i to keep source offsets.
const foldThreadSearchCase = (text: string) =>
  foldCharacters(text.replaceAll("İ", "i").toLowerCase());

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A decomposed match must end on a whole character: ᄒ+ᅡ (하) is also how ᄒ+ᅡ+ᆫ (한) starts.
const WHOLE_CHARACTER_END = "(?![\\p{M}\\u1160-\\u11FF\\uD7B0-\\uD7FF])";
// A mark continues only into marks, a final jamo into marks or finals, a vowel jamo into vowels or finals too.
const wholeCharacterEndFor = (text: string) =>
  /[\u1160-\u11A7\uD7B0-\uD7CA]$/u.test(text)
    ? WHOLE_CHARACTER_END
    : /[\u11A8-\u11FF\uD7CB-\uD7FF]$/u.test(text)
      ? "(?![\\p{M}\\u11A8-\\u11FF\\uD7CB-\\uD7FF])"
      : /\p{M}$/u.test(text)
        ? "(?!\\p{M})"
        : "";
// As in composed text, a match never ends on a letter that the next mark (U+0300 and up) composes with.
const splitsCharacter = (text: string, end: number) =>
  text.charCodeAt(end) >= 0x300 && text.slice(end - 1, end + 1).normalize("NFC").length === 1;

interface CompiledThreadSearchQuery {
  readonly query: string;
  readonly folded: string;
  readonly pattern: RegExp | null;
}

// Callers scan every row or message segment with the same active query.
let cachedQuery: CompiledThreadSearchQuery | null = null;

function compileThreadSearchQuery(query: string): CompiledThreadSearchQuery {
  if (cachedQuery !== null && cachedQuery.query === query) return cachedQuery;
  // An accent stored as its own mark after the letter (NFD) looks the same, so match both forms.
  const forms = [
    ...new Set([query, query.normalize("NFC"), query.normalize("NFD")].map(foldThreadSearchCase)),
  ];
  const folded = forms[0]!;
  const words = folded.split(/\s+/);
  let pattern: RegExp | null = null;
  if (words.length > 1 || forms.length > 1) {
    // A leading run starts only where whitespace starts, so a miss scans each run once, not from every offset in it.
    const anchor = words[0] === "" ? "(?<!\\s)" : "";
    const alternatives = forms.map((form) => form.split(/\s+/).map(escapeRegExp).join("\\s+"));
    const decomposed = forms.indexOf(foldThreadSearchCase(query.normalize("NFD")));
    if (forms.length > 1) alternatives[decomposed] += WHOLE_CHARACTER_END;
    if (forms.length > 2) alternatives[0] += wholeCharacterEndFor(folded);
    pattern = new RegExp(`${anchor}(?:${alternatives.join("|")})`, "gu");
  }
  cachedQuery = { query, folded, pattern };
  return cachedQuery;
}

// Whitespace in the query matches any run of whitespace, as search snippets collapse it.
function scanThreadSearchOccurrences(
  text: string,
  query: string,
  offsets?: number[],
  lengths?: number[],
): number {
  if (text.length === 0 || query.length === 0) return 0;

  const foldedText = foldThreadSearchCase(text);
  const { folded: foldedQuery, pattern } = compileThreadSearchQuery(query);
  if (pattern !== null) {
    let count = 0;
    pattern.lastIndex = 0;
    for (let match = pattern.exec(foldedText); match !== null; match = pattern.exec(foldedText)) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      if (splitsCharacter(foldedText, pattern.lastIndex)) {
        // Resume inside the rejected hit: a valid match can overlap it.
        pattern.lastIndex = match.index + (foldedText.codePointAt(match.index)! > 0xffff ? 2 : 1);
        continue;
      }
      offsets?.push(match.index);
      lengths?.push(match[0].length);
      count += 1;
    }
    return count;
  }

  let count = 0;
  let cursor = 0;
  while (cursor <= foldedText.length - foldedQuery.length) {
    const offset = foldedText.indexOf(foldedQuery, cursor);
    if (offset === -1) break;
    if (!splitsCharacter(foldedText, offset + foldedQuery.length)) {
      offsets?.push(offset);
      lengths?.push(foldedQuery.length);
      count += 1;
    }
    cursor = offset + foldedQuery.length;
  }
  return count;
}

export function countThreadSearchOccurrences(text: string, query: string): number {
  return scanThreadSearchOccurrences(text, query);
}

/** Each match's offset in `text`; `lengths` receives each match's length alongside. */
export function findThreadSearchOccurrences(
  text: string,
  query: string,
  lengths?: number[],
): number[] {
  const offsets: number[] = [];
  scanThreadSearchOccurrences(text, query, offsets, lengths);
  return offsets;
}
