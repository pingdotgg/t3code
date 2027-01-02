// A typed straight apostrophe or double quote finds a curly one: iOS keyboards type "’" and "“”".
const FOLDABLE_CHARACTER = /[ς‘’“”]/;
const foldCharacters = (text: string) =>
  FOLDABLE_CHARACTER.test(text)
    ? text.replace(/ς/g, "σ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    : text;

// Lowercasing İ adds a combining dot, the only case change that alters length. Fold it to i to keep source offsets.
export const foldThreadSearchCase = (text: string) =>
  foldCharacters(text.replaceAll("İ", "i").toLowerCase());

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// İ can also be stored as I and a combining dot, which a plain i finds too.
const foldedPattern = (text: string) => escapeRegExp(text).replace(/i(?!\u0307)/g, "i\\u0307?");
// U+0130, U+212A, and curly quotes are the only non-ASCII code points that fold to ASCII under foldThreadSearchCase.
const directAsciiPattern = (text: string) =>
  escapeRegExp(text)
    .replace(/i/g, "(?:i\\u0307?|\\u0130)")
    .replace(/k/g, "[k\\u212a]")
    .replace(/'/g, "['\\u2018\\u2019]")
    .replace(/"/g, '["\\u201c\\u201d]');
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
// Devanagari nukta letters (U+0958–U+095F) are excluded from NFC composition, so neither NFC nor NFD folds both spellings.
const DEVANAGARI_NUKTA_PRECOMPOSED = new Map([
  ["\u0915\u093c", "\u0958"],
  ["\u0916\u093c", "\u0959"],
  ["\u0917\u093c", "\u095a"],
  ["\u091c\u093c", "\u095b"],
  ["\u0921\u093c", "\u095c"],
  ["\u0922\u093c", "\u095d"],
  ["\u092b\u093c", "\u095e"],
  ["\u092f\u093c", "\u095f"],
]);
const DECOMPOSED_DEVANAGARI_NUKTA = /[\u0915-\u0917\u091c\u0921\u0922\u092b\u092f]\u093c/g;
const expandDevanagariNukta = (pattern: string) =>
  pattern.replace(
    DECOMPOSED_DEVANAGARI_NUKTA,
    (pair) => `(?:${DEVANAGARI_NUKTA_PRECOMPOSED.get(pair)}|${pair})`,
  );

// As in composed text, a match never ends on a letter that the next mark (U+0300 and up) composes with.
// On unfolded text, ASCII and the 6 non-ASCII characters folding to ASCII only compose with U+0300..U+036F.
const splitsCharacter = (text: string, end: number, unfolded = false) => {
  const next = text.charCodeAt(end);
  if (!(next >= 0x300) || (unfolded && next > 0x36f)) return false;
  const pair = text.slice(end - 1, end + 1);
  if (next === 0x093c && DEVANAGARI_NUKTA_PRECOMPOSED.has(pair)) return true;
  return (unfolded ? foldThreadSearchCase(pair) : pair).normalize("NFC").length === 1;
};

// A phrase can mix "é" and "e\u0301". Expand each character independently so
// the pattern grows linearly and match offsets still refer to the source text.
function matchMixedForms(pattern: string): string {
  return pattern.replace(/\P{ASCII}/gu, (character: string, offset: number) => {
    const parts = [...character.normalize("NFD")];
    if (parts.length === 1) return character;
    const end = offset + character.length === pattern.length ? WHOLE_CHARACTER_END : "";
    const spellings = [character];
    // A prefix may already be composed, as in ê + acute for ế.
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("").normalize("NFC");
      spellings.push(escapeRegExp(prefix + parts.slice(i).join("")) + end);
    }
    return `(?:${spellings.join("|")})`;
  });
}

interface CompiledThreadSearchQuery {
  readonly query: string;
  readonly folded: string;
  readonly pattern: RegExp | null;
  /** Used when `pattern` is null and the text holds a combining dot; otherwise indexOf is faster. */
  readonly dotted: RegExp | null;
  readonly unfolded: boolean;
}

// Callers scan every row or message segment with the same active query.
let cachedQuery: CompiledThreadSearchQuery | null = null;

function compileThreadSearchQuery(query: string): CompiledThreadSearchQuery {
  if (cachedQuery !== null && cachedQuery.query === query) return cachedQuery;
  const folded = foldThreadSearchCase(query);
  // Lowercasing İ produces i plus a dot, which NFC only recomposes for uppercase I.
  const composed = foldThreadSearchCase(query.normalize("NFC").replaceAll("i\u0307", "i"));
  const decomposed = foldThreadSearchCase(query.normalize("NFD"));
  // Try decomposed first so composed İ matches the full I\u0307 instead of stopping at I.
  const forms = [...new Set([decomposed, folded, composed])];
  const words = folded.split(/\s+/);
  // 1-2 char queries hit densely in plain ASCII text, where folding it and calling indexOf beats the regex.
  const unfolded = forms.length === 1 && /^[\x00-\x7f]{3,}$/.test(folded);
  // A leading run starts only where whitespace starts, so a miss scans each run once, not from every offset in it.
  const anchor = words[0] === "" ? "(?<!\\s)" : "";
  // Expand ordinary mixed forms before nukta pairs so U+0958–U+095F aren't re-expanded into duplicate branches.
  const composedPattern = composed.includes("\u093c")
    ? matchMixedForms(composed.split(/\s+/).map(foldedPattern).join("\\s+"))
    : "";
  const nuktaPattern = composedPattern ? expandDevanagariNukta(composedPattern) : "";
  const hasDevanagariNukta = nuktaPattern !== composedPattern;
  let pattern: RegExp | null = null;
  if (unfolded) {
    pattern = new RegExp(`${anchor}${words.map(directAsciiPattern).join("\\s+")}`, "gi");
  } else if (words.length > 1 || forms.length > 1 || hasDevanagariNukta) {
    const alternatives = forms.map((form) => form.split(/\s+/).map(foldedPattern).join("\\s+"));
    if (forms.length > 1) {
      alternatives[forms.indexOf(decomposed)] += WHOLE_CHARACTER_END;
      if (forms.length > 2) alternatives[forms.indexOf(folded)] += wholeCharacterEndFor(folded);
      if (!hasDevanagariNukta) {
        const literal = alternatives[forms.indexOf(composed)]!;
        const mixed = matchMixedForms(literal);
        if (mixed !== literal) alternatives.push(mixed);
      }
    }
    if (hasDevanagariNukta) {
      if (forms.length === 1) alternatives[0] = nuktaPattern;
      else alternatives.push(nuktaPattern);
    }
    pattern = new RegExp(`${anchor}(?:${alternatives.join("|")})`, "gu");
  }
  const dotted =
    pattern === null && folded.includes("i") ? new RegExp(foldedPattern(folded), "gu") : null;
  cachedQuery = { query, folded, pattern, dotted, unfolded };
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

  const compiled = compileThreadSearchQuery(query);
  const { folded: foldedQuery, dotted, unfolded } = compiled;
  const foldedText = unfolded ? text : foldThreadSearchCase(text);
  const pattern =
    compiled.pattern ?? (dotted !== null && foldedText.includes("\u0307") ? dotted : null);
  if (pattern !== null) {
    let count = 0;
    pattern.lastIndex = 0;
    for (let match = pattern.exec(foldedText); match !== null; match = pattern.exec(foldedText)) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      if (splitsCharacter(foldedText, pattern.lastIndex, unfolded)) {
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
