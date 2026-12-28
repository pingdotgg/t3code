/** Shared ranking keeps command palettes and MCP thread search consistent across surfaces. */

import type { OrchestrationV2ThreadOpens } from "@t3tools/contracts/orchestrationV2";

import { WORKTREE_BRANCH_PREFIX } from "./git.ts";
import { graphemeCutIndex } from "./String.ts";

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
const KANA_VOICING_MARK = /[\u3099\u309a]/;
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
  /** Sorted UTF-16 indices where `wordStarts[i] === 1`. */
  readonly wordStartIndices: ReadonlyArray<number>;
  readonly accented: boolean;
  readonly ascii: boolean;
  /** 31-bit mask of ASCII a-z and 0-9 present in `text`. */
  readonly charMask: number;
  /** 31-bit mask of ASCII a-z and 0-9 at word starts in `text`. */
  readonly wordStartMask: number;
  /** 31-bit Bloom mask of adjacent ASCII alnum bigrams in `text` (all-ones when `accented`). */
  readonly bigramMask: number;
}

const ALL_MASK_BITS = 0x7fffffff;

function isAsciiAlnumCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function isAsciiAlnumAnyCase(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57);
}

// 31-bit Smi mask: bits 0..25 for a-z, bits 26..30 for digit pairs 0-1..8-9.
function alnumBit(code: number): number {
  if (code >= 97 && code <= 122) return 1 << (code - 97);
  if (code >= 48 && code <= 57) return 1 << (26 + ((code - 48) >> 1));
  return 0;
}

function bigramBit(code0: number, code1: number): number {
  if (!isAsciiAlnumCode(code0) || !isAsciiAlnumCode(code1)) return 0;
  return 1 << ((code0 * 29 + code1) % 31);
}

function textAlnumMask(text: string): number {
  let mask = 0;
  for (let index = 0; index < text.length; index++) {
    mask |= alnumBit(text.charCodeAt(index));
  }
  return mask;
}

function textBigramMask(text: string): number {
  let mask = 0;
  for (let index = 0; index + 1 < text.length; index++) {
    mask |= bigramBit(text.charCodeAt(index), text.charCodeAt(index + 1));
  }
  return mask;
}

function isAsciiString(source: string): boolean {
  for (let index = 0; index < source.length; index++) {
    if (source.charCodeAt(index) >= 128) return false;
  }
  return true;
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

// Needs no limit: keys are single UTF-16 units, so it cannot outgrow the BMP.
const foldedUnitCache = new Map<string, string>();

function foldUnit(character: string): string {
  const cached = foldedUnitCache.get(character);
  if (cached !== undefined) return cached;
  const folded = foldCharacter(character);
  const unit = folded.length === 1 ? folded : character;
  foldedUnitCache.set(character, unit);
  return unit;
}

/**
 * `text` with case and accents folded one UTF-16 unit at a time, so offsets
 * and word starts still read from `text` and highlights need no mapping. A
 * letter that folds to more or less than one unit ("ß", "ﬁ") stays as it is.
 */
function foldInPlace(text: string): string {
  return text.replace(/[\u0080-\uffff]/g, foldUnit).toLowerCase();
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

// Where the letter at `at` ends, past its decomposed accents and a kana voicing
// mark it composes with, which the query folds away: "\u30cf\u309a" reads as "\u30cf".
function letterEnd(text: string, at: number): number {
  const end = skipAccents(text, at + 1);
  return end < text.length &&
    KANA_VOICING_MARK.test(text[end]!) &&
    (text[at]! + text[end]).normalize("NFC").length === 1
    ? end + 1
    : end;
}

function foldSearchField(source: string): SearchField {
  const length = source.length;
  const wordStarts = new Uint8Array(length);
  const wordStartIndices: number[] = [];
  if (isAsciiString(source)) {
    const text = source.toLowerCase();
    let charMask = 0;
    let wordStartMask = 0;
    let bigramMask = 0;
    let beforePrevCode = 0;
    let prevCode = 0;
    let prevLowerCode = 0;
    for (let index = 0; index < length; index++) {
      const code = source.charCodeAt(index);
      const lowerCode = text.charCodeAt(index);
      const bit = alnumBit(lowerCode);
      charMask |= bit;
      if (bit !== 0) {
        if (index > 0 && isAsciiAlnumCode(prevLowerCode)) {
          bigramMask |= 1 << ((prevLowerCode * 29 + lowerCode) % 31);
        }
        const afterApostrophe = prevCode === 39 && isAsciiAlnumAnyCase(beforePrevCode);
        if (!afterApostrophe) {
          let starts = false;
          if (index === 0 || !isAsciiAlnumAnyCase(prevCode)) {
            starts = true;
          } else {
            const prevDigit = prevCode >= 48 && prevCode <= 57;
            const currDigit = code >= 48 && code <= 57;
            if (prevDigit !== currDigit) {
              starts = true;
            } else if (code >= 65 && code <= 90) {
              if (prevCode >= 97 && prevCode <= 122) {
                starts = true;
              } else if (prevCode >= 65 && prevCode <= 90 && index + 1 < length) {
                const nextCode = source.charCodeAt(index + 1);
                if (nextCode >= 97 && nextCode <= 122) starts = true;
              }
            }
          }
          if (starts) {
            wordStarts[index] = 1;
            wordStartIndices.push(index);
            wordStartMask |= bit;
          }
        }
      }
      beforePrevCode = prevCode;
      prevCode = code;
      prevLowerCode = lowerCode;
    }
    return {
      text,
      wordStarts,
      wordStartIndices,
      accented: false,
      ascii: true,
      charMask,
      wordStartMask,
      bigramMask,
    };
  }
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
      wordStartIndices.push(index);
    }
    if (!COMBINING_ACCENT.test(character) || previous === "") {
      beforePrevious = previous;
      previous = character;
    }
    index += character.length;
  }
  const text = foldInPlace(source);
  const accented = COMBINING_ACCENT.test(source) || KANA_VOICING_MARK.test(source);
  const charMask = textAlnumMask(text);
  let wordStartMask = 0;
  for (let startIndex = 0; startIndex < wordStartIndices.length; startIndex++) {
    wordStartMask |= alnumBit(text.charCodeAt(wordStartIndices[startIndex]!));
  }
  return {
    text,
    wordStarts,
    wordStartIndices,
    accented,
    ascii: false,
    charMask,
    wordStartMask,
    bigramMask: accented ? ALL_MASK_BITS : textBigramMask(text),
  };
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
  const text = field.text;
  const wordStarts = field.wordStarts;
  if (field.ascii) {
    let end = index + 1;
    while (end < text.length && wordStarts[end] === 0 && isAsciiAlnumCode(text.charCodeAt(end))) {
      end++;
    }
    return end;
  }
  let end = field.accented ? skipAccents(text, index + 1) : index + 1;
  while (end < text.length && !wordStarts[end] && ALPHANUMERIC.test(text[end]!)) {
    end = field.accented ? skipAccents(text, end + 1) : end + 1;
  }
  return end;
}

function equalSlice(
  left: string,
  leftStart: number,
  right: string,
  rightStart: number,
  length: number,
): boolean {
  for (let offset = 0; offset < length; offset++) {
    if (left.charCodeAt(leftStart + offset) !== right.charCodeAt(rightStart + offset)) return false;
  }
  return true;
}

// One substitution, insertion, deletion, or swap of neighbours; with `swapOnly`, only a swap.
function withinOneEditSlice(
  left: string,
  right: string,
  rightStart: number,
  rightLength: number,
  swapOnly: boolean,
): boolean {
  const leftLength = left.length;
  const diff = leftLength - rightLength;
  if (swapOnly ? diff !== 0 : diff < -1 || diff > 1) return false;
  const minLength = leftLength < rightLength ? leftLength : rightLength;
  let index = 0;
  while (index < minLength && left.charCodeAt(index) === right.charCodeAt(rightStart + index)) {
    index++;
  }
  if (index === leftLength && index === rightLength) return !swapOnly;
  const swapped =
    diff === 0 &&
    leftLength - index > 1 &&
    left.charCodeAt(index) === right.charCodeAt(rightStart + index + 1) &&
    left.charCodeAt(index + 1) === right.charCodeAt(rightStart + index) &&
    equalSlice(left, index + 2, right, rightStart + index + 2, leftLength - index - 2);
  if (swapOnly) return swapped;
  if (diff === 0) {
    return (
      swapped || equalSlice(left, index + 1, right, rightStart + index + 1, leftLength - index - 1)
    );
  }
  if (diff === 1) {
    return equalSlice(left, index + 1, right, rightStart + index, rightLength - index);
  }
  return equalSlice(left, index, right, rightStart + index + 1, leftLength - index);
}

const WHOLE_WORD = 1;
// The bonus for a field equal to the whole query lifts a whole word to this.
const WHOLE_NAME = 1.5;
const NAME_PHRASE_BONUS = 0.25;
const MID_WORD = 0.3;
const TYPO = 0.45;
// Whole words typed together are exact, so they rank with typos and above
// mid-word hits, though below a match at a word start.
const JOINED_WORDS = 0.6;

// Module-level match payload for the synchronous, non-reentrant `matchToken` hot path.
let matchedTokenStart = -1;
let matchedTokenEnd = -1;
let matchedTokenLetters: ReadonlyArray<SearchRange> | undefined;

interface PreparedToken {
  readonly text: string;
  readonly length: number;
  readonly firstChar: string;
  readonly firstCode: number;
  readonly secondChar: string;
  readonly secondCode: number;
  readonly charMask: number;
  readonly bigramMask: number;
  readonly firstWordBit: number;
  readonly typoStartMask: number;
  readonly hasLetter: boolean;
  readonly ownBoundary: boolean;
  readonly isFiller: boolean;
}

function prepareToken(text: string): PreparedToken {
  const length = text.length;
  const firstChar = text[0] ?? "";
  const firstCode = length > 0 ? text.charCodeAt(0) : 0;
  const secondChar = text[1] ?? "";
  const secondCode = length > 1 ? text.charCodeAt(1) : 0;
  const firstWordBit = alnumBit(firstCode);
  const secondWordBit = alnumBit(secondCode);
  const typoStartMask =
    length <= 3
      ? firstWordBit
      : firstWordBit !== 0 && secondWordBit !== 0
        ? firstWordBit | secondWordBit
        : 0;
  return {
    text,
    length,
    firstChar,
    firstCode,
    secondChar,
    secondCode,
    charMask: textAlnumMask(text),
    bigramMask: textBigramMask(text),
    firstWordBit,
    typoStartMask,
    hasLetter: LETTER.test(text),
    ownBoundary: length > 0 && !ALPHANUMERIC.test(firstChar) && !SYMBOL.test(firstChar),
    isFiller: FILLER_WORDS.has(text),
  };
}

function matchTokenTypo(field: SearchField, token: PreparedToken, isPrimary: boolean): number {
  const tokenText = token.text;
  const tokenLen = token.length;
  const short = tokenLen <= 4;
  const text = field.text;
  const textLen = text.length;
  const wordStartIndices = field.wordStartIndices;
  if (field.ascii) {
    const firstCode = token.firstCode;
    const secondCode = token.secondCode;
    for (let wordIndex = 0; wordIndex < wordStartIndices.length; wordIndex++) {
      const index = wordStartIndices[wordIndex]!;
      const charCode = text.charCodeAt(index);
      const firstLetterKept =
        charCode === firstCode ||
        (tokenLen > 3 &&
          charCode === secondCode &&
          index + 1 < textLen &&
          text.charCodeAt(index + 1) === firstCode);
      if (!firstLetterKept) continue;
      let runEnd = index + 1;
      while (runEnd < textLen && isAsciiAlnumCode(text.charCodeAt(runEnd))) {
        runEnd++;
      }
      const wordLen = runEnd - index;
      // The same length first, so "githbu" highlights all of "GitHub".
      if (tokenLen <= wordLen && withinOneEditSlice(tokenText, text, index, tokenLen, short)) {
        if (isPrimary) {
          matchedTokenStart = index;
          matchedTokenEnd = index + tokenLen;
          matchedTokenLetters = undefined;
        }
        return TYPO;
      }
      if (
        !short &&
        tokenLen - 1 <= wordLen &&
        withinOneEditSlice(tokenText, text, index, tokenLen - 1, false)
      ) {
        if (isPrimary) {
          matchedTokenStart = index;
          matchedTokenEnd = index + tokenLen - 1;
          matchedTokenLetters = undefined;
        }
        return TYPO;
      }
      if (
        tokenLen + 1 <= wordLen &&
        withinOneEditSlice(tokenText, text, index, tokenLen + 1, false)
      ) {
        if (isPrimary) {
          matchedTokenStart = index;
          matchedTokenEnd = index + tokenLen + 1;
          matchedTokenLetters = undefined;
        }
        return TYPO;
      }
    }
    return 0;
  }

  let letters: TypoLetters | undefined;
  for (let wordIndex = 0; wordIndex < wordStartIndices.length; wordIndex++) {
    const index = wordStartIndices[wordIndex]!;
    // People rarely mistype the first letter, so a typo keeps it, unless it
    // swaps the first two of a longer word ("ing" is not "nig…").
    const first = text[index];
    if (first !== token.firstChar && (tokenLen <= 3 || first !== token.secondChar)) continue;
    letters ??= typoLetters(field);
    const start = letters.at[index]!;
    if (first !== token.firstChar && letters.text[start + 1] !== token.firstChar) continue;
    // The whole run, across camelCase joins: "githbu" is "GitHub".
    const wordLen = letters.runEnds[start]! - start;
    const ends = letters.ends;
    if (
      tokenLen <= wordLen &&
      withinOneEditSlice(tokenText, letters.text, start, tokenLen, short)
    ) {
      if (isPrimary) {
        matchedTokenStart = index;
        matchedTokenEnd = ends[start + tokenLen - 1]!;
        matchedTokenLetters = undefined;
      }
      return TYPO;
    }
    if (
      !short &&
      tokenLen - 1 <= wordLen &&
      withinOneEditSlice(tokenText, letters.text, start, tokenLen - 1, false)
    ) {
      if (isPrimary) {
        matchedTokenStart = index;
        matchedTokenEnd = ends[start + tokenLen - 2]!;
        matchedTokenLetters = undefined;
      }
      return TYPO;
    }
    if (
      tokenLen + 1 <= wordLen &&
      withinOneEditSlice(tokenText, letters.text, start, tokenLen + 1, false)
    ) {
      if (isPrimary) {
        matchedTokenStart = index;
        matchedTokenEnd = ends[start + tokenLen]!;
        matchedTokenLetters = undefined;
      }
      return TYPO;
    }
  }
  return 0;
}

interface TypoLetters {
  /** The field's letters, each without its decomposed accents or composing voicing mark. */
  readonly text: string;
  /** Source index of a letter to its index in `text`. */
  readonly at: Int32Array;
  /** Letter index to its source end, after anything folded into it. */
  readonly ends: ReadonlyArray<number>;
  /** Letter index to the first non-alphanumeric letter after it. */
  readonly runEnds: Int32Array;
}

// Read once per token, so each word start compares slices and stops at its
// first mismatch instead of rebuilding its run: kana titles start a word at
// every letter.
function typoLetters(field: SearchField): TypoLetters {
  const source = field.text;
  const at = new Int32Array(source.length);
  const ends: number[] = [];
  let text = "";
  for (let index = 0; index < source.length;) {
    at[index] = text.length;
    text += source[index];
    index = field.accented ? letterEnd(source, index) : index + 1;
    ends.push(index);
  }
  const runEnds = new Int32Array(text.length);
  let runEnd = text.length;
  for (let letter = text.length - 1; letter >= 0; letter--) {
    runEnds[letter] = runEnd;
    if (!ALPHANUMERIC.test(text[letter]!)) runEnd = letter;
  }
  return { text, at, ends, runEnds };
}

/**
 * Mid-word hits need four or more characters and `midWord`, so "del" does not find "model".
 * Typos preserve the first letter except for swaps; short tokens allow fewer edits to limit noise.
 * Numbers never match with a typo because different pull request numbers must stay distinct.
 * Returns the match score (0 on miss); sets `matchedToken*` when `isPrimary` is true and score > 0.
 */
function matchToken(
  field: SearchField,
  token: PreparedToken,
  typos: boolean,
  isPrimary: boolean,
  midWord: boolean,
): number {
  const tokenLen = token.length;
  if (tokenLen === 0) return 0;
  const missing = token.charMask & ~field.charMask;
  if (missing !== 0) {
    if (
      !typos ||
      tokenLen < 3 ||
      !token.hasLetter ||
      (missing & (missing - 1)) !== 0 ||
      (token.typoStartMask !== 0 && (field.wordStartMask & token.typoStartMask) === 0)
    ) {
      return 0;
    }
    return matchTokenTypo(field, token, isPrimary);
  }

  let bestScore = 0;
  let bestStart = -1;
  let bestEnd = -1;
  const text = field.text;
  const textLen = text.length;
  const wordStarts = field.wordStarts;
  const tokenText = token.text;

  if ((field.bigramMask & token.bigramMask) === token.bigramMask) {
    if (field.ascii) {
      for (
        let index = text.indexOf(tokenText);
        index !== -1;
        index = text.indexOf(tokenText, index + 1)
      ) {
        const end = index + tokenLen;
        if (wordStarts[index] === 1 || token.ownBoundary) {
          const whole =
            end >= textLen || wordStarts[end] === 1 || !isAsciiAlnumCode(text.charCodeAt(end));
          if (whole) {
            if (isPrimary) {
              matchedTokenStart = index;
              matchedTokenEnd = end;
              matchedTokenLetters = undefined;
            }
            return WHOLE_WORD;
          }
          let runEnd = end;
          while (runEnd < textLen && isAsciiAlnumCode(text.charCodeAt(runEnd))) {
            runEnd++;
          }
          const score = 0.7 + (0.2 * tokenLen) / (runEnd - index);
          if (score > bestScore) {
            bestScore = score;
            bestStart = index;
            bestEnd = end;
          }
        } else if (midWord && tokenLen >= 4 && bestScore === 0) {
          bestScore = MID_WORD;
          bestStart = index;
          bestEnd = end;
        }
      }
    } else {
      const needle = field.accented ? token.firstChar : tokenText;
      for (
        let index = text.indexOf(needle);
        index !== -1;
        index = text.indexOf(needle, index + 1)
      ) {
        const end = field.accented ? wordEndAt(text, tokenText, index) : index + tokenLen;
        if (end === -1) continue;
        // A token that opens with punctuation (".ts") brings its own boundary, as in messages.
        if (wordStarts[index] === 1 || token.ownBoundary) {
          // Whole when the match ends where a word ends: "t3c" is a prefix of
          // "t3code", ".ts" whole in "index.ts" but a prefix in "parser.tsx".
          const whole =
            end >= textLen ||
            (!marksContinueWord(text, end) &&
              (wordStarts[end] === 1 || !ALPHANUMERIC.test(text[end]!)));
          if (whole) {
            if (isPrimary) {
              matchedTokenStart = index;
              matchedTokenEnd = end;
              matchedTokenLetters = undefined;
            }
            return WHOLE_WORD;
          }
          let runEnd = index + tokenLen;
          for (
            let at = end;
            at < textLen && (ALPHANUMERIC.test(text[at]!) || marksContinueWord(text, at));
            runEnd++
          )
            at = field.accented ? skipAccents(text, at + 1) : at + 1;
          const score = 0.7 + (0.2 * tokenLen) / (runEnd - index);
          if (score > bestScore) {
            bestScore = score;
            bestStart = index;
            bestEnd = end;
          }
        } else if (midWord && tokenLen >= 4 && bestScore === 0) {
          bestScore = MID_WORD;
          bestStart = index;
          bestEnd = end;
        }
      }
    }
  }

  // Joined words are exact, so they count without the typo pass: a strong
  // match elsewhere must not hide "VS Code" for "vscode".
  if (
    bestScore <= MID_WORD &&
    isPrimary &&
    tokenLen >= 2 &&
    (token.firstWordBit === 0 || (field.wordStartMask & token.firstWordBit) !== 0)
  ) {
    const joined = matchJoinedWords(field, token);
    if (joined !== 0) return joined;
  }
  if (bestScore > MID_WORD || !typos || tokenLen < 3 || !token.hasLetter) {
    if (bestScore > 0 && isPrimary) {
      matchedTokenStart = bestStart;
      matchedTokenEnd = bestEnd;
      matchedTokenLetters = undefined;
    }
    return bestScore;
  }
  if (token.typoStartMask === 0 || (field.wordStartMask & token.typoStartMask) !== 0) {
    const typoScore = matchTokenTypo(field, token, isPrimary);
    if (typoScore !== 0) return typoScore;
  }
  if (bestScore > 0 && isPrimary) {
    matchedTokenStart = bestStart;
    matchedTokenEnd = bestEnd;
    matchedTokenLetters = undefined;
  }
  return bestScore;
}

function joinedPrefixEnd(
  field: SearchField,
  at: number,
  end: number,
  token: string,
  restOffset: number,
): number {
  const restLen = token.length - restOffset;
  // Skipped marks only lengthen a match, so a longer prefix cannot fit; checking first
  // keeps a long query from being walked against every word of a decomposed title.
  if (restLen > end - at) return -1;
  if (!field.accented) {
    return equalSlice(token, restOffset, field.text, at, restLen) ? at + restLen : -1;
  }
  const matchEnd = wordEndAt(field.text, token.slice(restOffset), at);
  return matchEnd !== -1 && matchEnd <= end ? matchEnd : -1;
}

function plainWordLength(field: SearchField, start: number, end: number): number {
  if (!field.accented) return end - start;
  return field.text.slice(start, end).replace(COMBINING_ACCENT_ALL, "").length;
}

/**
 * Short words followed by a short prefix are noise inside a title ("inth" in "in thread").
 * Allow them at its start ("t3co"), before three letters ("gomod"), or a whole word ("vscode").
 */
function matchJoinedWords(field: SearchField, token: PreparedToken): number {
  const text = field.text;
  const textLen = text.length;
  const wordStarts = field.wordStarts;
  const tokenText = token.text;
  const tokenLen = token.length;
  const firstChar = tokenText[0]!;
  const firstWordStart = field.wordStartIndices[0] ?? -1;

  for (
    let start = text.indexOf(firstChar);
    start !== -1;
    start = text.indexOf(firstChar, start + 1)
  ) {
    if (wordStarts[start] === 0) continue;
    let runs: SearchRange[] | null = null;
    let at = start;
    let restOffset = 0;
    while (restOffset < tokenLen && at < textLen) {
      if (text.charCodeAt(at) !== tokenText.charCodeAt(restOffset)) break;
      const end = wordEnd(field, at);
      const restLen = tokenLen - restOffset;
      if (!field.accented) {
        const wordLen = end - at;
        if (restLen <= wordLen) {
          if (equalSlice(tokenText, restOffset, text, at, restLen)) {
            if (runs === null) break;
            runs.push({ start: at, end: at + restLen });
            restOffset = tokenLen;
          }
          break;
        }
        if (!equalSlice(tokenText, restOffset, text, at, wordLen)) break;
        runs ??= [];
        runs.push({ start: at, end });
        restOffset += wordLen;
        at = end;
        const endsAfterApostrophe =
          at + 1 < textLen &&
          text.charCodeAt(at) === 39 &&
          joinedPrefixEnd(field, at + 1, wordEnd(field, at + 1), tokenText, restOffset) !== -1;
        if (endsAfterApostrophe) at++;
        else while (at < textLen && wordStarts[at] === 0) at++;
      } else {
        const matchEnd = joinedPrefixEnd(field, at, end, tokenText, restOffset);
        if (matchEnd !== -1) {
          if (runs === null) break;
          runs.push({ start: at, end: matchEnd });
          restOffset = tokenLen;
          break;
        }
        const word = text.slice(at, end).replace(COMBINING_ACCENT_ALL, "");
        if (!tokenText.startsWith(word, restOffset)) break;
        runs ??= [];
        runs.push({ start: at, end });
        restOffset += word.length;
        at = end;
        const endsAfterApostrophe =
          text[at] === "'" &&
          at + 1 < textLen &&
          joinedPrefixEnd(field, at + 1, wordEnd(field, at + 1), tokenText, restOffset) !== -1;
        if (endsAfterApostrophe) at++;
        else while (at < textLen && wordStarts[at] === 0) at++;
      }
    }
    if (restOffset < tokenLen || runs === null || runs.length < 2) continue;
    const last = runs[runs.length - 1]!;
    let qualified =
      last.end === wordEnd(field, last.start) ||
      plainWordLength(field, last.start, last.end) >= 3 ||
      start === firstWordStart;
    if (!qualified) {
      qualified = true;
      for (let runIndex = 0; runIndex < runs.length - 1; runIndex++) {
        const run = runs[runIndex]!;
        if (plainWordLength(field, run.start, run.end) < 3) {
          qualified = false;
          break;
        }
      }
    }
    if (qualified) {
      matchedTokenStart = start;
      matchedTokenEnd = last.end;
      matchedTokenLetters = runs;
      return JOINED_WORDS;
    }
  }
  return 0;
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
  /** No token but optional filler matched outside the `context` fields. */
  readonly contextOnly: boolean;
  /** Source ranges matched in the first field, for highlighting. */
  readonly primaryRanges: ReadonlyArray<SearchRange>;
}

function preparedField(weighted: WeightedSearchField): SearchField {
  return (weighted.prepared ??= prepareSearchField(weighted.value));
}

const FILLER_WORDS = new Set(["a", "an", "and", "for", "in", "of", "on", "the", "to", "with"]);

// Sorted, with overlapping ranges joined, and touching ones too unless `keepTouching`.
function mergeRanges(ranges: ReadonlyArray<SearchRange>, keepTouching = false): SearchRange[] {
  const merged: SearchRange[] = [];
  for (const range of [...ranges].sort((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    if (last && (keepTouching ? range.start < last.end : range.start <= last.end)) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

const EMPTY_RANGES: ReadonlyArray<SearchRange> = [];

// A keystroke scores every thread for one query, so its tokens are split once.
interface PreparedQueryTokens {
  readonly query: string;
  readonly tokens: ReadonlyArray<string>;
  readonly preparedTokens: ReadonlyArray<PreparedToken>;
  readonly fillerOptional: boolean;
  readonly requiredCharMask: number;
  readonly requiredBigramMask: number;
  readonly phrase: string | null;
  readonly phraseWords: ReadonlyArray<string>;
  readonly phraseCharMask: number;
  readonly phraseBigramMask: number;
  readonly shortKeyword: boolean;
}

let lastQuery: PreparedQueryTokens | undefined;

function queryTokens(normalizedQuery: string): PreparedQueryTokens {
  if (lastQuery?.query !== normalizedQuery) {
    const phrase = exactPhrase(normalizedQuery);
    const wordsSource = phrase ?? normalizedQuery;
    const tokens = wordsSource.split(" ").filter((token) => token.length > 0);
    const preparedTokens = tokens.map(prepareToken);
    // A phrase-style query ("fix the sidebar") carries filler words a name may
    // leave out; they count where they match but are not required.
    let fillerOptional = false;
    for (let index = 0; index < preparedTokens.length; index++) {
      if (!preparedTokens[index]!.isFiller) {
        fillerOptional = true;
        break;
      }
    }
    let requiredCharMask = 0;
    let requiredBigramMask = 0;
    let phraseCharMask = 0;
    let phraseBigramMask = 0;
    let meaningfulLength = 0;
    let meaningfulCount = 0;
    for (let index = 0; index < preparedTokens.length; index++) {
      const prepared = preparedTokens[index]!;
      phraseCharMask |= prepared.charMask;
      phraseBigramMask |= prepared.bigramMask;
      if (!fillerOptional || !prepared.isFiller) {
        requiredCharMask |= prepared.charMask;
        requiredBigramMask |= prepared.bigramMask;
      }
      if (!prepared.isFiller) {
        if (meaningfulCount > 0) meaningfulLength += 1;
        meaningfulLength += prepared.length;
        meaningfulCount += 1;
      }
    }
    const shortKeyword =
      (meaningfulCount > 0 ? meaningfulLength : wordsSource.length) < KEYWORD_QUERY_MIN_LENGTH;
    lastQuery = {
      query: normalizedQuery,
      tokens,
      preparedTokens,
      fillerOptional,
      requiredCharMask,
      requiredBigramMask,
      phrase,
      phraseWords: phrase !== null ? tokens : [],
      phraseCharMask,
      phraseBigramMask,
      shortKeyword,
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
    // The query composes "ト\u3099" to "ド" before folding. Consume the mark only
    // for pairs that actually compose, keeping the highlight in source offsets. A mark
    // the query holds next is its own: halfwidth "ｶ" folds to "カ" but never composed.
    if (
      end < text.length &&
      KANA_VOICING_MARK.test(text[end]!) &&
      word[index + 1] !== text[end] &&
      text.slice(end - 1, end + 1).normalize("NFC").length === 1
    ) {
      end++;
    }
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
  words: ReadonlyArray<string>,
  phraseCharMask: number,
  phraseBigramMask: number,
  fields: ReadonlyArray<WeightedSearchField>,
): SearchFieldsMatch | null {
  // An empty word would match everywhere, and loop forever in `findWholePhrase`.
  if (words.length === 0) return null;
  let best = 0;
  let contextOnly = true;
  let primaryRange: SearchRange | undefined;
  for (let position = 0; position < fields.length; position++) {
    const weighted = fields[position]!;
    if (weighted.value.length === 0) continue;
    const field = preparedField(weighted);
    if (
      (field.charMask & phraseCharMask) !== phraseCharMask ||
      (field.bigramMask & phraseBigramMask) !== phraseBigramMask
    ) {
      continue;
    }
    const range = findWholePhrase(field, words);
    if (range === null) continue;
    if (weighted.weight > best) best = weighted.weight;
    if (!weighted.context) contextOnly = false;
    if (position === 0) primaryRange = range;
  }
  if (best === 0) return null;
  const wholeName =
    primaryRange?.start === 0 && primaryRange.end === preparedField(fields[0]!).text.length;
  const bonus = wholeName
    ? WHOLE_NAME - WHOLE_WORD
    : primaryRange !== undefined && words.length > 1
      ? NAME_PHRASE_BONUS
      : 0;
  return {
    quality: best + bonus,
    wholeWords: best >= WHOLE_WORD,
    strong: true,
    contextOnly,
    primaryRanges: primaryRange ? [primaryRange] : EMPTY_RANGES,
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
  preparedQuery?: PreparedQueryTokens,
): SearchFieldsMatch | null {
  if (normalizedQuery.length === 0) return null;
  const queryInfo = preparedQuery ?? queryTokens(normalizedQuery);
  if (queryInfo.phrase !== null) {
    return matchExactPhrase(
      queryInfo.phraseWords,
      queryInfo.phraseCharMask,
      queryInfo.phraseBigramMask,
      fields,
    );
  }
  const { preparedTokens, fillerOptional } = queryInfo;
  // An empty token would match everywhere, and loop forever in `matchToken`.
  if (preparedTokens.length === 0) return null;
  const primary = fields[0]?.value ? preparedField(fields[0]) : undefined;
  const allowTypos = options?.typos ?? false;
  let hasSinglePrimary = false;
  let singlePrimaryStart = -1;
  let singlePrimaryEnd = -1;
  let singlePrimaryLetters: ReadonlyArray<SearchRange> | undefined;
  let primaryRanges: SearchRange[] | null = null;
  let total = 0;
  let counted = 0;
  let notWhole = false;
  let strong = true;
  let contextOnly = true;
  for (let tokenIndex = 0; tokenIndex < preparedTokens.length; tokenIndex++) {
    const token = preparedTokens[tokenIndex]!;
    let best = 0;
    let hasTokenPrimary = false;
    let tokenPrimaryStart = -1;
    let tokenPrimaryEnd = -1;
    let tokenPrimaryLetters: ReadonlyArray<SearchRange> | undefined;
    let atWordStart = false;
    let inContent = false;
    for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex++) {
      const weighted = fields[fieldIndex]!;
      if (weighted.value.length === 0) continue;
      const weight = weighted.weight;
      if (fieldIndex > 0 && best >= weight && atWordStart) continue;
      const field = preparedField(weighted);
      const isPrimary = fieldIndex === 0 || field === primary;
      const typos = allowTypos && !weighted.keyword;
      // Joined words only count in the name.
      const score = matchToken(field, token, typos, isPrimary, weighted.midWord ?? false);
      if (score === 0 || score < (weighted.wholeWords ? WHOLE_WORD : weighted.keyword ? 0.7 : 0)) {
        continue;
      }
      if (isPrimary) {
        hasTokenPrimary = true;
        tokenPrimaryStart = matchedTokenStart;
        tokenPrimaryEnd = matchedTokenEnd;
        tokenPrimaryLetters = matchedTokenLetters;
      }
      if (!weighted.context) {
        inContent = true;
        if (score >= 0.7) atWordStart = true;
      }
      const weightedScore = score * weight;
      if (weightedScore > best) best = weightedScore;
    }
    if (best === 0) {
      if (fillerOptional && token.isFiller) continue;
      return null;
    }
    strong &&= atWordStart;
    if (inContent && !(fillerOptional && token.isFiller)) contextOnly = false;
    if (hasTokenPrimary) {
      if (!hasSinglePrimary && primaryRanges === null) {
        hasSinglePrimary = true;
        singlePrimaryStart = tokenPrimaryStart;
        singlePrimaryEnd = tokenPrimaryEnd;
        singlePrimaryLetters = tokenPrimaryLetters;
      } else {
        if (primaryRanges === null) {
          primaryRanges = [];
          if (singlePrimaryLetters) primaryRanges.push(...singlePrimaryLetters);
          else primaryRanges.push({ start: singlePrimaryStart, end: singlePrimaryEnd });
          hasSinglePrimary = false;
          singlePrimaryLetters = undefined;
        }
        if (tokenPrimaryLetters) primaryRanges.push(...tokenPrimaryLetters);
        else primaryRanges.push({ start: tokenPrimaryStart, end: tokenPrimaryEnd });
      }
    }
    total += best;
    counted += 1;
    // Optional filler never decides the whole-word tier; a query of only filler never earns it.
    if (token.isFiller) notWhole ||= !fillerOptional;
    else notWhole ||= token.length < PICK_PREFIX_MIN_LENGTH || best < WHOLE_WORD;
  }
  let quality = total / counted;
  if (primary?.accented) {
    const exact = wordEndAt(primary.text, normalizedQuery, 0) === primary.text.length;
    let start =
      !exact && preparedTokens.length > 1 ? primary.text.indexOf(normalizedQuery[0]!) : -1;
    while (start !== -1 && wordEndAt(primary.text, normalizedQuery, start) === -1)
      start = primary.text.indexOf(normalizedQuery[0]!, start + 1);
    quality += exact ? WHOLE_NAME - WHOLE_WORD : start !== -1 ? NAME_PHRASE_BONUS : 0;
  } else if (primary) {
    if (primary.text === normalizedQuery) quality += WHOLE_NAME - WHOLE_WORD;
    else if (preparedTokens.length > 1 && primary.text.includes(normalizedQuery))
      quality += NAME_PHRASE_BONUS;
  }
  let resolvedRanges: ReadonlyArray<SearchRange>;
  if (primaryRanges !== null) {
    resolvedRanges = mergeRanges(primaryRanges);
  } else if (hasSinglePrimary) {
    resolvedRanges = singlePrimaryLetters
      ? mergeRanges(singlePrimaryLetters)
      : [{ start: singlePrimaryStart, end: singlePrimaryEnd }];
  } else {
    resolvedRanges = EMPTY_RANGES;
  }
  return {
    quality,
    wholeWords: !notWhole,
    strong,
    contextOnly,
    primaryRanges: resolvedRanges,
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
 * break and its indentation. Formatting marks use this same bound around a word.
 * The server's index reads only hits that close, so the matcher must not accept more.
 */
export const EXACT_PHRASE_GAP = 16;
/** The most Markdown formatting marks allowed around a word in an exact phrase. */
export const PHRASE_FORMATTING_GAP = 16;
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

// `word` as a pattern that also reads it with dropped accents on its letters, and
// with decomposed kana voicing marks when `voiced`. As in `wordEndAt`, a mark
// belongs to a kana only when the pair composes: "カ\u309a" is not "カ".
function accentedWordPattern(word: string, voiced = false): string {
  return Array.from(word, (character) => {
    const escaped = character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const marks = voiced
      ? ["\u3099", "\u309a"].filter((mark) => (character + mark).normalize("NFC").length === 1)
      : [];
    return marks.length > 0 ? `${escaped}[${marks.join("")}]?` : escaped;
  }).join(inside);
}

// Whitespace without a blank line: find in thread searches each paragraph apart.
const WITHIN_PARAGRAPH_GAP = String.raw`(?=\s)[^\S\n]*(?:\n[^\S\n]*)?`;
const NO_BLANK_LINE = String.raw`(?![^\S\n]*\n[^\S\n]*\n)`;
const FORMATTING_MARKS = ["*", "_", "~", "`"];
const formattingMarkClass = (marks: ReadonlyArray<string>) =>
  `[${marks.map((mark) => (mark === "`" ? "\\x60" : mark)).join("")}]`;

function formattingPattern(excluded?: string, nested = false): string {
  const marks = FORMATTING_MARKS.filter((mark) => mark !== excluded);
  const plain = `${formattingMarkClass(marks)}{0,${PHRASE_FORMATTING_GAP}}`;
  if (!nested || excluded === undefined || marks.length === 0) return plain;
  const nestedRun =
    `${excluded.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}{1,${PHRASE_FORMATTING_GAP - 1}}` +
    `${formattingMarkClass(marks)}${formattingMarkClass(marks)}{0,${PHRASE_FORMATTING_GAP - 2}}`;
  return `(?:${plain}|${nestedRun})`;
}

// An exact pattern leaves word boundaries to `findPhrase`.
function wordsTogether(
  words: ReadonlyArray<string>,
  exact: boolean,
  voiced = false,
): RegExp | null {
  // A word that folds to nothing would match anywhere.
  if (words.length < 2 || words.some((word) => word.length === 0)) return null;
  const escaped = words.map((word) => accentedWordPattern(word, voiced));
  return exact
    ? new RegExp(
        `${escaped[0]}${words
          .slice(1)
          .map(
            (word, index) =>
              `${between}${formattingPattern(words[index]?.at(-1))}${NO_BLANK_LINE}\\s{1,${EXACT_PHRASE_GAP}}${formattingPattern(word[0], true)}${escaped[index + 1]}`,
          )
          .join("")}${accents("")}`,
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
    true,
  );
  const foldedWords = words.map((word) => stripCombiningAccents(foldInPlace(word)));
  const queryNonAscii = NON_ASCII.test(query);
  // Apostrophes are straight in the query, and straightening keeps offsets.
  const straight = (value: string) => value.replace(CURLY_APOSTROPHES, "'");
  return (text: string, plain: string, folded: () => string): SearchRange | null =>
    (phrase &&
      (exact
        ? findExactPhrase(text, straight(plain), phrase, words, false)
        : findPhrase(text, straight(plain), phrase))) ??
    (foldedPhrase && (queryNonAscii || NON_ASCII.test(text))
      ? exact
        ? findExactPhrase(text, straight(folded()), foldedPhrase, foldedWords, true)
        : findPhrase(text, straight(folded()), foldedPhrase)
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

/** Holds the query's words, not just part of one. Older servers send no quality; theirs count as words. */
export function isMessageWordMatch(quality: number | undefined): boolean {
  return (quality ?? 1) >= MESSAGE_PREFIX;
}

export function isMessagePhraseMatch(quality: number | undefined): boolean {
  return (quality ?? 0) >= 1 + MESSAGE_PHRASE_BONUS;
}

const NON_ASCII = /[\u0080-\uffff]/;
// A message token shorter than this must start a word: "fts" is not in "drafts".
const MESSAGE_WORD_START_LENGTH = 4;
const MESSAGE_PREFIX = 0.8;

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
function findPhrase(
  text: string,
  searched: string,
  pattern: RegExp,
  from = 0,
  knownHeadingEnds?: ReadonlySet<number>,
): SearchRange | null {
  pattern.lastIndex = from;
  const endsWordAt = makeWordEndCheck(text);
  let headingEnds: ReadonlySet<number> | undefined = knownHeadingEnds;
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

function isFormattingMark(character: string | undefined): boolean {
  return character !== undefined && FORMATTING_MARKS.includes(character);
}

function startsBlankLine(text: string, index: number): boolean {
  let cursor = index;
  while (cursor < text.length && text[cursor] !== "\n" && /\s/.test(text[cursor]!)) cursor++;
  if (text[cursor] !== "\n") return false;
  cursor++;
  while (cursor < text.length && text[cursor] !== "\n" && /\s/.test(text[cursor]!)) cursor++;
  return text[cursor] === "\n";
}

function exactPhraseTokenStarts(text: string, from: number): number[] | null {
  let cursor = from;
  let accents = 0;
  while (COMBINING_ACCENT.test(text[cursor] ?? "")) {
    if (++accents > PHRASE_WORD_ACCENTS) return null;
    cursor++;
  }
  let formatting = 0;
  while (isFormattingMark(text[cursor])) {
    if (++formatting > PHRASE_FORMATTING_GAP) return null;
    cursor++;
  }
  if (startsBlankLine(text, cursor)) return null;
  let whitespace = 0;
  while (cursor < text.length && /\s/.test(text[cursor]!)) {
    if (++whitespace > EXACT_PHRASE_GAP) return null;
    cursor++;
  }
  if (whitespace === 0) return null;
  formatting = 0;
  const tokenStarts = [cursor];
  while (isFormattingMark(text[cursor])) {
    if (++formatting > PHRASE_FORMATTING_GAP) break;
    cursor++;
    tokenStarts.push(cursor);
  }
  return tokenStarts;
}

/** The query's words in an exact match, including literal symbols held by those words. */
function exactPhraseWordRanges(
  searched: string,
  phraseWords: ReadonlyArray<string>,
  range: SearchRange,
  voiced: boolean,
): SearchRange[] | null {
  const wordRanges: SearchRange[] = [];
  for (const [index, word] of phraseWords.entries()) {
    const wordPattern = new RegExp(accentedWordPattern(word, voiced), "u");
    const starts =
      index === 0 ? [range.start] : exactPhraseTokenStarts(searched, wordRanges[index - 1]!.end);
    if (starts === null) return null;
    const matchingStarts = starts.filter((start) => {
      const hit = wordPattern.exec(searched.slice(start, range.end));
      return hit !== null && hit.index === 0;
    });
    const wordStart = /^[*_~`]/.test(word) ? matchingStarts.at(-1) : matchingStarts[0];
    if (wordStart === undefined) return null;
    const start = wordStart;
    const hit = wordPattern.exec(searched.slice(wordStart, range.end));
    if (hit === null) return null;
    const end = wordStart + hit[0].length;
    wordRanges.push({ start, end });
  }
  return wordRanges;
}

/** An exact phrase may cross formatting marks, but a skipped opening run must close. */
interface ExactPhraseDelimiterIndex {
  readonly nextCloser: (marker: string, after: number) => number;
}

function makeExactPhraseDelimiterIndex(text: string): ExactPhraseDelimiterIndex {
  const closers = new Map<string, number[]>();
  for (const match of text.matchAll(/(\*+|_+|~+|`+)/g)) {
    const run = match[0]!;
    const start = match.index!;
    const end = start + run.length;
    const after = text[end] ?? "";
    const isCodeSpan = run[0] === "`";
    if (!ALPHANUMERIC.test(after) && (isCodeSpan || !/\s/.test(text[start - 1] ?? ""))) {
      const firstLength = isCodeSpan ? run.length : 1;
      for (
        let length = firstLength;
        length <= Math.min(run.length, PHRASE_FORMATTING_GAP);
        length++
      ) {
        const marker = run.slice(run.length - length);
        const position = end - length;
        const positions = closers.get(marker) ?? [];
        positions.push(position);
        closers.set(marker, positions);
      }
    }
  }
  const paragraphBreaks = Array.from(text.matchAll(/\n[^\S\n]*\n/g), (match) => match.index!);
  const firstAfter = (values: ReadonlyArray<number>, value: number) => {
    let low = 0;
    let high = values.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (values[middle]! <= value) low = middle + 1;
      else high = middle;
    }
    return values[low];
  };
  return {
    nextCloser: (marker, after) => {
      const positions = closers.get(marker);
      if (positions === undefined) return -1;
      const close = firstAfter(positions, after);
      const paragraphBreak = firstAfter(paragraphBreaks, after);
      return close === undefined || (paragraphBreak !== undefined && close > paragraphBreak)
        ? -1
        : close;
    },
  };
}

function hasLiteralExactPhraseDelimiter(
  text: string,
  range: SearchRange,
  wordRanges: ReadonlyArray<SearchRange>,
  delimiters: ExactPhraseDelimiterIndex,
  allowTruncated = false,
): boolean {
  const excerpt = text.slice(range.start, range.end);
  const marks = /(\*+|_+|~+|`+)/g;
  for (const match of excerpt.matchAll(marks)) {
    const marker = match[0]!;
    const markerStart = range.start + match.index!;
    const markerEnd = markerStart + marker.length;
    if (wordRanges.some(({ start, end }) => markerStart >= start && markerEnd <= end)) {
      continue;
    }
    const before = range.start + match.index! - 1;
    const after = markerEnd;
    if (!ALPHANUMERIC.test(text[after] ?? "")) continue;
    if (ALPHANUMERIC.test(text[before] ?? "")) continue;
    const close = delimiters.nextCloser(marker, after);
    if (
      marker[0] === "_" &&
      marker.length > 1 &&
      (close === -1 ||
        text[close + marker.length] === "(" ||
        ALPHANUMERIC.test(text[close + marker.length] ?? ""))
    ) {
      return true;
    }
    if (close === -1) {
      if (!allowTruncated) return true;
    }
  }
  return false;
}

function findExactPhrase(
  text: string,
  searched: string,
  pattern: RegExp,
  phraseWords: ReadonlyArray<string>,
  voiced: boolean,
  from = 0,
  delimiters = makeExactPhraseDelimiterIndex(text),
  allowTruncated = false,
): SearchRange | null {
  const headingEnds = headingLineEnds(text);
  let found = findPhrase(text, searched, pattern, from, headingEnds);
  while (found !== null) {
    const wordRanges = exactPhraseWordRanges(searched, phraseWords, found, voiced);
    if (
      wordRanges !== null &&
      !hasLiteralExactPhraseDelimiter(text, found, wordRanges, delimiters, allowTruncated)
    ) {
      return found;
    }
    // A rejected candidate may contain a valid overlapping match. Resume after its start,
    // while accepted matches keep the existing non-overlapping `found.end` behavior.
    const next = found.start + (searched.codePointAt(found.start)! > 0xffff ? 2 : 1);
    found = findPhrase(text, searched, pattern, next, headingEnds);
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
    const found = !startsWordAt(text, index) ? MID_WORD : endsWordAt(end) ? 1 : MESSAGE_PREFIX;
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
      accented: new RegExp(accentedWordPattern(folded, true), "gu"),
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
          // oxlint-disable-next-line eslint/no-cond-assign -- memoizes the decomposed-accent or kana-voicing-mark test per text, the first time a token needs it, like the folded text on the line above
          (decomposed ??= DROPPED_ACCENT.test(text) || KANA_VOICING_MARK.test(text))
            ? accented
            : foldedToken,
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
      return { quality: quality + MESSAGE_PHRASE_BONUS, offset: together.start };
    }
    // An exact query matches only written together; a single word must be whole.
    if (exact && (words.length > 1 || quality < 1)) return null;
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
  if (places.length > 0 && places.every((at) => at.length === 1)) {
    let start = Infinity;
    let end = -Infinity;
    for (const at of places) {
      start = Math.min(start, at[0]!);
      end = Math.max(end, at[0]!);
    }
    return { start, length: end - start };
  }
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
export function findSearchTokenRanges(
  text: string,
  query: string,
  // Find needs "error" in "errorerror" apart; highlights join it into one run.
  separateTouching = false,
  snippetWasCut = false,
): SearchRange[] {
  const { long, words, exact } = messageSearchTokens(query);
  // An exact query lights up only where its words are written together.
  if (exact && words.length > 1) {
    const folded = words.map((word) => foldInPlace(word));
    const bare = folded.map(stripCombiningAccents);
    const searched = foldInPlace(text);
    const voiced = KANA_VOICING_MARK.test(text);
    const delimiters = makeExactPhraseDelimiterIndex(text);
    const ranges: SearchRange[] = [];
    for (const phraseWords of bare.join(" ") === folded.join(" ") ? [folded] : [folded, bare]) {
      const phrase = wordsTogether(phraseWords, true, voiced);
      if (phrase === null) continue;
      for (
        let found = findExactPhrase(
          text,
          searched,
          phrase,
          phraseWords,
          voiced,
          0,
          delimiters,
          snippetWasCut,
        );
        found !== null;
        found = findExactPhrase(
          text,
          searched,
          phrase,
          phraseWords,
          voiced,
          found.end,
          delimiters,
          snippetWasCut,
        )
      ) {
        const wordRanges = exactPhraseWordRanges(searched, phraseWords, found, voiced);
        if (wordRanges === null) continue;
        let formattingOutsideWords = false;
        for (let position = found.start; position < found.end; position++) {
          if (!/[*_~`]/.test(text[position] ?? "")) continue;
          if (!wordRanges.some(({ start, end }) => position >= start && position < end)) {
            formattingOutsideWords = true;
            break;
          }
        }
        if (!formattingOutsideWords) {
          ranges.push(found);
          continue;
        }
        for (const { start, end } of wordRanges) {
          ranges.push({
            start,
            end:
              end > start && ALPHANUMERIC.test(text[end - 1] ?? "") ? skipAccents(text, end) : end,
          });
        }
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
  // Titles match decomposed kana ("ト\u3099" for "ド"), so their highlights read through the mark.
  const voiced = KANA_VOICING_MARK.test(text);
  const decomposed = voiced || DROPPED_ACCENT.test(text);
  const ranges: SearchRange[] = [];
  for (const [token, needsWordStart] of tokens) {
    const isInteriorHexHit = makeInteriorHexHitCheck(text);
    const endsWordAt = makeWordEndCheck(text);
    // A token that opens with punctuation brings its own boundary, as in scoring.
    const ownBoundary = !ALPHANUMERIC.test(token[0]!) && !SYMBOL.test(token[0]!);
    let lit = 0;
    const searched = decomposed ? new RegExp(accentedWordPattern(token, voiced), "gu") : token;
    for (const { start, end } of tokenHits(field.text, searched)) {
      if (start < lit) continue;
      // Keep trailing decomposed accents inside the highlight so splitSearchText never detaches them.
      const matchEnd =
        end > start && ALPHANUMERIC.test(text[end - 1] ?? "") ? skipAccents(text, end) : end;
      // An exact single word lights up only as a whole word, as it matches.
      const skipped = exact
        ? !startsWordAt(text, start) || !endsWordAt(matchEnd)
        : needsWordStart && !ownBoundary && !field.wordStarts[start];
      if (skipped || isInteriorHexHit(start, end)) continue;
      ranges.push({ start, end: matchEnd });
      lit = matchEnd;
    }
  }
  return exact ? separateExactRanges(ranges) : mergeRanges(ranges, separateTouching);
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

interface GraphemeOffsets {
  readonly characters: string[];
  /** UTF-16 offset where each code point starts, plus the text length. */
  readonly offsets: Uint32Array;
}

function buildGraphemeOffsets(text: string): GraphemeOffsets {
  const characters = Array.from(text);
  const offsets = new Uint32Array(characters.length + 1);
  for (let i = 0; i < characters.length; i += 1) {
    offsets[i + 1] = offsets[i]! + characters[i]!.length;
  }
  return { characters, offsets };
}

// A bold part is shaped alone, so a cut inside किताबें or 👍🏽 draws a dotted circle or a lone swatch.
function graphemeBoundary(
  text: string,
  index: number,
  forward: boolean,
  getTable: () => GraphemeOffsets,
): number {
  if (index <= 0 || index >= text.length || text.charCodeAt(index) < 0x80) return index;
  const { characters, offsets } = getTable();
  let cut = 0;
  let high = characters.length;
  while (cut < high) {
    const mid = (cut + high) >>> 1;
    if (offsets[mid]! < index) cut = mid + 1;
    else high = mid;
  }
  if (!forward) cut = graphemeCutIndex(characters, cut);
  while (forward && cut < characters.length && graphemeCutIndex(characters, cut) < cut) cut += 1;
  return offsets[cut]!;
}

/** `text` cut into plain and highlighted parts at sorted, non-overlapping `ranges`. */
export function splitSearchText(
  text: string,
  ranges: ReadonlyArray<SearchRange>,
): SearchTextPart[] {
  const parts: SearchTextPart[] = [];
  let table: GraphemeOffsets | undefined;
  const getTable = () => (table ??= buildGraphemeOffsets(text));
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, graphemeBoundary(text, range.start, false, getTable));
    const end = graphemeBoundary(text, range.end, true, getTable);
    if (end <= start) continue;
    if (start > cursor) {
      parts.push({ text: text.slice(cursor, start), highlighted: false, start: cursor });
    }
    parts.push({ text: text.slice(start, end), highlighted: true, start });
    cursor = end;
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
let lastPickedQuery: { readonly input: string; readonly value: string } | undefined;

export function pickedQuery(query: string): string {
  if (lastPickedQuery?.input === query) return lastPickedQuery.value;
  // Without an exact query's quotes: the cut could keep one and drop the other.
  const cut = foldQueryWords(query).slice(0, THREAD_SEARCH_PICK_MAX_LENGTH);
  const value = (/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut).trim();
  lastPickedQuery = { input: query, value };
  return value;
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
  const opensBoost = opens > 0 ? 0.5 * Math.log2(1 + opens) : 0;
  const lifecycle =
    (thread.pinned === true ? PINNED_BOOST : 0) - (thread.settled === true ? SETTLED_PENALTY : 0);
  return 1 + recency + opensBoost + lifecycle;
}

const REFERENCE_PREFIX_MIN = 8;

// A number is never cut short: ".../pull/2288" is not pull request 22889.
function notCut(text: string, end: number): boolean {
  if (end >= text.length) return true;
  const code = text.charCodeAt(end);
  return code < 128 ? !(code >= 48 && code <= 57) : !DIGIT.test(text[end]!);
}

function matchesReferenceValue(reference: string, query: string, anywhere: boolean): boolean {
  if (!anywhere) {
    if (reference.length === 0) return false;
    const refFirst = reference.charCodeAt(0);
    const queryFirst = query.charCodeAt(0);
    if (refFirst < 128 && queryFirst < 128) {
      const lowerRef = refFirst >= 65 && refFirst <= 90 ? refFirst + 32 : refFirst;
      if (lowerRef !== queryFirst) return false;
    }
    return reference.toLowerCase().startsWith(query);
  }
  const folded = reference.toLowerCase();
  const at = folded.indexOf(query);
  // A pasted link may go on past the reference: ".../pull/22889/files".
  return (
    (at !== -1 && notCut(folded, at + query.length)) ||
    (query.startsWith(folded) && notCut(query, folded.length))
  );
}

// IDs and URLs have many word starts, so field matching would let short queries hit every thread.
// Require a long prefix, or any long part containing a digit. Both are ASCII; lowercasing suffices.
function matchReference(
  referenceQuery: string,
  anywhere: boolean,
  thread: ThreadSearchSubject,
): Omit<SearchFieldsMatch, "contextOnly"> | null {
  if (thread.id && matchesReferenceValue(thread.id, referenceQuery, anywhere)) {
    return { quality: 0.6, wholeWords: false, strong: true, primaryRanges: EMPTY_RANGES };
  }
  const pullRequests = thread.pullRequests;
  if (pullRequests) {
    for (let prIndex = 0; prIndex < pullRequests.length; prIndex++) {
      const references = pullRequests[prIndex]!.references;
      if (!references) continue;
      for (let refIndex = 0; refIndex < references.length; refIndex++) {
        if (matchesReferenceValue(references[refIndex]!, referenceQuery, anywhere)) {
          return { quality: 0.6, wholeWords: false, strong: true, primaryRanges: EMPTY_RANGES };
        }
      }
    }
  }
  return null;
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

/** Whether references name the same item as a link, so a Files-tab URL matches the item's URL. */
export const referencesNameLink = (references: ReadonlyArray<string>, link: string) => {
  const canonical = canonicalLink(link);
  return references.some((reference) => canonicalLink(reference) === canonical);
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

const linkedItemQueryNames = (
  query: LinkedItemQuery,
  key: string,
  kind: "pr" | "issue",
  references: ReadonlyArray<string>,
) =>
  "key" in query
    ? query.key === key && (query.kind ?? kind) === kind
    : "scoped" in query
      ? references.some((reference) => reference.toLowerCase() === query.scoped)
      : references.some((reference) => canonicalLink(reference) === query.link);

/** The pull request named by the whole search query, using the same matching as search ranking. */
export function findNamedThreadPullRequest<
  T extends NonNullable<ThreadSearchSubject["pullRequests"]>[number],
>(normalizedQuery: string, pullRequests: ReadonlyArray<T> | undefined): T | undefined {
  if (!pullRequests?.length) return undefined;
  const query = parseLinkedItemQuery(normalizedQuery);
  if (query === null) return undefined;
  return pullRequests.find((pullRequest) =>
    linkedItemQueryNames(query, String(pullRequest.number), "pr", pullRequest.references ?? []),
  );
}

/** The linked pull request or issue the whole query names, as a hint for the result row. */
function linkedItemHint(
  query: LinkedItemQuery,
  thread: ThreadSearchSubject,
): SearchMatchHint | undefined {
  const pullRequests = thread.pullRequests;
  if (pullRequests && pullRequests.length > 0) {
    for (let index = 0; index < pullRequests.length; index++) {
      const pullRequest = pullRequests[index]!;
      if (
        linkedItemQueryNames(query, String(pullRequest.number), "pr", pullRequest.references ?? [])
      ) {
        const name = `#${pullRequest.number}`;
        return {
          field: "pull-request",
          label: "PR",
          text: pullRequest.title ? `${name} ${pullRequest.title}` : name,
          ranges: [{ start: 0, end: name.length }],
        };
      }
    }
  }
  const issues = thread.issues;
  if (!issues || issues.length === 0) return undefined;
  for (let index = 0; index < issues.length; index++) {
    const issue = issues[index]!;
    const key = issue.displayKey.toLowerCase().replace(/^#/, "");
    const scoped = issue.displayKey.startsWith("#") ? [issue.scope + issue.displayKey] : [];
    if (linkedItemQueryNames(query, key, "issue", [issue.url, ...scoped])) {
      return {
        field: "issue",
        label: "Issue",
        text: issue.title ? `${issue.displayKey} ${issue.title}` : issue.displayKey,
        ranges: [{ start: 0, end: issue.displayKey.length }],
      };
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
  precomputedPicked?: string,
): ThreadOpenStats["picks"][number] | undefined {
  const picks = thread.opens?.picks;
  if (!picks || picks.length === 0) return undefined;
  // Stored picks are cut to a length, so compare the query cut the same way.
  const query = precomputedPicked ?? pickedQuery(normalizedQuery);
  const prefix = query.length >= PICK_PREFIX_MIN_LENGTH;
  // The latest exact pick, else the latest pick the query starts.
  let exact: ThreadOpenStats["picks"][number] | undefined;
  let latest: ThreadOpenStats["picks"][number] | undefined;
  for (let index = 0; index < picks.length; index++) {
    const pick = picks[index]!;
    if (now - pick.at > PICK_WINDOW_MS) continue;
    if (pick.query === query) {
      if (exact === undefined || pick.at > exact.at) exact = pick;
      if (latest === undefined || pick.at > latest.at) latest = pick;
    } else if (prefix && pick.query.startsWith(query)) {
      if (latest === undefined || pick.at > latest.at) latest = pick;
    }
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
  /**
   * Only the thread's project or environment name matched, and the thread was not picked for
   * this query. Such a name says nothing about one thread, so the best message match goes above.
   */
  readonly contextOnly?: boolean;
  /** Settled threads yield equal-score ties to active ones; see `rankSearchGroups`. */
  readonly settled?: boolean;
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

interface PreparedThreadFields {
  readonly fields: ReadonlyArray<WeightedSearchField>;
  charMask: number;
  wordStartMask: number;
  bigramMask: number;
  maskReady: boolean;
}

// A keystroke scores each thread's fields again, so they are listed once per subject.
const threadFieldsCache = new WeakMap<ThreadSearchSubject, PreparedThreadFields>();

function threadSearchFields(thread: ThreadSearchSubject): PreparedThreadFields {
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
  const entry: PreparedThreadFields = {
    fields,
    charMask: 0,
    wordStartMask: 0,
    bigramMask: 0,
    maskReady: false,
  };
  threadFieldsCache.set(thread, entry);
  return entry;
}

function finalizeThreadMask(prepared: PreparedThreadFields): void {
  const fields = prepared.fields;
  let charMask = 0;
  let wordStartMask = 0;
  let bigramMask = 0;
  for (let index = 0; index < fields.length; index++) {
    const weighted = fields[index]!;
    if (weighted.value.length === 0) continue;
    const field = weighted.prepared;
    if (field === undefined) return;
    charMask |= field.charMask;
    wordStartMask |= field.wordStartMask;
    bigramMask |= field.bigramMask;
  }
  prepared.charMask = charMask;
  prepared.wordStartMask = wordStartMask;
  prepared.bigramMask = bigramMask;
  prepared.maskReady = true;
}

interface PreparedThreadQuery {
  readonly query: string;
  readonly fieldQuery: string;
  readonly fieldQueryTokens: PreparedQueryTokens;
  readonly fieldHasSpace: boolean;
  readonly linkedItemQuery: LinkedItemQuery | null;
  readonly referenceQuery: string;
  readonly canMatchReference: boolean;
  readonly referenceAnywhere: boolean;
  readonly picked: string;
}

let lastThreadQuery: PreparedThreadQuery | undefined;

// Strip pull request prefixes and the worktree prefix so queries match the stored fields.
function prepareThreadQuery(normalizedQuery: string): PreparedThreadQuery {
  if (lastThreadQuery?.query === normalizedQuery) return lastThreadQuery;
  const phrase = exactPhrase(normalizedQuery);
  const stripped = (phrase ?? normalizedQuery)
    .replace(/^(?:pr|pull request|pull)\s*(?=#?\d)/, "")
    .replace(/^#\s*/, "")
    .replace(WORKTREE_BRANCH_PREFIX_PATTERN, "")
    .replace(FLAT_BRANCH_QUERY_PREFIX_PATTERN, "$1");
  const fieldQuery = phrase === null || stripped.length === 0 ? stripped : `"${stripped}"`;
  const referenceQuery = phrase ?? normalizedQuery;
  const canMatchReference = referenceQuery.length >= REFERENCE_PREFIX_MIN;
  lastThreadQuery = {
    query: normalizedQuery,
    fieldQuery,
    fieldQueryTokens: queryTokens(fieldQuery),
    fieldHasSpace: fieldQuery.includes(" "),
    linkedItemQuery: parseLinkedItemQuery(normalizedQuery),
    referenceQuery,
    canMatchReference,
    referenceAnywhere: canMatchReference && DIGIT.test(referenceQuery),
    picked: pickedQuery(normalizedQuery),
  };
  return lastThreadQuery;
}

function threadMaskMayMatch(
  prepared: PreparedThreadFields,
  queryInfo: PreparedQueryTokens,
  typos: boolean,
): boolean {
  if (queryInfo.phrase !== null) {
    return (
      (prepared.charMask & queryInfo.phraseCharMask) === queryInfo.phraseCharMask &&
      (prepared.bigramMask & queryInfo.phraseBigramMask) === queryInfo.phraseBigramMask
    );
  }
  if (!typos) {
    if ((prepared.charMask & queryInfo.requiredCharMask) !== queryInfo.requiredCharMask) {
      return false;
    }
    if ((prepared.bigramMask & queryInfo.requiredBigramMask) === queryInfo.requiredBigramMask) {
      return true;
    }
    // Missing bigrams can still match via joined words on the primary title field.
    const primary = prepared.fields[0]?.prepared;
    if (primary === undefined) return false;
    const tokens = queryInfo.preparedTokens;
    const fillerOptional = queryInfo.fillerOptional;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (fillerOptional && token.isFiller) continue;
      if ((prepared.bigramMask & token.bigramMask) === token.bigramMask) continue;
      if (
        token.length < 2 ||
        (primary.charMask & token.charMask) !== token.charMask ||
        (token.firstWordBit !== 0 && (primary.wordStartMask & token.firstWordBit) === 0)
      ) {
        return false;
      }
    }
    return true;
  }
  const tokens = queryInfo.preparedTokens;
  const fillerOptional = queryInfo.fillerOptional;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (fillerOptional && token.isFiller) continue;
    const missing = token.charMask & ~prepared.charMask;
    if (missing !== 0) {
      if (
        token.length < 3 ||
        !token.hasLetter ||
        (missing & (missing - 1)) !== 0 ||
        (token.typoStartMask !== 0 && (prepared.wordStartMask & token.typoStartMask) === 0)
      ) {
        return false;
      }
    }
  }
  return true;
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
  const prepared = threadSearchFields(thread);
  const pq = prepareThreadQuery(normalizedQuery);
  const typos = options?.typos ?? false;
  let fieldMatch: SearchFieldsMatch | null;
  if (prepared.maskReady && !threadMaskMayMatch(prepared, pq.fieldQueryTokens, typos)) {
    fieldMatch = null;
  } else {
    fieldMatch = matchSearchFields(pq.fieldQuery, prepared.fields, options, pq.fieldQueryTokens);
    if (fieldMatch === null && !prepared.maskReady) {
      finalizeThreadMask(prepared);
    }
  }
  const linkedHint =
    pq.linkedItemQuery !== null ? linkedItemHint(pq.linkedItemQuery, thread) : undefined;
  const referenceMatch =
    fieldMatch !== null || linkedHint !== undefined || !pq.canMatchReference
      ? null
      : matchReference(pq.referenceQuery, pq.referenceAnywhere, thread);
  // A thread linked to the pull request or issue the query names ranks above every
  // thread that only mentions it; see `rankSearchGroups`.
  const match = linkedHint
    ? {
        quality: WHOLE_NAME,
        wholeWords: true,
        strong: true,
        primaryRanges: fieldMatch?.primaryRanges ?? EMPTY_RANGES,
      }
    : (fieldMatch ?? referenceMatch);
  if (match === null) return null;
  // A row whose title shows no match must say why. With several words, one
  // that cannot (its words spread over unrelated fields) is a coincidence and
  // is left out; a single word always sits in the field that matched it, so
  // its hint waits until the row is shown.
  const titleShowsMatch = match.primaryRanges.length > 0;
  const checkHint = !titleShowsMatch && referenceMatch === null && !linkedHint && pq.fieldHasSpace;
  const checkedHint = checkHint ? matchHint(pq.fieldQuery, thread, typos) : undefined;
  if (checkHint && checkedHint === undefined) return null;
  const pick =
    options?.picks === false || !thread.opens?.picks?.length
      ? undefined
      : activePick(thread, normalizedQuery, now, pq.picked);
  const use = threadUse(thread, now);
  const result: {
    score: number;
    use: number;
    quality: number;
    wholeWords: boolean;
    groupQuality: number;
    strong: boolean;
    ranges: ReadonlyArray<SearchRange>;
    explain?: () => SearchMatchHint | undefined;
    pickedAt?: number;
    pickedExactly?: boolean;
    linked?: boolean;
    contextOnly?: boolean;
    settled?: boolean;
  } = {
    score: match.quality * Math.min(USE_BOOST_LIMIT, use),
    use,
    quality: match.quality,
    wholeWords: match.wholeWords,
    // A thread's whole title never lifts its group over a command or project
    // of that name: every new thread is titled "New thread" for a while.
    groupQuality: Math.min(match.quality, WHOLE_NAME - 0.01),
    strong: match.strong,
    ranges: match.primaryRanges,
  };
  if (!titleShowsMatch) {
    result.explain = () =>
      linkedHint ??
      (referenceMatch
        ? { field: "reference", label: "ID or link", text: normalizedQuery, ranges: EMPTY_RANGES }
        : (checkedHint ?? matchHint(pq.fieldQuery, thread, typos)));
  }
  if (pick !== undefined) {
    result.pickedAt = pick.at;
    if (pick.query === pq.picked) result.pickedExactly = true;
  }
  if (linkedHint !== undefined) result.linked = true;
  else if (fieldMatch?.contextOnly && pick === undefined) result.contextOnly = true;
  if (thread.settled) result.settled = true;
  return result;
}

/** When the user last used a thread: their last message or their last open. */
export function threadRecentUse(thread: Pick<ThreadSearchSubject, "activityAt" | "opens">): number {
  return Math.max(thread.activityAt ?? 0, thread.opens?.openedAt ?? 0);
}

/**
 * How strongly a thread's messages match among matches of one quality: a
 * thread that keeps using the word outweighs a recent passing mention, as
 * hits count for more than recency or use (21 hits about 5.5, one hit 2).
 */
function messageMatchWeight(hits: number): number {
  return 1 + Math.log2(1 + hits);
}

const USER_MESSAGE_SOURCE_BOOST = 1.35;

/** `withoutTitleMatches` reserves message rows for threads with a better match in their messages. */
export function rankMessageMatches<
  T extends {
    readonly source?: "user" | "assistant";
    readonly quality?: number;
    readonly hits?: number;
    readonly messageCreatedAt?: string | null;
  },
>(
  matches: ReadonlyArray<T>,
  subjectOf: (match: T) => ThreadSearchSubject | undefined,
  normalizedQuery: string,
  now: number,
  options?: { readonly picks?: boolean; readonly withoutTitleMatches?: boolean },
): T[] {
  return matches
    .flatMap((match) => {
      const subject = subjectOf(match);
      if (!subject) return [];
      // Older servers send no quality; their matches count as words.
      const quality = match.quality ?? 1;
      const matchTier = isMessagePhraseMatch(quality) ? 2 : quality >= MESSAGE_PREFIX ? 1 : 0;
      if (options?.withoutTitleMatches) {
        const titleMatch = scoreThreadSearch(normalizedQuery, subject, now, { picks: false });
        if (titleMatch !== null && (matchTier < 2 || isNamePhraseMatch(titleMatch.quality)))
          return [];
      }
      const sourceBoost = match.source === "user" ? USER_MESSAGE_SOURCE_BOOST : 1;
      return [
        {
          match,
          quality,
          matchTier,
          pickedAt:
            options?.picks === false ? 0 : (activePick(subject, normalizedQuery, now)?.at ?? 0),
          score: messageMatchWeight(match.hits ?? 1) * threadUsageBoost(subject, now) * sourceBoost,
        },
      ];
    })
    .sort(
      (left, right) =>
        right.matchTier - left.matchTier ||
        right.pickedAt - left.pickedAt ||
        right.quality - left.quality ||
        right.score - left.score ||
        (right.match.messageCreatedAt ?? "").localeCompare(left.match.messageCreatedAt ?? ""),
    )
    .map(({ match }) => match);
}

/** Palette limits shared by web and mobile. */
export const PALETTE_THREAD_LIMIT = 20;
export const PALETTE_MESSAGE_LIMIT = 10;
/** Next to matching threads, other groups show only their best few rows. */
export const PALETTE_SECONDARY_LIMIT = 3;

function isWholeNameMatch(quality: number): boolean {
  return quality >= WHOLE_NAME;
}

/** The name holds the whole query together, so it outranks a message that does. */
export function isNamePhraseMatch(quality: number): boolean {
  return quality >= WHOLE_WORD + NAME_PHRASE_BONUS;
}

// Whole words and prefixes share a class so "Compact" does not lift settings over "Compaction".
function matchClass(quality: number): number {
  return isWholeNameMatch(quality) ? 3 : quality >= 0.7 ? 2 : quality >= 0.4 ? 1 : 0;
}

export interface RankedSearchItem<T, M> {
  readonly item: T;
  readonly match: M;
}

type SearchGroupMatch = {
  readonly score: number;
  readonly quality: number;
  readonly strong: boolean;
  readonly pickedAt?: number;
  readonly pickedExactly?: boolean;
  readonly groupQuality?: number;
  readonly wholeWords?: boolean;
  readonly settled?: boolean;
  readonly use?: number;
  readonly linked?: boolean;
};

// Linked threads lead; picks reorder word matches without passing whole-name matches.
// Use reorders equal match classes without crossing classes or lifting prefixes over whole words.
function compareSearchGroupMatches(left: SearchGroupMatch, right: SearchGroupMatch): number {
  let delta = (right.linked ? 1 : 0) - (left.linked ? 1 : 0);
  if (delta) return delta;
  const rightClass = matchClass(right.quality);
  const leftClass = matchClass(left.quality);
  delta = (rightClass > 2 ? 2 : rightClass) - (leftClass > 2 ? 2 : leftClass);
  if (delta) return delta;
  delta =
    (right.pickedExactly ? (right.pickedAt ?? 0) : 0) -
    (left.pickedExactly ? (left.pickedAt ?? 0) : 0);
  if (delta) return delta;
  delta = rightClass - leftClass;
  if (delta) return delta;
  delta = (right.pickedAt ?? 0) - (left.pickedAt ?? 0);
  if (delta) return delta;
  delta =
    ((right.wholeWords ?? right.quality >= WHOLE_WORD) ? 1 : 0) -
    ((left.wholeWords ?? left.quality >= WHOLE_WORD) ? 1 : 0);
  if (delta) return delta;
  delta = right.score - left.score;
  if (delta) return delta;
  delta = (left.settled ? 1 : 0) - (right.settled ? 1 : 0);
  if (delta) return delta;
  return (right.use ?? 0) - (left.use ?? 0);
}

interface IndexedRankedSearchItem<T, M> {
  readonly item: T;
  readonly match: M;
  readonly order: number;
}

function compareIndexedSearchItems<T, M extends SearchGroupMatch>(
  left: IndexedRankedSearchItem<T, M>,
  right: IndexedRankedSearchItem<T, M>,
): number {
  return compareSearchGroupMatches(left.match, right.match) || left.order - right.order;
}

function siftDownWorstHeap<T, M extends SearchGroupMatch>(
  heap: IndexedRankedSearchItem<T, M>[],
  startIndex: number,
): void {
  const length = heap.length;
  let index = startIndex;
  const target = heap[index]!;
  while (true) {
    const leftChild = index * 2 + 1;
    if (leftChild >= length) break;
    const rightChild = leftChild + 1;
    let worstChild = leftChild;
    if (rightChild < length && compareIndexedSearchItems(heap[rightChild]!, heap[leftChild]!) > 0) {
      worstChild = rightChild;
    }
    if (compareIndexedSearchItems(heap[worstChild]!, target) <= 0) break;
    heap[index] = heap[worstChild]!;
    index = worstChild;
  }
  heap[index] = target;
}

/**
 * Rank groups by match class to keep typing stable and thread use from outweighing equal commands.
 * Try typos only without word-start matches: they add noise beside real matches and cost per key.
 */
export function rankSearchGroups<G, T, M extends SearchGroupMatch>(
  groups: ReadonlyArray<{
    readonly group: G;
    readonly items: ReadonlyArray<T>;
    readonly limit?: number;
  }>,
  score: (item: T, options: { readonly typos: boolean }, group: G) => M | null,
): Array<{ readonly group: G; readonly ranked: ReadonlyArray<RankedSearchItem<T, M>> }> {
  const rank = (typos: boolean) => {
    const options = { typos };
    let hasStrong = false;
    const matchedGroups: Array<{
      readonly group: G;
      readonly items: Array<IndexedRankedSearchItem<T, M>>;
      readonly best: number;
      readonly order: number;
    }> = [];

    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
      const { group, items, limit } = groups[groupIndex]!;
      const normalizedLimit =
        limit === undefined || limit === Infinity || Number.isNaN(limit)
          ? undefined
          : Math.floor(Math.max(0, limit));
      // Past a group's limit, the kept entries become a heap with the worst match on top.
      const bound =
        normalizedLimit !== undefined && normalizedLimit < items.length
          ? normalizedLimit
          : undefined;
      const kept: Array<IndexedRankedSearchItem<T, M>> = [];
      let heapBuilt = false;
      let best = -1;
      for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        const item = items[itemIndex]!;
        const match = score(item, options, group);
        if (match === null) continue;
        if (match.strong) hasStrong = true;
        best = Math.max(best, matchClass(match.groupQuality ?? match.quality));
        if (bound === undefined || kept.length < bound) {
          kept.push({ item, match, order: itemIndex });
          continue;
        }
        if (bound === 0) continue;
        if (!heapBuilt) {
          for (let index = (kept.length >>> 1) - 1; index >= 0; index -= 1) {
            siftDownWorstHeap(kept, index);
          }
          heapBuilt = true;
        }
        // `itemIndex` strictly increases, so equal matches lose to earlier entries.
        if (compareSearchGroupMatches(match, kept[0]!.match) < 0) {
          kept[0] = { item, match, order: itemIndex };
          siftDownWorstHeap(kept, 0);
        }
      }
      if (best < 0) continue;
      matchedGroups.push({ group, items: kept, best, order: groupIndex });
    }

    return { hasStrong, matchedGroups };
  };

  let result = rank(false);
  if (!result.hasStrong) {
    result = rank(true);
  }
  // Sort only the pass that wins: the typo fallback discards the first one.
  result.matchedGroups.sort((left, right) => right.best - left.best || left.order - right.order);
  return result.matchedGroups.map(({ group, items }) => ({
    group,
    ranked: items.sort(compareIndexedSearchItems).map(({ item, match }) => ({ item, match })),
  }));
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
  const queryInfo = queryTokens(normalizedQuery);
  const short = queryInfo.shortKeyword;
  const fields: WeightedSearchField[] = new Array(terms.length);
  for (let index = 0; index < terms.length; index++) {
    fields[index] =
      index === 0
        ? { value: terms[index]!, weight: 1 }
        : // An alias typed in full ("pr") is deliberate, above a mere name prefix.
          { value: terms[index]!, weight: short ? 0.8 : 0.6, wholeWords: short, keyword: true };
  }
  const match = matchSearchFields(normalizedQuery, fields, options, queryInfo);
  if (match === null) return null;
  if (match.primaryRanges.length > 0) {
    return {
      score: match.quality,
      quality: match.quality,
      strong: match.strong,
      ranges: match.primaryRanges,
    };
  }
  return {
    score: match.quality,
    quality: match.quality,
    // Below the word-start class: a match only in hidden keywords must not put
    // its group above a result whose name matches. Inside the group an exact
    // alias still beats a name prefix ("pr" lists "Open pull requests" first).
    groupQuality: Math.min(match.quality, KEYWORD_QUALITY),
    strong: match.strong,
    ranges: match.primaryRanges,
  };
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
