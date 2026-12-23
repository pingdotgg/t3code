import { THREAD_SEARCH_QUERY_MAX_LENGTH } from "@t3tools/contracts";

import { endsInJoinedLetter } from "./graphemes.ts";

// Thai/Lao AM vowels (U+0E33, U+0EB3) are Lo letters with SpacingMark grapheme-break class.
const EXTENDER = /[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u0e33\u0eb3]/u;
const EMOJI_EXTENDER = /[\p{Grapheme_Extend}\p{Emoji_Modifier}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const PREPEND =
  /[\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u0D4E\u{110BD}\u{110CD}\u{111C2}\u{111C3}\u{113D1}\u{1193F}\u{11941}\u{11A84}-\u{11A89}\u{11D46}\u{11F02}]/u;
const CONTROL = /^(?:[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]|(?=\p{Cn})\p{Default_Ignorable_Code_Point})$/u;
const ZWJ = "\u200d";
const NON_ASCII = /[^\x00-\x7f]/;
// UAX #29 GB9c: Linker and Consonant come from Unicode 17.0 DerivedCoreProperties.txt.
const CONJUNCT_LINKER =
  /[\u094D\u09CD\u0ACD\u0B4D\u0C4D\u0D4D\u1039\u17D2\u1A60\u1B44\u1BAB\uA9C0\uAAF6\u{10A3F}\u{11133}\u{113D0}\u{1193E}\u{11A47}\u{11A99}\u{11F42}]/u;
const CONJUNCT_CONSONANT =
  /[\u0915-\u0939\u0958-\u095F\u0978-\u097F\u0995-\u09A8\u09AA-\u09B0\u09B2\u09B6-\u09B9\u09DC-\u09DD\u09DF\u09F0-\u09F1\u0A95-\u0AA8\u0AAA-\u0AB0\u0AB2-\u0AB3\u0AB5-\u0AB9\u0AF9\u0B15-\u0B28\u0B2A-\u0B30\u0B32-\u0B33\u0B35-\u0B39\u0B5C-\u0B5D\u0B5F\u0B71\u0C15-\u0C28\u0C2A-\u0C39\u0C58-\u0C5A\u0D15-\u0D3A\u1000-\u102A\u103F\u1050-\u1055\u105A-\u105D\u1061\u1065-\u1066\u106E-\u1070\u1075-\u1081\u108E\u1780-\u17B3\u1A20-\u1A54\u1B0B-\u1B0C\u1B13-\u1B33\u1B45-\u1B4C\u1B83-\u1BA0\u1BAE-\u1BAF\u1BBB-\u1BBD\uA989-\uA98B\uA98F-\uA9B2\uA9E0-\uA9E4\uA9E7-\uA9EF\uA9FA-\uA9FE\uAA60-\uAA6F\uAA71-\uAA73\uAA7A\uAA7E-\uAA7F\uAAE0-\uAAEA\uABC0-\uABDA\u{10A00}\u{10A10}-\u{10A13}\u{10A15}-\u{10A17}\u{10A19}-\u{10A35}\u{11103}-\u{11126}\u{11144}\u{11147}\u{11380}-\u{11389}\u{1138B}\u{1138E}\u{11390}-\u{113B5}\u{11900}-\u{11906}\u{11909}\u{1190C}-\u{11913}\u{11915}-\u{11916}\u{11918}-\u{1192F}\u{11A00}\u{11A0B}-\u{11A32}\u{11A50}\u{11A5C}-\u{11A83}\u{11F04}-\u{11F10}\u{11F12}-\u{11F33}]/u;
// Indic_Conjunct_Break=Extend: grapheme extenders and ZWJ, but not ZWNJ, which explicitly breaks the conjunct.
const CONJUNCT_EXTEND = /(?!\u200c)[\p{Grapheme_Extend}\p{Emoji_Modifier}\u200d]/u;
// UAX #29 GB6-GB8: conjoining jamo ranges come from Unicode 17.0 HangulSyllableType.txt.
const HANGUL_L = /[\u1100-\u115F\uA960-\uA97C]/u;
const HANGUL_V = /[\u1160-\u11A7\uD7B0-\uD7C6]/u;
const HANGUL_T = /[\u11A8-\u11FF\uD7CB-\uD7FB]/u;
const HANGUL_JOIN = /^(?:L (?:L|V|LV|LVT)|(?:LV|V) [VT]|(?:LVT|T) T)$/;

function hangulSyllableType(character: string): string {
  const code = character.codePointAt(0) ?? 0;
  // Every 28th precomposed syllable from U+AC00 has no final consonant.
  if (code >= 0xac00 && code <= 0xd7a3) return (code - 0xac00) % 28 === 0 ? "LV" : "LVT";
  if (HANGUL_L.test(character)) return "L";
  if (HANGUL_V.test(character)) return "V";
  return HANGUL_T.test(character) ? "T" : "";
}

const isBreakControl = (c: string) =>
  CONTROL.test(c) && !PREPEND.test(c) && !EXTENDER.test(c) && c !== ZWJ;

/** Trims a cut prefix, also dropping trailing Prepend characters that would join `next` (UAX #29 GB9b). */
export function trimCutPrefix(prefix: string, next: string): string {
  const trimmed = prefix.trimEnd();
  const after = trimmed.length < prefix.length ? prefix.slice(trimmed.length) : next;
  const cp = after.codePointAt(0);
  const c = cp === undefined ? "" : String.fromCodePoint(cp);
  if (!c || isBreakControl(c)) return trimmed;
  let end = trimmed.length;
  while (end > 0) {
    const ch = Array.from(trimmed.slice(Math.max(0, end - 2), end)).at(-1) ?? "";
    if (!PREPEND.test(ch)) break;
    end -= ch.length;
  }
  return end === trimmed.length
    ? trimmed
    : trimCutPrefix(trimmed.slice(0, end), trimmed.slice(end));
}

export function truncate(text: string, maxLength = 50): string {
  const trimmed = text.trim();
  if (
    Number.isInteger(maxLength) &&
    maxLength >= 0 &&
    !NON_ASCII.test(trimmed.slice(0, maxLength + 1))
  ) {
    return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength).trimEnd() + "...";
  }
  let end = Math.trunc(maxLength);
  const characters: string[] = [];
  for (const character of trimmed) {
    characters.push(character);
    if (maxLength >= 0 && characters.length === end + 1) break;
  }
  if (characters.length <= maxLength) {
    return trimmed;
  }
  end = graphemeCutIndex(characters, end);
  return `${trimCutPrefix(characters.slice(0, end).join(""), characters[end] ?? "")}...`;
}

const splitsJoinedLetter = (characters: readonly string[], end: number) =>
  end > 0 &&
  end < characters.length &&
  endsInJoinedLetter(characters.slice(Math.max(0, end - 2), end + 1).join(""));

/** Moves a cut before `characters[end]` back so it does not split a letter, flag or emoji. */
export function graphemeCutIndex(characters: readonly string[], end: number): number {
  let cut = clusterCutIndex(characters, end);
  while (splitsJoinedLetter(characters, cut)) cut = clusterCutIndex(characters, cut - 1);
  return cut;
}

/**
 * Where to end `text` to keep at most `limit` UTF-16 units without splitting a letter, flag or emoji.
 * 0 when the first one is longer than `limit`.
 */
export function graphemeCutOffset(text: string, limit: number): number {
  if (text.length <= limit) return text.length;
  // Two more units hold the whole character at the cut.
  const characters = Array.from(text.slice(0, limit + 2));
  let end = characters.length;
  let units = Math.min(text.length, limit + 2);
  while (units > limit) units -= characters[--end]!.length;
  const cut = graphemeCutIndex(characters, end);
  while (end > cut) units -= characters[--end]!.length;
  return units;
}

/** `graphemePrefix` for code that also runs on Hermes, which lacks Intl.Segmenter. */
export function graphemePrefixWithoutSegmenter(text: string, limit: number): string {
  const end = graphemeCutOffset(text, limit);
  return end > 0 ? text.slice(0, end) : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

/** Moves a cut before `characters[end]` back so it does not split a grapheme cluster (UAX #29). */
export function clusterCutIndex(characters: readonly string[], end: number): number {
  if (characters[end - 1] === "\r" && characters[end] === "\n") return end - 1;
  if (isBreakControl(characters[end] ?? "")) return end;
  // GB9: a joiner always belongs to the character before it.
  while (end > 0 && (EXTENDER.test(characters[end] ?? "") || characters[end] === ZWJ)) {
    if (isBreakControl(characters[end - 1] ?? "")) break;
    end -= 1;
  }
  while (
    end > 0 &&
    HANGUL_JOIN.test(
      `${hangulSyllableType(characters[end - 1] ?? "")} ${hangulSyllableType(characters[end] ?? "")}`,
    )
  ) {
    end -= 1;
  }
  while (end > 0 && CONJUNCT_CONSONANT.test(characters[end] ?? "")) {
    let start = end - 1;
    let linked = false;
    while (start > 0) {
      const character = characters[start] ?? "";
      const isLinker = CONJUNCT_LINKER.test(character);
      if (!isLinker && !CONJUNCT_EXTEND.test(character)) break;
      linked ||= isLinker;
      start -= 1;
    }
    if (!linked || !CONJUNCT_CONSONANT.test(characters[start] ?? "")) break;
    end = start;
  }
  while (end > 0) {
    const joiner = end - 1;
    if (characters[joiner] !== ZWJ || !PICTOGRAPH.test(characters[end] ?? "")) break;

    let start = joiner - 1;
    while (EMOJI_EXTENDER.test(characters[start] ?? "")) {
      start -= 1;
    }
    if (!PICTOGRAPH.test(characters[start] ?? "")) break;
    end = start;
  }

  // Regional indicators pair up from the start of their run, so an odd count
  // before the cut means it would split a flag.
  if (/\p{RI}/u.test(characters[end] ?? "")) {
    let pairedIndicators = 0;
    while (/\p{RI}/u.test(characters[end - 1 - pairedIndicators] ?? "")) {
      pairedIndicators += 1;
    }
    end -= pairedIndicators % 2;
  }
  while (end > 0 && end < characters.length && PREPEND.test(characters[end - 1] ?? "")) end -= 1;
  return end;
}

/** Trims a thread search query and cuts it to the contract limit without splitting a grapheme. */
export function normalizeThreadSearchQuery(query: string): string {
  const trimmed = query.trim();
  if (trimmed.length <= THREAD_SEARCH_QUERY_MAX_LENGTH) return trimmed;
  const characters: string[] = [];
  let units = 0;
  let end = 0;
  for (const character of trimmed) {
    characters.push(character);
    if (units + character.length > THREAD_SEARCH_QUERY_MAX_LENGTH) break;
    units += character.length;
    end += 1;
  }
  end = graphemeCutIndex(characters, end);
  return trimCutPrefix(characters.slice(0, end).join(""), characters[end] ?? "");
}
