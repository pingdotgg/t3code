/** Shared ranking keeps command palettes and MCP thread search consistent across surfaces. */

import type { OrchestrationV2ThreadOpens } from "@t3tools/contracts";

import { WORKTREE_BRANCH_PREFIX } from "./git.ts";

const ALPHANUMERIC = /[\p{L}\p{N}]/u;
// A vowel sign or accent; variation selectors follow emoji ("⚠️"), not letters.
const LETTER_MARK = /(?![\uFE00-\uFE0F\u{E0100}-\u{E01EF}])[\p{Mn}\p{Mc}]/u;
// Thai, Lao, Myanmar and Khmer have no spaces, so a letter after a mark stays their only word start.
const SPACELESS = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF]/;
const LOWERCASE = /\p{Ll}/u;
const UPPERCASE = /\p{Lu}/u;
const DIGIT = /\p{N}/u;
const LETTER = /\p{L}/u;
const COMBINING_MARKS = /\p{M}/gu;
// Accents with no composed form ("ẹ́", "е́") survive NFC; Indic and Thai vowel signs are not among them.
const COMBINING_ACCENTS = /[\u0300-\u036f]/g;
// A decomposed accent ("e\u0301") stays in folded text; a query is folded composed, without it.
const COMBINING_ACCENT = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\ufe20-\ufe2f]/;
const COMBINING_ACCENT_ALL = new RegExp(COMBINING_ACCENT.source, "g");
// Emoji and other symbols can be searched for, so they start words too.
const SYMBOL = /\p{So}/u;
const JOIN_CONTROL = /[\u200C\u200D]/;
const APOSTROPHE = /['’]/;
const CURLY_APOSTROPHES = /[\u2018\u2019]/g;

interface SearchField {
  /** Case- and accent-folded text, one UTF-16 unit per source unit. */
  readonly text: string;
  /** 1 where a word starts in `text`. */
  readonly wordStarts: Uint8Array;
  readonly accented: boolean;
}

export interface SearchRange {
  readonly start: number;
  readonly end: number;
}

// Thread titles, branches, and project names repeat across keystrokes; folding
// them once keeps a keystroke to plain string scans. Each keystroke reads every
// field, so the limit must hold all of them or the cache clears every time; a
// field is a few bytes per character.
const fieldCache = new Map<string, SearchField>();
const FIELD_CACHE_LIMIT = 100_000;

// Letters with a stroke or no dot do not decompose, so NFKD leaves them; each has one plain look-alike.
const STROKE_LETTERS: Readonly<Record<string, string>> = {
  ł: "l",
  ø: "o",
  đ: "d",
  ð: "d",
  ħ: "h",
  ı: "i",
};

function foldCharacter(character: string): string {
  // A typed straight apostrophe finds a curly one: iOS keyboards type "’".
  return character
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace("ς", "σ")
    .replace(/[‘’]/, "'")
    .replace(/[łøđðħı]/, (letter) => STROKE_LETTERS[letter]!);
}

/**
 * `text` with case and accents folded one UTF-16 unit at a time, so offsets
 * and word starts still read from `text` and highlights need no mapping. A
 * letter that folds to more or less than one unit ("ß", "ﬁ") stays as it is.
 */
function foldInPlace(text: string): string {
  return text
    .replace(/[\u0080-\uffff]/g, (character) => {
      const folded = foldCharacter(character);
      return folded.length === 1 ? folded : character;
    })
    .toLowerCase();
}

function stripCombiningAccents(word: string): string {
  return word.replace(COMBINING_ACCENTS, "");
}

// Chinese and Japanese text has no spaces, so each ideograph or kana starts a word.
function isCjk(character: string): boolean {
  const code = character.codePointAt(0)!;
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

// Two Chinese, Japanese, or Korean characters already make a common word.
function hasCjkWord(token: string): boolean {
  return Array.from(token).some((character) => {
    const code = character.codePointAt(0)!;
    return isCjk(character) || (code >= 0xac00 && code <= 0xd7af);
  });
}

// "किताब" does not end a word in "किताबें" or "शक्" in "शक्\u200Dति": a vowel sign, or a
// joiner before a letter, continues the word. Decomposed accents are read as their letter.
function marksContinueWord(text: string, end: number): boolean {
  const character = text[end]!;
  return (
    (LETTER_MARK.test(character) && !COMBINING_ACCENT.test(character)) ||
    (JOIN_CONTROL.test(character) && ALPHANUMERIC.test(text[end + 1] ?? ""))
  );
}

// "ताब" is not a word in "किताब": the vowel sign continues the letter before it.
function continuesWord(previous: string, character: string): boolean {
  return (
    ALPHANUMERIC.test(previous) ||
    (LETTER_MARK.test(previous) && ALPHANUMERIC.test(character) && !SPACELESS.test(character))
  );
}

/**
 * Whether `character` starts a word after `previous` and `beforePrevious`
 * ("" at the start): after a non-letter, at a camelCase or digit boundary, or
 * at any Chinese or Japanese character. The one rule for titles and messages.
 */
function isWordStart(
  beforePrevious: string,
  previous: string,
  character: string,
  next: string,
): boolean {
  // "Julius’s": a possessive or contraction does not start a word.
  const afterApostrophe = APOSTROPHE.test(previous) && ALPHANUMERIC.test(beforePrevious);
  return (
    (ALPHANUMERIC.test(character) || SYMBOL.test(character)) &&
    !afterApostrophe &&
    (previous === "" ||
      !continuesWord(previous, character) ||
      (LOWERCASE.test(previous) && UPPERCASE.test(character)) ||
      // The last capital of an acronym starts the next word: "JSONSchema".
      (UPPERCASE.test(previous) && UPPERCASE.test(character) && LOWERCASE.test(next)) ||
      DIGIT.test(previous) !== DIGIT.test(character) ||
      isCjk(character))
  );
}

// The first position at or after `from` that is not a combining accent, so an
// acronym ends before "E\u0301diteur" as it does before "Éditeur".
function skipAccents(characters: ArrayLike<string>, from: number): number {
  let position = from;
  while (position < characters.length && COMBINING_ACCENT.test(characters[position]!)) position++;
  return position;
}

function foldSearchField(source: string): SearchField {
  const wordStarts = new Uint8Array(source.length);
  const characters = Array.from(source);
  // A decomposed accent takes its letter's place, so "Cafe\u0301Tools" splits as "CaféTools" does.
  let beforePrevious = "";
  let previous = "";
  let index = 0;
  let nextPosition = 0;
  for (const [position, character] of characters.entries()) {
    // One cursor per accent run: rescanning it from every mark is quadratic.
    if (nextPosition <= position) nextPosition = skipAccents(characters, position + 1);
    const next = characters[nextPosition] ?? "";
    if (isWordStart(beforePrevious, previous, character, next)) {
      wordStarts[index] = 1;
    }
    if (!COMBINING_ACCENT.test(character) || previous === "") {
      beforePrevious = previous;
      previous = character;
    }
    index += character.length;
  }
  return { text: foldInPlace(source), wordStarts, accented: COMBINING_ACCENT.test(source) };
}

function prepareSearchField(source: string): SearchField {
  const cached = fieldCache.get(source);
  if (cached) return cached;
  // Oldest first out. A read does not re-insert: that would cost more than the
  // fold it saves, and the limit holds far more fields than a keystroke reads.
  if (fieldCache.size >= FIELD_CACHE_LIMIT) {
    fieldCache.delete(fieldCache.keys().next().value!);
  }
  const field = foldSearchField(source);
  fieldCache.set(source, field);
  return field;
}

const QUOTE_OR_SPACE = /["'`“”‘’\s]/;
const DOUBLE_QUOTE = /["“”]/;
const WHITESPACE = /\s/;

// Without the quotes and spaces around a query, so its words never start or end with a
// quote: 'fix sidebar'. A loop: a pattern for mixed runs backtracks on a long run of quotes.
function unwrapQuery(query: string): string {
  let start = 0;
  let end = query.length;
  while (start < end && QUOTE_OR_SPACE.test(query[start]!)) start++;
  while (end > start && QUOTE_OR_SPACE.test(query[end - 1]!)) end--;
  return query.slice(start, end);
}

/** Double quotes around the whole query ask for its words together, as typed: "fix sidebar". */
function isExactQuery(query: string): boolean {
  const trimmed = query.trim();
  return trimmed.length > 2 && DOUBLE_QUOTE.test(trimmed[0]!) && DOUBLE_QUOTE.test(trimmed.at(-1)!);
}

/** `text` folded like a query's words, with its quotes kept and whitespace collapsed. */
export function foldWords(text: string): string {
  return foldInPlace(text.normalize("NFC"))
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .join(" ");
}

function foldQueryWords(query: string): string {
  return foldWords(unwrapQuery(query));
}

/**
 * Folded, whitespace-collapsed query; empty when there is nothing to match.
 * An exact query keeps straight double quotes around its words, so scoring sees it.
 */
export function foldSearchQuery(query: string): string {
  const words = foldQueryWords(query);
  return words.length > 0 && isExactQuery(query) ? `"${words}"` : words;
}

/** The words of a folded exact query, or null when the query is not exact. */
function exactPhrase(normalizedQuery: string): string | null {
  return normalizedQuery.length > 2 && normalizedQuery[0] === '"' && normalizedQuery.endsWith('"')
    ? normalizedQuery.slice(1, -1)
    : null;
}

function wordEnd(field: SearchField, index: number): number {
  let end = field.accented ? skipAccents(field.text, index + 1) : index + 1;
  while (end < field.text.length && !field.wordStarts[end] && ALPHANUMERIC.test(field.text[end]!)) {
    end = field.accented ? skipAccents(field.text, end + 1) : end + 1;
  }
  return end;
}

// One substitution, insertion, deletion, or swap of neighbours; with
// `swapOnly`, only a swap.
function withinOneEdit(left: string, right: string, swapOnly: boolean): boolean {
  if (Math.abs(left.length - right.length) > (swapOnly ? 0 : 1)) return false;
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index++;
  const restLeft = left.slice(index);
  const restRight = right.slice(index);
  const swapped =
    restLeft.length > 1 &&
    restLeft[0] === restRight[1] &&
    restLeft[1] === restRight[0] &&
    restLeft.slice(2) === restRight.slice(2);
  if (swapOnly) return swapped;
  return (
    swapped ||
    restLeft === restRight ||
    restLeft.slice(1) === restRight.slice(1) ||
    restLeft.slice(1) === restRight ||
    restLeft === restRight.slice(1)
  );
}

const WHOLE_WORD = 1;
// The bonus for a field equal to the whole query lifts a whole word to this.
const WHOLE_NAME = 1.5;
const MID_WORD = 0.3;
const TYPO = 0.45;
// Whole words typed together are exact, so they rank with typos and above
// mid-word hits, though below a match at a word start.
const JOINED_WORDS = 0.6;

interface TokenMatch extends SearchRange {
  readonly score: number;
  /** Separate ranges, for words typed together. */
  readonly letters?: ReadonlyArray<SearchRange>;
}

/**
 * Mid-word hits need four or more characters and `midWord`, so "del" does not find "model".
 * Typos preserve the first letter except for swaps; short tokens allow fewer edits to limit noise.
 * Numbers never match with a typo because different pull request numbers must stay distinct.
 */
function matchToken(
  field: SearchField,
  token: string,
  typos: boolean,
  isPrimary: boolean,
  midWord: boolean,
): TokenMatch | null {
  if (token.length === 0) return null;
  let best: TokenMatch | null = null;
  let ownBoundary: boolean | undefined;
  for (
    let index = field.text.indexOf(field.accented ? token[0]! : token);
    index !== -1;
    index = field.text.indexOf(field.accented ? token[0]! : token, index + 1)
  ) {
    const end = field.accented ? wordEndAt(field.text, token, index) : index + token.length;
    if (end === -1) continue;
    // A token that opens with punctuation (".ts") brings its own boundary, as in messages.
    if (
      field.wordStarts[index] ||
      (ownBoundary ??= !ALPHANUMERIC.test(token[0]!) && !SYMBOL.test(token[0]!))
    ) {
      // Whole when the match ends where a word ends: "t3c" is a prefix of
      // "t3code", ".ts" whole in "index.ts" but a prefix in "parser.tsx".
      const whole =
        end >= field.text.length ||
        (!marksContinueWord(field.text, end) &&
          (field.wordStarts[end] === 1 || !ALPHANUMERIC.test(field.text[end]!)));
      let runEnd = index + token.length;
      for (
        let at = end;
        at < field.text.length &&
        (ALPHANUMERIC.test(field.text[at]!) || marksContinueWord(field.text, at));
        runEnd++
      )
        at = field.accented ? skipAccents(field.text, at + 1) : at + 1;
      const score = whole ? WHOLE_WORD : 0.7 + (0.2 * token.length) / (runEnd - index);
      if (best === null || score > best.score) {
        best = { score, start: index, end };
      }
      if (score === WHOLE_WORD) return best;
    } else if (midWord && token.length >= 4 && best === null) {
      best = { score: MID_WORD, start: index, end };
    }
  }
  // Joined words are exact, so they count without the typo pass: a strong
  // match elsewhere must not hide "VS Code" for "vscode".
  if ((best === null || best.score <= MID_WORD) && isPrimary) {
    const joined = matchJoinedWords(field, token);
    if (joined) return joined;
  }
  if ((best !== null && best.score > MID_WORD) || !typos || token.length < 3) return best;
  // Numbers skip typos to keep pull requests distinct. Words with digits ("t3code") do not.
  if (LETTER.test(token)) {
    const next = (at: number) => (field.accented ? skipAccents(field.text, at + 1) : at + 1);
    for (let index = 0; index < field.text.length; index++) {
      if (!field.wordStarts[index]) continue;
      // People rarely mistype the first letter, so a typo keeps it, unless it
      // swaps the first two of a longer word ("ing" is not "nig…").
      const first = field.text[index];
      const firstLetterKept =
        first === token[0] ||
        (token.length > 3 && first === token[1] && field.text[next(index)] === token[0]);
      if (!firstLetterKept) continue;
      // The whole run, across camelCase joins: "githbu" is "GitHub". `ends`
      // maps each letter to its source end, after any decomposed accent.
      let word = first!;
      const ends = [next(index)];
      for (let at = ends[0]!; at < field.text.length && ALPHANUMERIC.test(field.text[at]!);) {
        word += field.text[at];
        at = next(at);
        ends.push(at);
      }
      // Short tokens forgive a swapped pair or one missing letter ("srv" for
      // "serv…"); any other edit of a three- or four-letter word matches too
      // much ("cron" would find every "con…").
      const short = token.length <= 4;
      // The same length first, so "githbu" highlights all of "GitHub".
      const lengths = short
        ? [token.length, token.length + 1]
        : [token.length, token.length - 1, token.length + 1];
      for (const length of lengths) {
        if (length > word.length) continue;
        const prefix = word.slice(0, length);
        if (withinOneEdit(token, prefix, short && length === token.length)) {
          return { score: TYPO, start: index, end: ends[length - 1]! };
        }
      }
    }
  }
  return best;
}

/**
 * Short words followed by a short prefix are noise inside a title ("inth" in "in thread").
 * Allow them at its start ("t3co"), before three letters ("gomod"), or a whole word ("vscode").
 */
function matchJoinedWords(field: SearchField, token: string): TokenMatch | null {
  const prefixEnd = (at: number, end: number, text: string) => {
    if (!field.accented) {
      return text.length <= end - at && field.text.startsWith(text, at) ? at + text.length : -1;
    }
    const matchEnd = wordEndAt(field.text, text, at);
    return matchEnd !== -1 && matchEnd <= end ? matchEnd : -1;
  };
  const plainWord = (start: number, end: number) => {
    const slice = field.text.slice(start, end);
    return field.accented ? slice.replace(COMBINING_ACCENT_ALL, "") : slice;
  };
  for (
    let start = field.text.indexOf(token[0]!);
    start !== -1;
    start = field.text.indexOf(token[0]!, start + 1)
  ) {
    if (!field.wordStarts[start]) continue;
    const runs: SearchRange[] = [];
    let at = start;
    let rest = token;
    while (rest.length > 0 && at < field.text.length) {
      const end = wordEnd(field, at);
      const matchEnd = prefixEnd(at, end, rest);
      const word = matchEnd === -1 ? plainWord(at, end) : "";
      if (matchEnd !== -1) {
        runs.push({ start: at, end: matchEnd });
        rest = "";
      } else if (rest.startsWith(word)) {
        runs.push({ start: at, end });
        rest = rest.slice(word.length);
        at = end;
        // "dont" ends in the letters after the apostrophe of "Don't"; a longer query
        // ("vscodesettings" for "VS Code's settings") goes on at the next word.
        const endsAfterApostrophe =
          field.text[at] === "'" &&
          at + 1 < field.text.length &&
          prefixEnd(at + 1, wordEnd(field, at + 1), rest) !== -1;
        if (endsAfterApostrophe) at++;
        else while (at < field.text.length && !field.wordStarts[at]) at++;
      } else {
        break;
      }
    }
    const last = runs.at(-1);
    if (rest.length > 0 || last === undefined || runs.length < 2) continue;
    if (
      last.end === wordEnd(field, last.start) ||
      plainWord(last.start, last.end).length >= 3 ||
      start === field.wordStarts.indexOf(1) ||
      runs.slice(0, -1).every((run) => plainWord(run.start, run.end).length >= 3)
    ) {
      return { score: JOINED_WORDS, start, end: last.end, letters: runs };
    }
  }
  return null;
}

interface WeightedSearchField {
  readonly value: string;
  /** `value` folded; set on first use, so fields kept across keystrokes fold once. */
  prepared?: SearchField;
  readonly weight: number;
  /** Only a whole-word match counts, as for a short query against keywords. */
  readonly wholeWords?: boolean;
  /**
   * Only a match at a word start counts, without typos: hidden keywords that
   * matched loosely would list results the user cannot see why for.
   */
  readonly keyword?: boolean;
  /**
   * Where the thread lives (project, environment): it helps a match, but a
   * word start there does not make the match strong, so it never turns off
   * joined words or typos for the titles.
   */
  readonly context?: boolean;
  /**
   * A token of four or more letters may match inside a word here. Only thread
   * titles allow it: inside a command name or a branch it reads as junk
   * ("arch" in "Search").
   */
  readonly midWord?: boolean;
}

interface SearchFieldsMatch {
  /** Roughly 0.3 (inside a word) to 1.5 (exact title). */
  readonly quality: number;
  /**
   * Every non-filler token has three or more characters and matched a whole word at full
   * weight, before phrase bonuses. Optional filler words don't count either way.
   */
  readonly wholeWords: boolean;
  /** Every token matched at a word start, without a typo. */
  readonly strong: boolean;
  /** Source ranges matched in the first field, for highlighting. */
  readonly primaryRanges: ReadonlyArray<SearchRange>;
  /** True when every non-filler token matched in the first (title) field. */
  readonly primaryMatchedAll?: boolean;
}

function preparedField(weighted: WeightedSearchField): SearchField {
  return (weighted.prepared ??= prepareSearchField(weighted.value));
}

const FILLER_WORDS = new Set(["a", "an", "and", "for", "in", "of", "on", "the", "to", "with"]);

// Sorted, with overlapping ranges joined.
function mergeRanges(ranges: ReadonlyArray<SearchRange>): SearchRange[] {
  const merged: SearchRange[] = [];
  for (const range of [...ranges].sort((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

// A keystroke scores every thread for one query, so its tokens are split once.
let lastQuery:
  | { readonly query: string; readonly tokens: string[]; readonly fillerOptional: boolean }
  | undefined;

function queryTokens(normalizedQuery: string) {
  if (lastQuery?.query !== normalizedQuery) {
    const tokens = normalizedQuery.split(" ").filter((token) => token.length > 0);
    // A phrase-style query ("fix the sidebar") carries filler words a name may
    // leave out; they count where they match but are not required.
    lastQuery = {
      query: normalizedQuery,
      tokens,
      fillerOptional: tokens.some((token) => !FILLER_WORDS.has(token)),
    };
  }
  return lastQuery;
}

// Where `word` ends when it is at `at` in folded `text`, or -1. A separate accent
// inside the word is skipped: "resume" is at "re\u0301sume\u0301". Only marks the word
// does not hold are skipped, and only after a letter, so a run of marks is read once.
function wordEndAt(text: string, word: string, at: number): number {
  let end = at;
  let afterLetter = false;
  for (let index = 0; index < word.length; index++) {
    while (
      afterLetter &&
      end < text.length &&
      word[index] !== text[end] &&
      COMBINING_ACCENT.test(text[end]!)
    ) {
      end++;
    }
    if (word[index] !== text[end]) return -1;
    if (!COMBINING_ACCENT.test(text[end]!)) afterLetter = ALPHANUMERIC.test(text[end]!);
    end++;
  }
  return afterLetter ? skipAccents(text, end) : end;
}

// Where `words` sit side by side in `field` as whole words, whatever whitespace is between them.
function findWholePhrase(field: SearchField, words: ReadonlyArray<string>): SearchRange | null {
  const { text } = field;
  const first = words[0]!;
  // A phrase that opens with punctuation ("#12 fix") brings its own boundary, as a token does.
  const ownBoundary = !ALPHANUMERIC.test(first[0]!) && !SYMBOL.test(first[0]!);
  for (
    let start = text.indexOf(first[0]!);
    start !== -1;
    start = text.indexOf(first[0]!, start + 1)
  ) {
    if (!field.wordStarts[start] && !ownBoundary) continue;
    let end = wordEndAt(text, first, start);
    for (let word = 1; word < words.length && end !== -1; word++) {
      let separator = end;
      while (separator < text.length && COMBINING_ACCENT.test(text[separator]!)) separator++;
      let next = separator;
      while (next < text.length && WHITESPACE.test(text[next]!)) next++;
      end = next > separator ? wordEndAt(text, words[word]!, next) : -1;
    }
    if (end === -1) continue;
    // A separate accent belongs to the last word: "cafe" does not end a word in "caféteria".
    while (end < text.length && COMBINING_ACCENT.test(text[end]!)) end++;
    const endsWord =
      end >= text.length ||
      (!marksContinueWord(text, end) &&
        (field.wordStarts[end] === 1 || !ALPHANUMERIC.test(text[end]!)));
    if (endsWord) return { start, end };
  }
  return null;
}

/**
 * An exact query: one field must hold its words together as typed, as whole
 * words. Typos, joined words, mid-word hits and optional filler do not count.
 */
function matchExactPhrase(
  phrase: string,
  fields: ReadonlyArray<WeightedSearchField>,
): SearchFieldsMatch | null {
  // An empty word would match everywhere, and loop forever in `findWholePhrase`.
  const words = phrase.split(" ").filter((word) => word.length > 0);
  if (words.length === 0) return null;
  let best = 0;
  let bestNonContext = false;
  let primaryRange: SearchRange | undefined;
  for (const [position, weighted] of fields.entries()) {
    if (weighted.value.length === 0) continue;
    const range = findWholePhrase(preparedField(weighted), words);
    if (range === null) continue;
    if (weighted.weight > best) {
      best = weighted.weight;
      bestNonContext = !weighted.context;
    } else if (weighted.weight === best && !weighted.context) {
      bestNonContext = true;
    }
    if (position === 0) primaryRange = range;
  }
  if (best === 0) return null;
  const wholeName =
    primaryRange?.start === 0 && primaryRange.end === preparedField(fields[0]!).text.length;
  const bonus = wholeName
    ? WHOLE_NAME - WHOLE_WORD
    : primaryRange !== undefined && words.length > 1
      ? 0.25
      : 0;
  return {
    quality: best + bonus,
    wholeWords: best >= WHOLE_WORD,
    strong: bestNonContext,
    primaryRanges: primaryRange ? [primaryRange] : [],
    primaryMatchedAll: primaryRange !== undefined,
  };
}

/**
 * Every query token must match some field. Quality is the mean of each token's
 * best weighted match, plus a bonus when the first field holds the whole query
 * as a phrase or equals it.
 */
function matchSearchFields(
  normalizedQuery: string,
  fields: ReadonlyArray<WeightedSearchField>,
  options?: { readonly typos?: boolean },
): SearchFieldsMatch | null {
  if (normalizedQuery.length === 0) return null;
  const phrase = exactPhrase(normalizedQuery);
  if (phrase !== null) return matchExactPhrase(phrase, fields);
  const primary = fields[0]?.value ? preparedField(fields[0]) : undefined;
  // An empty token would match everywhere, and loop forever in `matchToken`.
  const { tokens, fillerOptional } = queryTokens(normalizedQuery);
  if (tokens.length === 0) return null;
  const primaryRanges: SearchRange[] = [];
  let total = 0;
  let counted = 0;
  let notWhole = false;
  let strong = true;
  let primaryMatchedAll = true;
  for (const token of tokens) {
    let best = 0;
    let bestPrimary: TokenMatch | null = null;
    let atWordStart = false;
    for (const weighted of fields) {
      if (weighted.value.length === 0) continue;
      const { weight, wholeWords, keyword, context, midWord } = weighted;
      const field = preparedField(weighted);
      if (best >= weight && field !== primary && atWordStart) continue;
      const typos = (options?.typos ?? false) && !keyword;
      // Joined words only count in the name.
      const match = matchToken(field, token, typos, field === primary, midWord ?? false);
      if (match === null || match.score < (wholeWords ? WHOLE_WORD : keyword ? 0.7 : 0)) continue;
      if (field === primary) bestPrimary = match;
      if (match.score >= 0.7 && !context) atWordStart = true;
      if (match.score * weight > best) best = match.score * weight;
    }
    if (best === 0) {
      if (fillerOptional && FILLER_WORDS.has(token)) continue;
      return null;
    }
    strong &&= atWordStart;
    if (!fillerOptional || !FILLER_WORDS.has(token)) {
      primaryMatchedAll &&= bestPrimary !== null && bestPrimary.score >= 0.7;
    }
    if (bestPrimary) primaryRanges.push(...(bestPrimary.letters ?? [bestPrimary]));
    total += best;
    counted += 1;
    // Optional filler never decides the whole-word tier; a query of only filler never earns it.
    if (FILLER_WORDS.has(token)) notWhole ||= !fillerOptional;
    else notWhole ||= token.length < PICK_PREFIX_MIN_LENGTH || best < WHOLE_WORD;
  }
  let quality = total / counted;
  if (primary?.accented) {
    const exact = wordEndAt(primary.text, normalizedQuery, 0) === primary.text.length;
    let start = !exact && tokens.length > 1 ? primary.text.indexOf(normalizedQuery[0]!) : -1;
    while (start !== -1 && wordEndAt(primary.text, normalizedQuery, start) === -1)
      start = primary.text.indexOf(normalizedQuery[0]!, start + 1);
    quality += exact ? WHOLE_NAME - WHOLE_WORD : start !== -1 ? 0.25 : 0;
  } else if (primary) {
    if (primary.text === normalizedQuery) quality += WHOLE_NAME - WHOLE_WORD;
    else if (tokens.length > 1 && primary.text.includes(normalizedQuery)) quality += 0.25;
  }
  return {
    quality,
    wholeWords: !notWhole,
    strong,
    primaryRanges: mergeRanges(primaryRanges),
    primaryMatchedAll: primaryRanges.length > 0 && primaryMatchedAll,
  };
}

// A two-letter Latin substring of a message is noise rather than a match.
const MESSAGE_TOKEN_MIN_LENGTH = 3;

/**
 * Keep accents: the server index folds Latin accents, and stripping marks breaks Korean/Japanese.
 * Every `long` token must match; `short` tokens only narrow hits. No long tokens means no search.
 * Two CJK characters count as long.
 */
export function messageSearchTokens(query: string): {
  readonly long: ReadonlyArray<string>;
  readonly short: ReadonlyArray<string>;
  /** Every token, in the order typed. */
  readonly words: ReadonlyArray<string>;
  /** The query is in double quotes: only its words together, as typed, match. */
  readonly exact: boolean;
} {
  const tokens = unwrapQuery(query)
    // The index stores apostrophes straight, as `indexedMessageText` writes them.
    .replace(CURLY_APOSTROPHES, "'")
    .normalize("NFC")
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  const searchable = (token: string) => {
    const length = Array.from(token).length;
    return length >= MESSAGE_TOKEN_MIN_LENGTH || (length === 2 && hasCjkWord(token));
  };
  return {
    long: tokens.filter(searchable),
    short: tokens.filter((token) => !searchable(token)),
    words: tokens,
    exact: isExactQuery(query),
  };
}

/**
 * The most whitespace between two words of an exact query in a message: a line
 * break and its indentation. The server's index reads only hits that close, so
 * the matcher must not accept more.
 */
export const EXACT_PHRASE_GAP = 16;
/** The most decomposed accents on the last letter of a phrase's word: "ệ" is two. */
export const PHRASE_WORD_ACCENTS = 3;

// Decomposed accents stay in folded text. Only a letter takes them, so a run of marks
// is read once from where a word ends rather than from each mark in it.
const accents = (most: string) => `(?:(?<=[\\p{L}\\p{N}])${COMBINING_ACCENT.source}{1,${most}})?`;
const between = accents(String(PHRASE_WORD_ACCENTS));

/**
 * The separate accents the server's index (SQLite's `remove_diacritics 1`) drops. Search
 * reads any run of them as part of the letter before it: "resume" in "résumé".
 * The index keeps other marks, so a word holding one inside is never a hit.
 */
export const INDEX_DROPPED_ACCENTS =
  "\u0300\u0301\u0302\u0303\u0304\u0306\u0307\u0308\u0309\u030a\u030b\u030c\u030f\u0311\u031b\u0323\u0324\u0325\u0326\u0327\u0328\u032d\u032e\u0330\u0331";
const DROPPED_ACCENT = new RegExp(`[${INDEX_DROPPED_ACCENTS}]`);
const inside = `(?:(?<=[\\p{L}\\p{N}])${DROPPED_ACCENT.source}+)?`;

// `word` as a pattern that also reads it with dropped accents on its letters.
function accentedWordPattern(word: string): string {
  return Array.from(word, (character) => character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(
    inside,
  );
}

// Whitespace without a blank line: find in thread searches each paragraph apart.
const WITHIN_PARAGRAPH_GAP = String.raw`(?=\s)[^\S\n]*(?:\n[^\S\n]*)?`;
const NO_BLANK_LINE = String.raw`(?![^\S\n]*\n[^\S\n]*\n)`;

// An exact pattern leaves word boundaries to `findPhrase`.
function wordsTogether(words: ReadonlyArray<string>, exact: boolean): RegExp | null {
  // A word that folds to nothing would match anywhere.
  if (words.length < 2 || words.some((word) => word.length === 0)) return null;
  const escaped = words.map(accentedWordPattern);
  return exact
    ? new RegExp(
        `${escaped.join(`${between}${NO_BLANK_LINE}\\s{1,${EXACT_PHRASE_GAP}}`)}${accents("")}`,
        "giu",
      )
    : new RegExp(
        `(?<![\\p{L}\\p{N}])${escaped.join(`${between}${WITHIN_PARAGRAPH_GAP}`)}${between}(?!${COMBINING_ACCENT.source}*[\\p{L}\\p{N}])`,
        "giu",
      );
}

/**
 * Finds the query's words side by side as whole words, whatever whitespace is
 * between them, ignoring case and accents; null for a single word. An exact
 * query allows EXACT_PHRASE_GAP of whitespace between two words.
 */
function messagePhraseFinder(query: string) {
  const { words, exact } = messageSearchTokens(query);
  const phrase = wordsTogether(words, exact);
  // Accents typed or left out still read as written together: "cafe open"
  // in "Café open".
  const foldedPhrase = wordsTogether(
    words.map((word) => stripCombiningAccents(foldInPlace(word))),
    exact,
  );
  const queryNonAscii = NON_ASCII.test(query);
  // Apostrophes are straight in the query, and straightening keeps offsets.
  const straight = (value: string) => value.replace(CURLY_APOSTROPHES, "'");
  return (text: string, plain: string, folded: () => string): SearchRange | null =>
    (phrase && findPhrase(text, straight(plain), phrase)) ??
    (foldedPhrase && (queryNonAscii || NON_ASCII.test(text))
      ? findPhrase(text, straight(folded()), foldedPhrase)
      : null);
}

// "İ" lowercases to two units, which would shift every offset after it.
function lowerInPlace(text: string): string {
  const lower = text.toLowerCase();
  return lower.length === text.length ? lower : foldInPlace(text);
}

/**
 * Where the query's words are written together in `text`, as message search
 * reads them: whole words, ignoring case and accents; null for a single word.
 */
export function findMessagePhrase(text: string, query: string): SearchRange | null {
  return messagePhraseFinder(query)(text, lowerInPlace(text), () => foldInPlace(text));
}

/** Whether `range` of `text` is a whole word, as message search ranks a hit. */
export function isMessageWordAt(text: string, range: SearchRange): boolean {
  return startsWordAt(text, range.start) && makeWordEndCheck(text)(range.end);
}

/** Whether `range` of `text` starts a word, as message search ranks a prefix hit. */
export function isMessageWordStartAt(text: string, range: SearchRange): boolean {
  return startsWordAt(text, range.start);
}

// Words written together, as typed, rank above the same words apart, as in
// titles; words near each other rank above words far apart.
const MESSAGE_PHRASE_BONUS = 0.25;
const MESSAGE_NEAR_BONUS = 0.1;
// About what a result row shows.
const MESSAGE_NEAR_SPAN = 60;

export function isMessagePhraseMatch(quality: number | undefined): boolean {
  return (quality ?? 0) >= 1 + MESSAGE_PHRASE_BONUS;
}

const NON_ASCII = /[\u0080-\uffff]/;
// A message token shorter than this must start a word: "fts" is not in "drafts".
const MESSAGE_WORD_START_LENGTH = 4;
const MESSAGE_PREFIX = 0.8;
// A camelCase or digit-transition segment ("Compiler" in "turbopackRustReactCompiler")
// still counts as a strong match, just below a standalone word ("the compiler").
const MESSAGE_SUBWORD = 0.9;

// Only letter-to-letter camelCase joins ("Compiler" in "turbopackRustReactCompiler")
// count as sub-words; digit boundaries ("pnpm12", SHA prefixes) stay whole words.
function isStandaloneWordStart(text: string, index: number): boolean {
  const character = text[index]!;
  if (!LETTER.test(character) || isCjk(character) || SPACELESS.test(character)) return true;
  if (index === 0) return true;
  const previousIndex = skipAccentsBack(text, index - 1);
  const previous = text[previousIndex] ?? "";
  return previous === "" || !LETTER.test(previous);
}

function isStandaloneWordEnd(text: string, end: number): boolean {
  const lastIndex = skipAccentsBack(text, end - 1);
  const last = text[lastIndex] ?? "";
  if (!LETTER.test(last) || isCjk(last) || SPACELESS.test(last)) return true;
  const after = skipAccents(text, end);
  if (after >= text.length) return true;
  const next = text[after]!;
  return !LETTER.test(next) || isCjk(next) || SPACELESS.test(next);
}

// The last position at or before `from` that is not a combining accent, keeping
// index 0 for leading marks as `foldSearchField` does so "Cafe\u0301Tools" splits like "CaféTools".
function skipAccentsBack(text: string, from: number): number {
  let position = from;
  while (position > 0 && COMBINING_ACCENT.test(text[position]!)) position--;
  return position;
}

function startsWordAt(text: string, index: number): boolean {
  const character = text[index]!;
  // A token that opens with punctuation (such as ".ts") brings its own boundary.
  if (!ALPHANUMERIC.test(character) && !SYMBOL.test(character)) return true;
  const previousIndex = skipAccentsBack(text, index - 1);
  return isWordStart(
    text[skipAccentsBack(text, previousIndex - 1)] ?? "",
    text[previousIndex] ?? "",
    character,
    text[skipAccents(text, index + 1)] ?? "",
  );
}

// Whether a word ends right before an index of `text`. Decomposed accents there belong
// to the letter before them, so "cafe" ends a word in "Café" but not "Caféteria". The
// accent run around the last index is kept, so hits inside one run scan it once.
function makeWordEndCheck(text: string) {
  let run = { start: 0, end: -1 };
  const isAccent = (index: number) => COMBINING_ACCENT.test(text[index] ?? "");
  return (end: number) => {
    if (!isAccent(end) && !isAccent(end - 1)) {
      return (
        end >= text.length ||
        (!marksContinueWord(text, end) &&
          (!ALPHANUMERIC.test(text[end]!) || startsWordAt(text, end)))
      );
    }
    if (end < run.start || end > run.end) {
      let start = end;
      while (isAccent(start - 1)) start--;
      let after = end;
      while (isAccent(after)) after++;
      run = { start, end: after };
    }
    const next = text[run.end];
    if (next === undefined) return true;
    if (marksContinueWord(text, run.end)) return false;
    if (!ALPHANUMERIC.test(next)) return true;
    // As in `foldSearchField`, the accented letter stands before the next one: "CaféTools".
    return isWordStart(
      text[run.start - 2] ?? "",
      text[run.start - 1] ?? "",
      next,
      text[run.end + 1] ?? "",
    );
  };
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;

// Where the Markdown headings outside fenced code end: a heading renders as its own
// block, so a phrase cannot run from it into the next line.
function headingLineEnds(text: string): Set<number> {
  const ends = new Set<number>();
  // The open fence's marker, empty outside fenced code.
  let fence = "";
  let start = 0;
  for (const line of text.split("\n")) {
    const opener = FENCE.exec(line)?.[1];
    if (fence !== "") {
      if (opener !== undefined && opener[0] === fence[0] && opener.length >= fence.length) {
        fence = "";
      }
    } else if (opener !== undefined) {
      fence = opener;
    } else if (HEADING.test(line)) {
      ends.add(start + line.length);
    }
    start += line.length + 1;
  }
  return ends;
}

// Where a phrase sits in `text` at or after `from` as whole words, by the rule single
// words follow: "JSON" is a word in "JSONSchema". `searched` is `text` folded in place.
function findPhrase(text: string, searched: string, pattern: RegExp, from = 0): SearchRange | null {
  pattern.lastIndex = from;
  const endsWordAt = makeWordEndCheck(text);
  let headingEnds: Set<number> | undefined;
  const crossesHeading = (start: number, end: number) => {
    for (let index = text.indexOf("\n", start); index !== -1 && index < end;) {
      if ((headingEnds ??= headingLineEnds(text)).has(index)) return true;
      index = text.indexOf("\n", index + 1);
    }
    return false;
  };
  for (let match = pattern.exec(searched); match !== null; match = pattern.exec(searched)) {
    const end = match.index + match[0].length;
    if (startsWordAt(text, match.index) && endsWordAt(end) && !crossesHeading(match.index, end)) {
      return { start: match.index, end };
    }
    // A whole character on: from an emoji's second half the pattern finds this match again.
    pattern.lastIndex = match.index + (searched.codePointAt(match.index)! > 0xffff ? 2 : 1);
  }
  return null;
}

// A commit SHA or UUID part: seven or more hex characters with a digit.
const HEX_ID = /^(?=[a-f]*\d)[0-9a-f]{7,}$/i;

function makeInteriorHexHitCheck(text: string) {
  // The letters-and-digits run around the hit, kept for later hits in the
  // same run: rescanning it per hit is quadratic in a long run ("0000" in a
  // hex dump).
  let run = { start: 0, end: -1, hex: false };
  return (index: number, hitEnd: number) => {
    if (hitEnd > run.end) {
      let start = index;
      while (start > 0 && ALPHANUMERIC.test(text[start - 1]!)) start--;
      let end = hitEnd;
      while (end < text.length && ALPHANUMERIC.test(text[end]!)) end++;
      run = { start, end, hex: HEX_ID.test(text.slice(start, end)) };
    }
    return run.hex && run.start < index;
  };
}

// Every place `token` starts in `searched`, as `indexOf` finds them; a pattern also
// finds a token with decomposed accents inside it.
function* tokenHits(searched: string, token: string | RegExp): Generator<SearchRange> {
  if (typeof token === "string") {
    for (let index = searched.indexOf(token); index !== -1;) {
      yield { start: index, end: index + token.length };
      index = searched.indexOf(token, index + 1);
    }
    return;
  }
  token.lastIndex = 0;
  for (let match = token.exec(searched); match !== null; match = token.exec(searched)) {
    yield { start: match.index, end: match.index + match[0].length };
    token.lastIndex = match.index + (searched.codePointAt(match.index)! > 0xffff ? 2 : 1);
  }
}

// Where `token` best sits in `folded`, a fold of `text`: every place it is a
// whole word, else a word start, else inside a word. Hits past the start of a
// hex ID do not count ("cafe" in "7cafe52bb8"), though a pasted SHA prefix
// does.
function findMessageToken(
  text: string,
  folded: string,
  token: string | RegExp,
  firstOnly: boolean,
): { readonly at: ReadonlyArray<number>; readonly quality: number } | null {
  let quality = 0;
  let at: number[] = [];
  const isInteriorHexHit = makeInteriorHexHitCheck(text);
  const endsWordAt = makeWordEndCheck(text);
  for (const { start: index, end } of tokenHits(folded, token)) {
    if (isInteriorHexHit(index, end)) continue;
    const found = !startsWordAt(text, index)
      ? MID_WORD
      : !endsWordAt(end)
        ? MESSAGE_PREFIX
        : isStandaloneWordStart(text, index) && isStandaloneWordEnd(text, end)
          ? 1
          : MESSAGE_SUBWORD;
    if (found > quality) {
      quality = found;
      at = [index];
      if (firstOnly && quality === 1) return { at, quality };
    } else if (!firstOnly && found === quality) {
      at.push(index);
    }
  }
  return at.length === 0 ? null : { at, quality };
}

export interface MessageMatch {
  /**
   * 1 when every searched word is a whole word, MESSAGE_PREFIX when one only
   * starts a word ("mode" in "model"), MID_WORD when one only appears inside
   * words, plus MESSAGE_PHRASE_BONUS when the words are written together as
   * typed, else MESSAGE_NEAR_BONUS when they sit within a row's width.
   */
  readonly quality: number;
  /** Where a snippet should start to show the match. */
  readonly offset: number;
}

/**
 * Grades messages against a query, so message hits rank like titles: null
 * when a token is missing or a short one never starts a word ("fts" in
 * "drafts"). Case and accents are ignored, as in the server's index. The
 * query is prepared once, since the server grades thousands of hits for it.
 */
export function messageMatcher(query: string): (text: string) => MessageMatch | null {
  const { long, short, words, exact } = messageSearchTokens(query);
  const tokens = [...long, ...short].map((token) => {
    const folded = stripCombiningAccents(foldInPlace(token));
    return {
      token,
      folded,
      accented: new RegExp(accentedWordPattern(folded), "gu"),
      nonAscii: NON_ASCII.test(token),
      mustStartWord: Array.from(token).length < MESSAGE_WORD_START_LENGTH,
      // Too short to search, so it only narrows: grading by it would reorder
      // results on each keystroke while the next word is typed ("nvme s").
      grades: long.includes(token),
    };
  });
  const findTogether = messagePhraseFinder(query);
  return (text) => {
    const plain = lowerInPlace(text);
    let folded: string | null = null;
    let quality = 1;
    const positions: Array<ReadonlyArray<number>> = [];
    let decomposed: boolean | undefined;
    for (const {
      token,
      folded: foldedToken,
      accented,
      nonAscii,
      mustStartWord,
      grades,
    } of tokens) {
      let found = findMessageToken(text, plain, token, tokens.length === 1);
      // Accents typed or left out: "cafe" finds "Café", also after "cafeteria".
      if (found?.quality !== 1 && foldedToken.length > 0 && (nonAscii || NON_ASCII.test(text))) {
        const foldedFound = findMessageToken(
          text,
          (folded ??= foldInPlace(text)),
          // oxlint-disable-next-line eslint/no-cond-assign -- memoizes the decomposed-accent test per text, the first time a token needs it, like the folded text on the line above
          (decomposed ??= DROPPED_ACCENT.test(text)) ? accented : foldedToken,
          tokens.length === 1,
        );
        if (foldedFound !== null && (found === null || foldedFound.quality >= found.quality)) {
          found = foldedFound;
        }
      }
      if (found === null) return null;
      if (found.quality === MID_WORD && mustStartWord) return null;
      if (grades) quality = Math.min(quality, found.quality);
      positions.push(found.at);
    }
    // Written together as typed: the snippet starts there.
    const together = findTogether(text, plain, () => (folded ??= foldInPlace(text)));
    if (together !== null) {
      return { quality: Math.max(quality, 1) + MESSAGE_PHRASE_BONUS, offset: together.start };
    }
    // An exact query matches only written together; a single word must be whole.
    if (exact && (words.length > 1 || quality < MESSAGE_SUBWORD)) return null;
    // Else the shortest stretch that holds every word: the snippet starts
    // there, so it shows them all, and words close together rank above words
    // far apart ("lakebed perf"). A short filter word far from the rest would
    // push the highlighted words out of the snippet, so then it starts at them.
    const near = shortestSpan(positions);
    return {
      quality:
        long.length > 1 && near.length <= MESSAGE_NEAR_SPAN
          ? quality + MESSAGE_NEAR_BONUS
          : quality,
      offset:
        short.length > 0 && long.length > 0 && near.length > MESSAGE_NEAR_SPAN
          ? shortestSpan(positions.slice(0, long.length)).start
          : near.start,
    };
  };
}

// The shortest stretch of text holding one place of each word, from each
// word's places in order.
function shortestSpan(places: ReadonlyArray<ReadonlyArray<number>>): {
  readonly start: number;
  readonly length: number;
} {
  const hits = places
    .flatMap((at, word) => at.map((index) => ({ index, word })))
    .sort((left, right) => left.index - right.index);
  const counts = places.map(() => 0);
  let covered = 0;
  let best = { start: hits[0]?.index ?? 0, length: Number.POSITIVE_INFINITY };
  let left = 0;
  for (const hit of hits) {
    counts[hit.word] = (counts[hit.word] ?? 0) + 1;
    if (counts[hit.word] === 1) covered++;
    while (covered === places.length) {
      const first = hits[left]!;
      if (hit.index - first.index < best.length) {
        best = { start: first.index, length: hit.index - first.index };
      }
      counts[first.word] = (counts[first.word] ?? 1) - 1;
      if (counts[first.word] === 0) covered--;
      left++;
    }
  }
  return best;
}

/**
 * Ranges of `text` that contain a long message search token, for message
 * snippets, ignoring case and accents. Shorter tokens would light up half the
 * snippet, and a short long token only counts where it starts a word.
 * Snippets vary per query, so they skip the field cache.
 */
export function findSearchTokenRanges(text: string, query: string): SearchRange[] {
  const { long, words, exact } = messageSearchTokens(query);
  // An exact query lights up only where its words are written together.
  if (exact && words.length > 1) {
    const folded = words.map((word) => foldInPlace(word));
    const bare = folded.map(stripCombiningAccents);
    const searched = foldInPlace(text);
    const ranges: SearchRange[] = [];
    for (const phraseWords of bare.join(" ") === folded.join(" ") ? [folded] : [folded, bare]) {
      const phrase = wordsTogether(phraseWords, true);
      if (phrase === null) continue;
      for (
        let found = findPhrase(text, searched, phrase);
        found !== null;
        found = findPhrase(text, searched, phrase, found.end)
      ) {
        ranges.push(found);
      }
    }
    return separateExactRanges(ranges);
  }
  // Each folded token, and whether it must start a word; a spelling any token
  // allows mid-word lights up mid-word.
  const tokens = new Map<string, boolean>();
  for (const token of long) {
    const short = Array.from(token).length < MESSAGE_WORD_START_LENGTH;
    const word = foldWords(token);
    for (const key of [word, stripCombiningAccents(word)]) {
      // Some tokens fold to nothing ("´´´"), which would match everywhere.
      if (key.length > 0) tokens.set(key, short && (tokens.get(key) ?? true));
    }
  }
  if (tokens.size === 0) return [];
  const field = foldSearchField(text);
  const decomposed = DROPPED_ACCENT.test(text);
  const ranges: SearchRange[] = [];
  for (const [token, needsWordStart] of tokens) {
    const isInteriorHexHit = makeInteriorHexHitCheck(text);
    const endsWordAt = makeWordEndCheck(text);
    // A token that opens with punctuation brings its own boundary, as in scoring.
    const ownBoundary = !ALPHANUMERIC.test(token[0]!) && !SYMBOL.test(token[0]!);
    let lit = 0;
    const searched = decomposed ? new RegExp(accentedWordPattern(token), "gu") : token;
    for (const { start, end } of tokenHits(field.text, searched)) {
      if (start < lit) continue;
      // An exact single word lights up only as a whole word, as it matches.
      const skipped = exact
        ? !startsWordAt(text, start) || !endsWordAt(end)
        : needsWordStart && !ownBoundary && !field.wordStarts[start];
      if (skipped || isInteriorHexHit(start, end)) continue;
      // Keep trailing decomposed accents inside the highlight so splitSearchText never detaches them.
      const matchEnd =
        end > start && ALPHANUMERIC.test(text[end - 1] ?? "") ? skipAccents(text, end) : end;
      ranges.push({ start, end: matchEnd });
      lit = matchEnd;
    }
  }
  return exact ? separateExactRanges(ranges) : mergeRanges(ranges);
}

// Overlaps go, longest first; touching exact matches stay apart, so find opens
// on the first one alone.
function separateExactRanges(ranges: SearchRange[]): SearchRange[] {
  const kept: SearchRange[] = [];
  for (const range of ranges.sort(
    (left, right) => left.start - right.start || right.end - left.end,
  )) {
    if (range.start >= (kept.at(-1)?.end ?? 0)) kept.push(range);
  }
  return kept;
}

export interface SearchTextPart {
  readonly text: string;
  readonly highlighted: boolean;
  readonly start: number;
}

/** `text` cut into plain and highlighted parts at sorted, non-overlapping `ranges`. */
export function splitSearchText(
  text: string,
  ranges: ReadonlyArray<SearchRange>,
): SearchTextPart[] {
  const parts: SearchTextPart[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      parts.push({ text: text.slice(cursor, range.start), highlighted: false, start: cursor });
    }
    parts.push({ text: text.slice(range.start, range.end), highlighted: true, start: range.start });
    cursor = range.end;
  }
  if (cursor < text.length || parts.length === 0) {
    parts.push({ text: text.slice(cursor), highlighted: false, start: cursor });
  }
  return parts;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Both activity recency and open counts halve every two weeks. */
export const SEARCH_RECENCY_HALF_LIFE_MS = 14 * DAY_MS;
/**
 * Opens closer together than this count once toward `score`, so flipping
 * between threads is not frequency. `openedAt` still advances so recency
 * survives reloads and syncs across devices.
 */
export const THREAD_OPEN_DEDUPE_MS = 10 * 60 * 1000;
const THREAD_SEARCH_PICK_LIMIT = 3;
/** Picked queries are stored this long; clients send no more. */
const THREAD_SEARCH_PICK_MAX_LENGTH = 32;

/**
 * `query` as a pick is stored and compared: folded, then cut to the stored
 * length without splitting an emoji in two. Clients and the server both use
 * it, so a long pick matches its query again.
 */
export function pickedQuery(query: string): string {
  // Without an exact query's quotes: the cut could keep one and drop the other.
  const cut = foldQueryWords(query).slice(0, THREAD_SEARCH_PICK_MAX_LENGTH);
  return (/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut).trim();
}

function decay(ageMs: number): number {
  return 2 ** (-Math.max(0, ageMs) / SEARCH_RECENCY_HALF_LIFE_MS);
}

/** Server-stored open history; see `OrchestrationV2ThreadOpens`. */
export type ThreadOpenStats = OrchestrationV2ThreadOpens;

/**
 * Next open stats after an open at `at`. `query` is the palette query that
 * picked the thread, when it was opened from search.
 */
export function recordThreadOpen(
  previous: ThreadOpenStats | null,
  at: number,
  query: string | undefined,
): ThreadOpenStats {
  const pick = pickedQuery(query ?? "");
  // Picks that no longer count are not kept or synced.
  const earlier = (previous?.picks ?? []).filter((entry) => at - entry.at <= PICK_WINDOW_MS);
  const picks = pick
    ? [{ query: pick, at }, ...earlier.filter((entry) => entry.query !== pick)].slice(
        0,
        THREAD_SEARCH_PICK_LIMIT,
      )
    : earlier;
  const openedAt = previous === null ? at : Math.max(previous.openedAt, at);
  const lastScoredAt = previous === null ? null : (previous.scoredAt ?? previous.openedAt);
  if (previous !== null && lastScoredAt !== null && at - lastScoredAt < THREAD_OPEN_DEDUPE_MS) {
    return {
      ...previous,
      openedAt,
      ...(lastScoredAt !== openedAt ? { scoredAt: lastScoredAt } : {}),
      picks,
    };
  }
  const score =
    previous === null || lastScoredAt === null ? 1 : previous.score * decay(at - lastScoredAt) + 1;
  return { openedAt, ...(at !== openedAt ? { scoredAt: at } : {}), score, picks };
}

export interface ThreadSearchSubject {
  /** Matched only by the whole query, like references. */
  readonly id?: string;
  readonly title: string;
  readonly branch?: string | null;
  readonly projectTitle?: string | null;
  /** Only set with two or more environments; it tells same-named threads apart. */
  readonly environmentLabel?: string | null;
  readonly pullRequests?: ReadonlyArray<{
    readonly number: number;
    readonly title?: string | null;
    /** Values such as URLs, matched only by the whole query. */
    readonly references?: ReadonlyArray<string>;
  }>;
  /** Linked issues, matched only by a query naming one: its key ("#12", "ENG-12") or its link. */
  readonly issues?: ReadonlyArray<{
    readonly displayKey: string;
    readonly title: string;
    readonly scope: string;
    readonly url: string;
  }>;
  /** True when the title was manually renamed or explicitly set at launch rather than model-generated. */
  readonly titleRenamed?: boolean;
  /** Latest user activity, in epoch ms. */
  readonly activityAt: number | null;
  readonly opens?: ThreadOpenStats | null;
  /** True for agent/system-created threads the user never opened or wrote in. */
  readonly untouchedAutomated?: boolean;
  /** Active and pinned threads break ties ahead of settled ones. */
  readonly settled?: boolean;
  readonly pinned?: boolean;
}

// Use reorders matches of about the same quality but never turns a mid-word
// hit on a busy thread into a better result than a whole word on a quiet one.
const USE_BOOST_LIMIT = 2.5;
const UNTOUCHED_AUTOMATED_BOOST = 0.65;
const PINNED_BOOST = 0.15;
const SETTLED_PENALTY = 0.15;

/**
 * How much use lifts a thread: 1 for a stale, never-opened thread, about 2 for
 * one active today, and up to 2.5 for threads opened often. Untouched agent or
 * scheduled threads stay below human-engaged threads.
 */
function threadUsageBoost(thread: ThreadSearchSubject, now: number): number {
  return Math.min(USE_BOOST_LIMIT, threadUse(thread, now));
}

/** Use before the cap: it orders threads whose capped scores tie. */
function threadUse(thread: ThreadSearchSubject, now: number): number {
  if (thread.untouchedAutomated === true) {
    return UNTOUCHED_AUTOMATED_BOOST;
  }
  const recency = thread.activityAt === null ? 0 : decay(now - thread.activityAt);
  const opens = thread.opens
    ? thread.opens.score * decay(now - (thread.opens.scoredAt ?? thread.opens.openedAt))
    : 0;
  const lifecycle =
    (thread.pinned === true ? PINNED_BOOST : 0) - (thread.settled === true ? SETTLED_PENALTY : 0);
  return 1 + recency + 0.5 * Math.log2(1 + opens) + lifecycle;
}

const REFERENCE_PREFIX_MIN = 8;

// A number is never cut short: ".../pull/2288" is not pull request 22889.
const notCut = (text: string, end: number) => !DIGIT.test(text[end] ?? "");

// IDs and URLs have many word starts, so field matching would let short queries hit every thread.
// Require a long prefix, or any long part containing a digit. Both are ASCII; lowercasing suffices.
function matchReference(
  normalizedQuery: string,
  thread: ThreadSearchSubject,
): SearchFieldsMatch | null {
  if (normalizedQuery.length < REFERENCE_PREFIX_MIN) return null;
  const anywhere = DIGIT.test(normalizedQuery);
  const matches = (reference: string) => {
    const folded = reference.toLowerCase();
    const at = folded.indexOf(normalizedQuery);
    // A pasted link may go on past the reference: ".../pull/22889/files".
    return anywhere
      ? (at !== -1 && notCut(folded, at + normalizedQuery.length)) ||
          (normalizedQuery.startsWith(folded) && notCut(normalizedQuery, folded.length))
      : at === 0;
  };
  return (thread.id && matches(thread.id)) ||
    thread.pullRequests?.some((pullRequest) => pullRequest.references?.some(matches))
    ? { quality: 0.6, wholeWords: false, strong: true, primaryRanges: [] }
    : null;
}

const ITEM_ROUTE = String.raw`\/(?:pulls?|pull-requests|issues?|merge_requests)\/(?:\d+|[a-z][a-z0-9_]*-\d+)(?=[/?#]|$)`;
const HAS_ITEM_ROUTE = new RegExp(ITEM_ROUTE);
const LINK = /^(?:https?:\/\/[^\s/]+|[^\s/]+\.[^\s/]+)\/\S+$/;
// The last item route wins, so an owner or repo named "issues" is not cut.
const THROUGH_LAST_ITEM_ROUTE = new RegExp(`^.*${ITEM_ROUTE}`);

// A link without its scheme and anything past the item: ".../pull/12/files?w=1" is ".../pull/12".
const canonicalLink = (link: string) => {
  const bare = link
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
  return THROUGH_LAST_ITEM_ROUTE.exec(bare)?.[0] ?? bare;
};

type LinkedItemQuery =
  | { readonly kind?: "pr" | "issue"; readonly key: string }
  | { readonly scoped: string }
  | { readonly link: string };

let lastLinkedItemQuery:
  | { readonly query: string; readonly parsed: LinkedItemQuery | null }
  | undefined;

/**
 * What a query names when it is a pull request or issue as a whole: a number with or without
 * "#", "pr", or "issue"; a key ("ENG-12"); "owner/repo#12" or "group/sub/repo#12"; or a link.
 * Anything else is null.
 */
function parseLinkedItemQuery(normalizedQuery: string): LinkedItemQuery | null {
  if (lastLinkedItemQuery?.query === normalizedQuery) return lastLinkedItemQuery.parsed;
  const query = (exactPhrase(normalizedQuery) ?? normalizedQuery).trim();
  const number = /^(?:(pr|pull request|pull|issue)\s*)?#?\s*(\d+)$/.exec(query);
  const parsed: LinkedItemQuery | null = number
    ? { ...(number[1] ? { kind: number[1] === "issue" ? "issue" : "pr" } : {}), key: number[2]! }
    : /^[a-z][a-z0-9_]*-\d+$/.test(query)
      ? { kind: "issue", key: query }
      : // "host/owner/repo/issues/7#123" is a link with a fragment, not a scoped reference.
        /^[\w.-]+(?:\/[\w.-]+)+#\d+$/.test(query) &&
          !(LINK.test(query) && HAS_ITEM_ROUTE.test(query))
        ? { scoped: query }
        : LINK.test(query)
          ? { link: canonicalLink(query) }
          : null;
  lastLinkedItemQuery = { query: normalizedQuery, parsed };
  return parsed;
}

/** The linked pull request or issue the whole query names, as a hint for the result row. */
function linkedItemHint(
  normalizedQuery: string,
  thread: ThreadSearchSubject,
): SearchMatchHint | undefined {
  if (!thread.pullRequests?.length && !thread.issues?.length) return undefined;
  const query = parseLinkedItemQuery(normalizedQuery);
  if (query === null) return undefined;
  const names = (key: string, kind: "pr" | "issue", references: ReadonlyArray<string>) =>
    "key" in query
      ? query.key === key && (query.kind ?? kind) === kind
      : "scoped" in query
        ? references.some((reference) => reference.toLowerCase() === query.scoped)
        : references.some((reference) => canonicalLink(reference) === query.link);
  const hint = (
    field: "pull-request" | "issue",
    label: string,
    name: string,
    title?: string | null,
  ) => ({
    field,
    label,
    text: title ? `${name} ${title}` : name,
    ranges: [{ start: 0, end: name.length }],
  });
  for (const pullRequest of thread.pullRequests ?? []) {
    if (names(String(pullRequest.number), "pr", pullRequest.references ?? [])) {
      return hint("pull-request", "PR", `#${pullRequest.number}`, pullRequest.title);
    }
  }
  for (const issue of thread.issues ?? []) {
    const key = issue.displayKey.toLowerCase().replace(/^#/, "");
    const scoped = issue.displayKey.startsWith("#") ? [issue.scope + issue.displayKey] : [];
    if (names(key, "issue", [issue.url, ...scoped])) {
      return hint("issue", "Issue", issue.displayKey, issue.title);
    }
  }
  return undefined;
}

// Picks expire from the pick time; opening a thread another way must not extend their priority.
// They reorder word matches within a group, never the groups themselves.
const PICK_WINDOW_MS = 21 * DAY_MS;
// The start of a picked query counts from three letters: "n" is too little to
// go on.
const PICK_PREFIX_MIN_LENGTH = 3;

/** The latest pick of the thread for this query, while it lasts. */
function activePick(
  thread: ThreadSearchSubject,
  normalizedQuery: string,
  now: number,
): ThreadOpenStats["picks"][number] | undefined {
  // Stored picks are cut to a length, so compare the query cut the same way.
  const query = pickedQuery(normalizedQuery);
  const prefix = query.length >= PICK_PREFIX_MIN_LENGTH;
  // The latest exact pick, else the latest pick the query starts.
  let exact: ThreadOpenStats["picks"][number] | undefined;
  let latest: ThreadOpenStats["picks"][number] | undefined;
  for (const pick of thread.opens?.picks ?? []) {
    if (now - pick.at > PICK_WINDOW_MS) continue;
    if (pick.query === query && (exact === undefined || pick.at > exact.at)) exact = pick;
    const matches = pick.query === query || (prefix && pick.query.startsWith(query));
    if (matches && (latest === undefined || pick.at > latest.at)) latest = pick;
  }
  return exact ?? latest;
}

export interface ThreadSearchMatch {
  /** Match quality times use; what results sort by. */
  readonly score: number;
  /** Match quality alone; see `rankSearchGroups`. */
  readonly quality: number;
  readonly wholeWords: boolean;
  /** Every token matched at a word start; see `rankSearchGroups`. */
  readonly strong: boolean;
  /** Matched ranges in the title. */
  readonly ranges: ReadonlyArray<SearchRange>;
  /** True when every non-filler token matched strongly inside the title itself. */
  readonly titleMatchedAll?: boolean;
  /**
   * Why the thread matched when its title shows no match, for the result row.
   * Built on demand, so only the rows shown pay for it.
   */
  readonly explain?: () => SearchMatchHint | undefined;
  /** When the thread was picked for this query, while that pick lasts; see `rankSearchGroups`. */
  readonly pickedAt?: number;
  /** Picked for exactly this query, before newer picks for longer ones; see `rankSearchGroups`. */
  readonly pickedExactly?: boolean;
  /** Below the whole-name class; see `scoreThreadSearch`. */
  readonly groupQuality: number;
  /** Linked to the pull request or issue the query names; see `rankSearchGroups`. */
  readonly linked?: boolean;
  /** Use past the cap; breaks ties between equal scores. */
  readonly use: number;
}

export type SearchMatchHintField =
  | "pull-request"
  | "issue"
  | "branch"
  | "project"
  | "environment"
  | "reference";

export interface SearchMatchHint {
  readonly field: SearchMatchHintField;
  readonly label: string;
  readonly text: string;
  readonly ranges: ReadonlyArray<SearchRange>;
}

// Most threads' branches start with the app's own worktree prefix ("t3/", and
// "t3code/" before it, "t3-<hex>" when a "t3" branch blocks nested refs), so
// "t3 connect" would match nearly every thread.
// Only before more text, so typing "t3/" does not empty the list for a keystroke.
const WORKTREE_BRANCH_PREFIX_PATTERN = new RegExp(
  `^(?:(?:${WORKTREE_BRANCH_PREFIX}|t3code)/(?=\\S)|${WORKTREE_BRANCH_PREFIX}-(?=[0-9a-f]{8}$))`,
);

// The flat prefix anywhere in a query, while its hex is still being typed, so
// "t3-abcd" and "connect t3-abcd1234" still reach the stripped branch field.
const FLAT_BRANCH_QUERY_PREFIX_PATTERN = new RegExp(
  `(^| )${WORKTREE_BRANCH_PREFIX}-(?=[0-9a-f]{1,8}(?: |$))`,
  "g",
);

function searchableBranch(branch: string | null | undefined): string | null {
  return branch ? branch.replace(WORKTREE_BRANCH_PREFIX_PATTERN, "") : null;
}

/**
 * The field that explains a match whose title shows none: the first that holds
 * the whole query, else, past the words the project or environment holds, the
 * first that holds the rest ("lakebed perf" in project "lakebed" with the PR
 * title "perf: …"), or the project when those two hold every word but filler.
 */
function matchHint(
  normalizedQuery: string,
  thread: ThreadSearchSubject,
  typos: boolean,
): SearchMatchHint | undefined {
  const candidates: Array<{
    readonly field: SearchMatchHintField;
    readonly label: string;
    readonly text: string | null | undefined;
  }> = [
    ...(thread.pullRequests ?? []).map((pullRequest) => ({
      field: "pull-request" as const,
      label: "PR",
      text: `#${pullRequest.number}${pullRequest.title ? ` ${pullRequest.title}` : ""}`,
    })),
    { field: "branch", label: "Branch", text: searchableBranch(thread.branch) },
    { field: "project", label: "Project", text: thread.projectTitle },
    { field: "environment", label: "Environment", text: thread.environmentLabel },
  ];
  const holds = (text: string, query: string) =>
    matchSearchFields(query, [{ value: text, weight: 1 }], { typos })?.primaryRanges;
  const hintFor = (query: string) => {
    for (const { field, label, text } of candidates) {
      const ranges = text ? holds(text, query) : undefined;
      if (text && ranges) return { field, label, text, ranges };
    }
    return undefined;
  };
  const whole = hintFor(normalizedQuery);
  if (whole) return whole;
  const { tokens, fillerOptional } = queryTokens(normalizedQuery);
  const projectRanges: SearchRange[] = [];
  const rest: string[] = [];
  let words = 0;
  for (const token of tokens) {
    if (fillerOptional && FILLER_WORDS.has(token)) continue;
    words++;
    const inProject = thread.projectTitle ? holds(thread.projectTitle, token) : undefined;
    if (inProject) projectRanges.push(...inProject);
    else if (!thread.environmentLabel || !holds(thread.environmentLabel, token)) rest.push(token);
  }
  if (rest.length === words) return undefined;
  if (rest.length > 0) return hintFor(rest.join(" "));
  if (!thread.projectTitle || projectRanges.length === 0) return undefined;
  const ranges = mergeRanges(projectRanges);
  return { field: "project", label: "Project", text: thread.projectTitle, ranges };
}

// A keystroke scores each thread's fields again, so they are listed once per subject.
const threadFieldsCache = new WeakMap<ThreadSearchSubject, ReadonlyArray<WeightedSearchField>>();

function threadSearchFields(thread: ThreadSearchSubject): ReadonlyArray<WeightedSearchField> {
  const cached = threadFieldsCache.get(thread);
  if (cached) return cached;
  const fields: WeightedSearchField[] = [{ value: thread.title, weight: 1, midWord: true }];
  for (const pullRequest of thread.pullRequests ?? []) {
    fields.push({ value: `#${pullRequest.number}`, weight: 1 });
    if (pullRequest.title) fields.push({ value: pullRequest.title, weight: 0.5 });
  }
  const branch = searchableBranch(thread.branch);
  if (branch) fields.push({ value: branch, weight: 0.6 });
  if (thread.projectTitle) {
    fields.push({ value: thread.projectTitle, weight: 0.25, context: true });
  }
  if (thread.environmentLabel) {
    fields.push({ value: thread.environmentLabel, weight: 0.25, context: true });
  }
  threadFieldsCache.set(thread, fields);
  return fields;
}

let lastFieldQuery: { readonly query: string; readonly fieldQuery: string } | undefined;

// Strip pull request prefixes and the worktree prefix so queries match the stored fields.
function threadFieldQuery(normalizedQuery: string): string {
  if (lastFieldQuery?.query !== normalizedQuery) {
    const phrase = exactPhrase(normalizedQuery);
    const stripped = (phrase ?? normalizedQuery)
      .replace(/^(?:pr|pull request|pull)\s*(?=#?\d)/, "")
      .replace(/^#\s*/, "")
      .replace(WORKTREE_BRANCH_PREFIX_PATTERN, "")
      .replace(FLAT_BRANCH_QUERY_PREFIX_PATTERN, "$1");
    lastFieldQuery = {
      query: normalizedQuery,
      fieldQuery: phrase === null || stripped.length === 0 ? stripped : `"${stripped}"`,
    };
  }
  return lastFieldQuery.fieldQuery;
}

/**
 * Scores a thread for a normalized query, or null when it does not match.
 * Titles and pull request numbers count fully, pull request titles and
 * branches less, project and environment names least.
 */
export function scoreThreadSearch(
  normalizedQuery: string,
  thread: ThreadSearchSubject,
  now: number,
  options?: {
    readonly typos?: boolean;
    /**
     * Palette picks; off where a pick would show up unexplained, such as a
     * sidebar filter or an agent's search.
     */
    readonly picks?: boolean;
  },
): ThreadSearchMatch | null {
  const fields = threadSearchFields(thread);
  const fieldQuery = threadFieldQuery(normalizedQuery);
  const fieldMatch = matchSearchFields(fieldQuery, fields, options);
  const linkedHint = linkedItemHint(normalizedQuery, thread);
  const referenceMatch =
    fieldMatch || linkedHint
      ? null
      : matchReference(exactPhrase(normalizedQuery) ?? normalizedQuery, thread);
  // A thread linked to the pull request or issue the query names ranks above every
  // thread that only mentions it; see `rankSearchGroups`.
  const match = linkedHint
    ? {
        quality: WHOLE_NAME,
        wholeWords: true,
        strong: true,
        primaryRanges: fieldMatch?.primaryRanges ?? [],
      }
    : (fieldMatch ?? referenceMatch);
  if (match === null) return null;
  // A row whose title shows no match must say why. With several words, one
  // that cannot (its words spread over unrelated fields) is a coincidence and
  // is left out; a single word always sits in the field that matched it, so
  // its hint waits until the row is shown.
  const typos = options?.typos ?? false;
  const titleShowsMatch = match.primaryRanges.length > 0;
  const checkHint =
    !titleShowsMatch && referenceMatch === null && !linkedHint && fieldQuery.includes(" ");
  const checkedHint = checkHint ? matchHint(fieldQuery, thread, typos) : undefined;
  if (checkHint && checkedHint === undefined) return null;
  const explain = titleShowsMatch
    ? undefined
    : (): SearchMatchHint | undefined =>
        linkedHint ??
        (referenceMatch
          ? { field: "reference", label: "ID or link", text: normalizedQuery, ranges: [] }
          : (checkedHint ?? matchHint(fieldQuery, thread, typos)));
  const pick = options?.picks === false ? undefined : activePick(thread, normalizedQuery, now);
  const use = threadUse(thread, now);
  return {
    score: match.quality * Math.min(USE_BOOST_LIMIT, use),
    use,
    quality: match.quality,
    wholeWords: match.wholeWords,
    // A thread's whole title never lifts its group over a command or project
    // of that name: every new thread is titled "New thread" for a while.
    groupQuality: Math.min(match.quality, WHOLE_NAME - 0.01),
    strong: match.strong,
    ranges: match.primaryRanges,
    ...("primaryMatchedAll" in match && match.primaryMatchedAll ? { titleMatchedAll: true } : {}),
    ...(explain ? { explain } : {}),
    ...(pick ? { pickedAt: pick.at } : {}),
    ...(pick?.query === pickedQuery(normalizedQuery) ? { pickedExactly: true } : {}),
    ...(linkedHint ? { linked: true } : {}),
  };
}

/** When the user last used a thread: their last message or their last open. */
export function threadRecentUse(thread: ThreadSearchSubject): number {
  return Math.max(thread.activityAt ?? 0, thread.opens?.openedAt ?? 0);
}

/**
 * How strongly a thread's messages match among matches of one quality.
 * Assistant hit counts are dampened so repetitive agent turns don't drown out focused matches.
 */
function messageMatchWeight(hits: number, source: "user" | "assistant" | undefined): number {
  return source === "assistant" ? 1 + 0.35 * Math.log2(1 + hits) : 1 + Math.log2(1 + hits);
}

export const MESSAGE_LENGTH_BASELINE = 250;

/** Concise, focused messages outrank multi-kilobyte dumps that happen to contain both words. */
function messageLengthFactor(textLength: number | undefined): number {
  if (textLength === undefined || textLength <= MESSAGE_LENGTH_BASELINE) return 1;
  return 1 / (1 + 0.3 * Math.log2(textLength / MESSAGE_LENGTH_BASELINE));
}

function isStrongMessageMatch(quality: number | undefined): boolean {
  return (quality ?? 1) >= MESSAGE_PREFIX;
}

/** 3 = strong user, 2 = strong assistant/legacy, 1 = weak user, 0 = weak assistant. */
export function messageRoleTier(
  quality: number | undefined,
  source: "user" | "assistant" | undefined,
): number {
  const strong = isStrongMessageMatch(quality);
  const isUser = source === "user";
  return strong ? (isUser ? 3 : 2) : isUser ? 1 : 0;
}

/**
 * Whether a title match is authoritative enough to outrank strong user-authored message matches:
 * a linked PR/issue, an exact palette pick, an exact whole-title match, or a strong match where
 * every non-filler token matched inside a manually renamed title.
 */
export function isAuthoritativeTitleMatch(
  match: Pick<
    ThreadSearchMatch,
    "quality" | "strong" | "linked" | "ranges" | "pickedExactly" | "titleMatchedAll"
  >,
  titleRenamed: boolean | undefined,
): boolean {
  return (
    Boolean(match.linked) ||
    match.pickedExactly === true ||
    isWholeNameMatch(match.quality) ||
    (match.strong && titleRenamed === true && (match.titleMatchedAll ?? match.ranges.length > 0))
  );
}

/** Whether a message match should be promoted ahead of non-authoritative auto-generated titles. */
export function isPromotedMessageMatch(match: {
  readonly source?: "user" | "assistant" | undefined;
  readonly quality?: number | undefined;
}): boolean {
  const quality = match.quality ?? 1;
  return isMessagePhraseMatch(quality) || (match.source === "user" && quality >= MESSAGE_PREFIX);
}

interface GradedMessageMatch<T> {
  readonly match: T;
  readonly strongTier: number;
  readonly roleTier: number;
  readonly phraseTier: number;
  readonly quality: number;
  readonly pickedAt: number;
  readonly score: number;
}

function gradeMessageMatch<
  T extends {
    readonly source?: "user" | "assistant" | undefined;
    readonly quality?: number | undefined;
    readonly hits?: number | undefined;
    readonly textLength?: number | undefined;
    readonly messageCreatedAt?: string | null | undefined;
  },
>(
  match: T,
  subject: ThreadSearchSubject,
  normalizedQuery: string,
  now: number,
  picks: boolean,
): GradedMessageMatch<T> {
  // Older servers send no quality; their matches count as words.
  const quality = match.quality ?? 1;
  const strong = quality >= MESSAGE_PREFIX;
  return {
    match,
    strongTier: strong ? 1 : 0,
    roleTier: messageRoleTier(quality, match.source),
    phraseTier: isMessagePhraseMatch(quality) ? 1 : 0,
    quality,
    pickedAt: picks ? (activePick(subject, normalizedQuery, now)?.at ?? 0) : 0,
    score:
      messageMatchWeight(match.hits ?? 1, match.source) *
      messageLengthFactor(match.textLength) *
      threadUsageBoost(subject, now),
  };
}

function compareGradedMessageMatches<
  T extends {
    readonly messageCreatedAt?: string | null | undefined;
  },
>(left: GradedMessageMatch<T>, right: GradedMessageMatch<T>): number {
  return (
    right.strongTier - left.strongTier ||
    right.pickedAt - left.pickedAt ||
    right.roleTier - left.roleTier ||
    right.phraseTier - left.phraseTier ||
    right.quality - left.quality ||
    right.score - left.score ||
    (right.match.messageCreatedAt ?? "").localeCompare(left.match.messageCreatedAt ?? "")
  );
}

/** `withoutTitleMatches` reserves message rows for threads with a stronger match in their messages. */
export function rankMessageMatches<
  T extends {
    readonly source?: "user" | "assistant" | undefined;
    readonly quality?: number | undefined;
    readonly hits?: number | undefined;
    readonly textLength?: number | undefined;
    readonly messageCreatedAt?: string | null | undefined;
  },
>(
  matches: ReadonlyArray<T>,
  subjectOf: (match: T) => ThreadSearchSubject | undefined,
  normalizedQuery: string,
  now: number,
  options?: { readonly picks?: boolean; readonly withoutTitleMatches?: boolean },
): T[] {
  const picks = options?.picks !== false;
  return matches
    .flatMap((match) => {
      const subject = subjectOf(match);
      if (!subject) return [];
      const graded = gradeMessageMatch(match, subject, normalizedQuery, now, picks);
      if (options?.withoutTitleMatches) {
        const titleMatch = scoreThreadSearch(normalizedQuery, subject, now, { picks });
        if (
          titleMatch !== null &&
          (isAuthoritativeTitleMatch(titleMatch, subject.titleRenamed) ||
            !isPromotedMessageMatch(match))
        ) {
          return [];
        }
      }
      return [graded];
    })
    .sort(compareGradedMessageMatches)
    .map(({ match }) => match);
}

export interface UnifiedMessageMatch {
  readonly source?: "user" | "assistant" | undefined;
  readonly quality?: number | undefined;
  readonly hits?: number | undefined;
  readonly textLength?: number | undefined;
  readonly messageCreatedAt?: string | null | undefined;
  /** Optional caller-preserved rank index (e.g. locked client `nextShownOrder`). */
  readonly orderIndex?: number | undefined;
}

export interface UnifiedThreadSearchEntry<T, M extends UnifiedMessageMatch = UnifiedMessageMatch> {
  readonly item: T;
  readonly titleMatch: ThreadSearchMatch | null;
  readonly messageMatch: M | null;
  /** True when the row ranked for (or also holds) a message match worth displaying as a snippet. */
  readonly showSnippet: boolean;
}

function compareRankedMatch<
  M extends {
    readonly score: number;
    readonly quality: number;
    readonly pickedAt?: number;
    readonly pickedExactly?: boolean;
    readonly wholeWords?: boolean;
    readonly use?: number;
    readonly linked?: boolean;
  },
>(left: M, right: M): number {
  const wordMatch = (match: M) => Math.min(matchClass(match.quality), 2);
  const exactPickAt = (match: M) => (match.pickedExactly ? (match.pickedAt ?? 0) : 0);
  const wholeWord = (match: M) => Number(match.wholeWords ?? match.quality >= WHOLE_WORD);
  return (
    Number(right.linked ?? false) - Number(left.linked ?? false) ||
    wordMatch(right) - wordMatch(left) ||
    exactPickAt(right) - exactPickAt(left) ||
    matchClass(right.quality) - matchClass(left.quality) ||
    (right.pickedAt ?? 0) - (left.pickedAt ?? 0) ||
    wholeWord(right) - wholeWord(left) ||
    right.score - left.score ||
    (right.use ?? 0) - (left.use ?? 0)
  );
}

/**
 * Ranks thread title/metadata and message matches together so user-authored prompts
 * beat auto-generated/typo titles while authoritative titles (linked, picked, exact, renamed) lead.
 */
export function rankUnifiedThreadMatches<T, M extends UnifiedMessageMatch>(
  items: ReadonlyArray<T>,
  subjectOf: (item: T) => ThreadSearchSubject,
  messageMatchOf: (item: T) => M | undefined,
  normalizedQuery: string,
  now: number,
  options?: {
    readonly picks?: boolean;
    readonly titleLimit?: number;
    readonly preserveMessageOrder?: boolean;
  },
): ReadonlyArray<UnifiedThreadSearchEntry<T, M>> {
  if (normalizedQuery.length === 0) return [];
  const picks = options?.picks !== false;
  const subjects = new Map<T, ThreadSearchSubject>();
  const getSubject = (item: T) => {
    let subject = subjects.get(item);
    if (subject === undefined) {
      subject = subjectOf(item);
      subjects.set(item, subject);
    }
    return subject;
  };
  const rankedTitles = rankSearchItems(items, (item, scoreOptions) =>
    scoreThreadSearch(normalizedQuery, getSubject(item), now, {
      ...scoreOptions,
      picks,
    }),
  );
  const titleMatchByItem = new Map<T, ThreadSearchMatch>(
    rankedTitles.map(({ item, match }) => [item, match] as const),
  );
  const candidates = new Set<T>(titleMatchByItem.keys());
  for (const item of items) {
    if (messageMatchOf(item) !== undefined) candidates.add(item);
  }
  const gradedEntries = [...candidates].map((item) => {
    const subject = getSubject(item);
    const titleMatch = titleMatchByItem.get(item) ?? null;
    const messageMatch = messageMatchOf(item) ?? null;
    const gradedMessage =
      messageMatch === null
        ? null
        : gradeMessageMatch(messageMatch, subject, normalizedQuery, now, picks);
    const strongUserMessage = gradedMessage !== null && gradedMessage.roleTier === 3;
    const strongAgentMessage = gradedMessage !== null && gradedMessage.roleTier === 2;
    const authoritativeTitle =
      titleMatch !== null && isAuthoritativeTitleMatch(titleMatch, subject.titleRenamed);
    const strongTitle = titleMatch !== null && titleMatch.strong;

    const tier = authoritativeTitle
      ? 6
      : strongTitle && strongUserMessage
        ? 5
        : strongUserMessage
          ? 4
          : strongTitle
            ? 3
            : strongAgentMessage
              ? 2
              : 1;

    const showSnippet =
      messageMatch !== null &&
      (titleMatch === null ||
        tier === 5 ||
        tier === 4 ||
        tier === 2 ||
        gradedMessage?.roleTier === 1);

    return {
      item,
      titleMatch,
      messageMatch,
      gradedMessage,
      tier,
      showSnippet,
    };
  });

  const compareMessage = (
    left: (typeof gradedEntries)[number],
    right: (typeof gradedEntries)[number],
  ) => {
    if (
      options?.preserveMessageOrder &&
      left.messageMatch?.orderIndex !== undefined &&
      right.messageMatch?.orderIndex !== undefined
    ) {
      return left.messageMatch.orderIndex - right.messageMatch.orderIndex;
    }
    return compareGradedMessageMatches(left.gradedMessage!, right.gradedMessage!);
  };

  gradedEntries.sort((left, right) => {
    if (right.tier !== left.tier) return right.tier - left.tier;
    if (left.tier === 6 || left.tier === 3) {
      return compareRankedMatch(left.titleMatch!, right.titleMatch!);
    }
    if (left.tier === 5) {
      return compareMessage(left, right) || compareRankedMatch(left.titleMatch!, right.titleMatch!);
    }
    if (left.tier === 4 || left.tier === 2) {
      return compareMessage(left, right);
    }
    // Tier 1: weak user message > weak title (typo/mid-word/context) > weak assistant message.
    const subTier = (entry: (typeof gradedEntries)[number]) =>
      entry.gradedMessage?.roleTier === 1 ? 2 : entry.titleMatch !== null ? 1 : 0;
    const subDiff = subTier(right) - subTier(left);
    if (subDiff !== 0) return subDiff;
    if (left.titleMatch !== null && right.titleMatch !== null && subTier(left) === 1) {
      return compareRankedMatch(left.titleMatch, right.titleMatch);
    }
    return compareMessage(left, right);
  });

  // Cap pure title-only rows after unified ranking so renamed titles and dual matches are never dropped.
  const titleLimit = options?.titleLimit;
  let titleOnlyCount = 0;
  const output: Array<UnifiedThreadSearchEntry<T, M>> = [];
  for (const { item, titleMatch, messageMatch, showSnippet } of gradedEntries) {
    if (messageMatch === null && titleLimit !== undefined) {
      if (titleOnlyCount >= titleLimit) continue;
      titleOnlyCount += 1;
    }
    output.push({ item, titleMatch, messageMatch, showSnippet });
  }
  return output;
}

/** Palette limits shared by web and mobile. */
export const PALETTE_THREAD_LIMIT = 20;
export const PALETTE_MESSAGE_LIMIT = 10;
/** Next to matching threads, other groups show only their best few rows. */
export const PALETTE_SECONDARY_LIMIT = 3;

export function isWholeNameMatch(quality: number): boolean {
  return quality >= WHOLE_NAME;
}

// Whole words and prefixes share a class so "Compact" does not lift settings over "Compaction".
function matchClass(quality: number): number {
  return isWholeNameMatch(quality) ? 3 : quality >= 0.7 ? 2 : quality >= 0.4 ? 1 : 0;
}

export interface RankedSearchItem<T, M> {
  readonly item: T;
  readonly match: M;
}

/**
 * Rank groups by match class to keep typing stable and thread use from outweighing equal commands.
 * Try typos only without word-start matches: they add noise beside real matches and cost per key.
 */
export function rankSearchGroups<
  G,
  T,
  M extends {
    readonly score: number;
    readonly quality: number;
    readonly strong: boolean;
    readonly pickedAt?: number;
    readonly pickedExactly?: boolean;
    readonly groupQuality?: number;
    readonly wholeWords?: boolean;
    readonly use?: number;
    readonly linked?: boolean;
  },
>(
  groups: ReadonlyArray<{ readonly group: G; readonly items: ReadonlyArray<T> }>,
  score: (item: T, options: { readonly typos: boolean }, group: G) => M | null,
): Array<{ readonly group: G; readonly ranked: ReadonlyArray<RankedSearchItem<T, M>> }> {
  const rank = (typos: boolean) =>
    groups.map(({ group, items }) => {
      const options = { typos };
      const ranked: Array<RankedSearchItem<T, M>> = [];
      for (const item of items) {
        const match = score(item, options, group);
        if (match !== null) ranked.push({ item, match });
      }
      return { group, ranked };
    });
  let ranked = rank(false);
  if (!ranked.some((entry) => entry.ranked.some(({ match }) => match.strong))) {
    ranked = rank(true);
  }
  return ranked
    .flatMap(({ group, ranked: items }, order) => {
      if (items.length === 0) return [];
      const sorted = [...items].sort((left, right) => compareRankedMatch(left.match, right.match));
      const best = Math.max(
        ...items.map(({ match }) => matchClass(match.groupQuality ?? match.quality)),
      );
      return [{ group, ranked: sorted, best, order }];
    })
    .sort((left, right) => right.best - left.best || left.order - right.order)
    .map(({ group, ranked: items }) => ({ group, ranked: items }));
}

/** `rankSearchGroups` for a single list. */
export function rankSearchItems<
  T,
  M extends { readonly score: number; readonly quality: number; readonly strong: boolean },
>(
  items: ReadonlyArray<T>,
  score: (item: T, options: { readonly typos: boolean }) => M | null,
): ReadonlyArray<RankedSearchItem<T, M>> {
  return rankSearchGroups([{ group: null, items }], score)[0]?.ranked ?? [];
}

export interface SearchTermsMatch {
  readonly score: number;
  readonly quality: number;
  /** The quality its group ranks by, when lower; see `scoreSearchTerms`. */
  readonly groupQuality?: number;
  readonly strong: boolean;
  readonly ranges: ReadonlyArray<SearchRange>;
}

const KEYWORD_QUALITY = 0.65;
// Below this, keyword prefixes match too much: "co" or "pro" would list most
// settings. A short query still matches a keyword it equals ("pr").
const KEYWORD_QUERY_MIN_LENGTH = 4;

/**
 * Keywords count less so hidden terms cannot lift a group above a matching name.
 * Short queries need whole keywords to avoid listing most settings for common prefixes.
 */
export function scoreSearchTerms(
  normalizedQuery: string,
  terms: ReadonlyArray<string>,
  options?: { readonly typos?: boolean },
): SearchTermsMatch | null {
  const words = exactPhrase(normalizedQuery) ?? normalizedQuery;
  // Filler words ("the ci") do not make a short query long.
  const meaningful = words
    .split(" ")
    .filter((token) => !FILLER_WORDS.has(token))
    .join(" ");
  const short = (meaningful || words).length < KEYWORD_QUERY_MIN_LENGTH;
  const match = matchSearchFields(
    normalizedQuery,
    terms.map((value, index) =>
      index === 0
        ? { value, weight: 1 }
        : // An alias typed in full ("pr") is deliberate, above a mere name prefix.
          { value, weight: short ? 0.8 : 0.6, wholeWords: short, keyword: true },
    ),
    options,
  );
  return (
    match && {
      score: match.quality,
      quality: match.quality,
      // Below the word-start class: a match only in hidden keywords must not put
      // its group above a result whose name matches. Inside the group an exact
      // alias still beats a name prefix ("pr" lists "Open pull requests" first).
      ...(match.primaryRanges.length > 0
        ? {}
        : { groupQuality: Math.min(match.quality, KEYWORD_QUALITY) }),
      strong: match.strong,
      ranges: match.primaryRanges,
    }
  );
}

/**
 * Searchable suffix of a workspace path: strips home-directory prefixes like
 * `/Users/name`, `/home/name`, `/var/home/name`, `/mnt/c/Users/name`, `/root`,
 * or `C:\Users\name` so OS usernames do not match every project.
 */
export function projectSearchPathTerm(workspaceRoot: string): string {
  const normalized = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const withoutDrive = normalized.replace(/^[A-Za-z]:/, "");
  const segments = withoutDrive.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return "";
  const lower = segments.map((segment) => segment.toLowerCase());
  let start = 0;
  if (lower[0] === "users" || lower[0] === "home") {
    start = Math.min(2, segments.length);
  } else if (lower[0] === "root") {
    start = 1;
  } else if (lower[0] === "var" && lower[1] === "home") {
    start = Math.min(3, segments.length);
  } else if (lower[0] === "mnt" && (lower[1]?.length ?? 0) === 1 && lower[2] === "users") {
    start = Math.min(4, segments.length);
  }
  return segments.slice(start).join("/");
}
