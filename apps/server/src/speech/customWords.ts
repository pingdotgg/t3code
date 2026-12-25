import type { SpeechCustomWords } from "@t3tools/contracts/speech";

// These scripts are written without spaces, so a neighbor in one of them still ends a word.
const UNSPACED_SCRIPTS = "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}";
const LETTER = `[[\\p{L}\\p{M}\\p{N}]--[${UNSPACED_SCRIPTS}]]`;
const WORD_CHARACTER = `[[\\p{L}\\p{M}\\p{N}\\p{Pc}]--[${UNSPACED_SCRIPTS}]]`;
const TOKEN = new RegExp(`${LETTER}(?:[^\\s${UNSPACED_SCRIPTS}]*${LETTER})?`, "gv");
const WORD_CHAR = new RegExp(`^${WORD_CHARACTER}$`, "v");

/** Fuzzy-matches preferred terms and rewrites aliases to their preferred spelling. */
export function makeSpeechTextCorrector(
  words: readonly string[],
  dictionary: SpeechCustomWords = [],
) {
  const MATCH_THRESHOLD = 0.18;

  const ASCII_SIMPLE = /^[a-z0-9]+$/i;
  const NON_ALNUM = /[^\p{L}\p{M}\p{N}]+/gu;
  const matchKey = (value: string) =>
    ASCII_SIMPLE.test(value)
      ? value.toLocaleLowerCase()
      : value.normalize("NFC").replace(NON_ALNUM, "").toLocaleLowerCase();

  const isAsciiKey = (value: string) => ASCII_SIMPLE.test(value);

  const SOUNDEX_MAP: Readonly<Record<string, string>> = {
    B: "1",
    F: "1",
    P: "1",
    V: "1",
    C: "2",
    G: "2",
    J: "2",
    K: "2",
    Q: "2",
    S: "2",
    X: "2",
    Z: "2",
    D: "3",
    T: "3",
    L: "4",
    M: "5",
    N: "5",
    R: "6",
  };
  const soundex = (value: string) => {
    const upper = value.toUpperCase();
    const first = upper[0] ?? "";
    let previous = SOUNDEX_MAP[first] ?? "0";
    let result = first;
    for (let i = 1; i < upper.length && result.length < 4; i += 1) {
      const next = SOUNDEX_MAP[upper[i]!] ?? "0";
      if (next !== "0" && next !== previous) result += next;
      previous = next;
    }
    return `${result}000`.slice(0, 4);
  };

  // Reuse two flat Int32Array rows across editDistance calls (inputs are capped at 50 chars).
  let prevRow = new Int32Array(64);
  let currRow = new Int32Array(64);
  const editDistance = (left: string, right: string) => {
    const rightLen = right.length;
    if (rightLen + 1 > prevRow.length) {
      prevRow = new Int32Array(rightLen + 1);
      currRow = new Int32Array(rightLen + 1);
    }
    for (let j = 0; j <= rightLen; j += 1) prevRow[j] = j;
    for (let i = 0; i < left.length; i += 1) {
      currRow[0] = i + 1;
      const leftChar = left.charCodeAt(i);
      for (let j = 0; j < rightLen; j += 1) {
        const sub = prevRow[j]! + (leftChar === right.charCodeAt(j) ? 0 : 1);
        const ins = currRow[j]! + 1;
        const del = prevRow[j + 1]! + 1;
        currRow[j + 1] = sub < ins ? (sub < del ? sub : del) : ins < del ? ins : del;
      }
      const swap = prevRow;
      prevRow = currRow;
      currRow = swap;
    }
    return prevRow[rightLen]!;
  };

  const preserveCase = (original: string, replacement: string) => {
    const letters = [...original].filter((character) => /\p{L}/u.test(character));
    if (letters.length > 0 && letters.every((character) => character === character.toUpperCase()))
      return replacement.toUpperCase();
    const firstLetter = [...original].find((character) => /\p{L}/u.test(character));
    // A term with its own capitals (iOS, macOS) keeps its spelling.
    if (
      firstLetter &&
      firstLetter === firstLetter.toUpperCase() &&
      replacement === replacement.toLowerCase()
    ) {
      const [first = "", ...rest] = [...replacement];
      return first.toUpperCase() + rest.join("");
    }
    return replacement;
  };

  type CustomWordKey = {
    readonly word: string;
    readonly key: string;
    readonly innerPossessives: number;
    readonly hasPossessive: boolean;
    readonly isAlpha: boolean;
    readonly soundex: string;
  };

  const possessive = /['’]s$/iu;
  const innerPossessivePattern = /['’]s(?=\s)/giu;
  const alphaOnly = /^[a-z]+$/i;
  const horizontalSpace = /^[\t\p{Zs}]+$/u;
  const validToken = /^[\p{L}\p{M}\p{N}'’-]+$/u;
  const innerPossessives = (value: string) => {
    if (!value.includes("'") && !value.includes("’")) return 0;
    return value.match(innerPossessivePattern)?.length ?? 0;
  };

  const customWordKeys = (words: readonly string[]): CustomWordKey[] =>
    words.flatMap((word) => {
      const sources = [word];
      if (word.includes("&")) sources.push(word.replaceAll("&", " and "));
      const keys = sources.flatMap((source) => {
        const key = matchKey(source);
        // A term that loses its symbols to one letter (C# -> c) would claim every standalone letter.
        const lostSymbols = key !== source.replace(/\s+/gu, "").toLocaleLowerCase();
        return key.length < 2 && lostSymbols ? [] : [key];
      });
      const wordInner = innerPossessives(word);
      const wordPossessive = possessive.test(word);
      return [...new Set(keys)].filter(isAsciiKey).map((key) => {
        const isAlpha = alphaOnly.test(key);
        return {
          word,
          key,
          innerPossessives: wordInner,
          hasPossessive: wordPossessive,
          isAlpha,
          soundex: isAlpha ? soundex(key) : "",
        };
      });
    });

  type Match = { readonly word: string; readonly score: number; readonly suffix: string };
  const bestMatch = (phrase: string, keys: readonly CustomWordKey[]) => {
    const key = matchKey(phrase);
    const hasApostrophe = phrase.includes("'") || phrase.includes("’");
    const suffix = hasApostrophe ? (phrase.match(possessive)?.[0] ?? "") : "";
    const stem = suffix ? key.slice(0, -1) : key;
    if (!isAsciiKey(stem) || stem.length > 50) return undefined;
    const inner = hasApostrophe ? innerPossessives(phrase) : 0;
    const keyIsAlpha = alphaOnly.test(key);
    const stemIsAlpha = suffix ? alphaOnly.test(stem) : keyIsAlpha;
    let keySoundex: string | undefined;
    let stemSoundex: string | undefined;
    let best: Match | undefined;
    for (let i = 0; i < keys.length; i += 1) {
      const custom = keys[i]!;
      if (inner > 0 && inner > custom.innerPossessives) continue;
      const keepSuffix = suffix !== "" && !custom.hasPossessive;
      const candidate = keepSuffix ? stem : key;
      const candLen = candidate.length;
      const custLen = custom.key.length;
      if (candLen === custLen && candidate === custom.key) {
        best = { word: custom.word, score: 0, suffix: keepSuffix ? suffix : "" };
        break;
      }
      if (candLen < 4 || custLen < 4) continue;
      const longest = candLen > custLen ? candLen : custLen;
      const lenDiff = candLen > custLen ? candLen - custLen : custLen - candLen;
      if (lenDiff > (longest * 0.25 > 2 ? longest * 0.25 : 2)) continue;
      const distance = editDistance(candidate, custom.key) / longest;
      // Even with a 0.3x phonetic discount, distances >= 0.6 can never beat MATCH_THRESHOLD (0.18).
      if (distance >= 0.6) continue;
      let score = distance;
      if (custom.isAlpha && (keepSuffix ? stemIsAlpha : keyIsAlpha)) {
        const candSoundex = keepSuffix
          ? (stemSoundex ??= soundex(stem))
          : (keySoundex ??= soundex(key));
        if (candSoundex === custom.soundex) score = distance * 0.3;
      }
      if (score < MATCH_THRESHOLD && (!best || score < best.score))
        best = { word: custom.word, score, suffix: keepSuffix ? suffix : "" };
    }
    return best;
  };

  // Native streaming partials repeat prefixes. Cache misses too, within this dictation only.
  const phrases = new Map<string, Match | null>();
  const matchPhrase = (phrase: string) => {
    if (phrase.length > 128) return bestMatch(phrase, keys);
    const cached = phrases.get(phrase);
    if (cached !== undefined) return cached;
    const match = bestMatch(phrase, keys) ?? null;
    if (phrases.size >= 512) phrases.clear();
    phrases.set(phrase, match);
    return match;
  };

  const apply = (text: string): string => {
    if (keys.length === 0) return text;
    const codePointBefore = (at: number) => {
      for (const start of at > 1 ? [at - 2, at - 1] : [at - 1]) {
        const value = text.codePointAt(start);
        if (value !== undefined && start + String.fromCodePoint(value).length === at)
          return String.fromCodePoint(value);
      }
      return undefined;
    };
    const codePointAt = (at: number) => {
      const value = text.codePointAt(at);
      return value === undefined ? undefined : String.fromCodePoint(value);
    };
    const boundsOk = (start: number, end: number) => {
      const before = start > 0 ? codePointBefore(start) : undefined;
      const after = end < text.length ? codePointAt(end) : undefined;
      return (
        !(before !== undefined && WORD_CHAR.test(before)) &&
        !(after !== undefined && WORD_CHAR.test(after))
      );
    };
    // Leave surrounding punctuation in the source; only horizontal whitespace can join words.
    const tokens: { start: number; end: number }[] = [];
    for (const match of text.matchAll(TOKEN)) {
      if (validToken.test(match[0])) {
        tokens.push({ start: match.index, end: match.index + match[0].length });
      }
    }
    if (tokens.length === 0) return text;
    const joined = new Uint8Array(tokens.length);
    for (let i = 0; i + 1 < tokens.length; i += 1) {
      if (horizontalSpace.test(text.slice(tokens[i]!.end, tokens[i + 1]!.start))) joined[i] = 1;
    }
    const output: string[] = [];
    let cursor = 0;
    for (let index = 0; index < tokens.length;) {
      let maxCount = 1;
      const limit = Math.min(4, tokens.length - index);
      while (maxCount < limit && joined[index + maxCount - 1] === 1) maxCount += 1;
      let best: (Match & { readonly count: number }) | undefined;
      const first = tokens[index]!;
      for (let count = maxCount; count >= 1; count -= 1) {
        const end = tokens[index + count - 1]!.end;
        if (!boundsOk(first.start, end)) continue;
        const match = matchPhrase(text.slice(first.start, end));
        if (
          match &&
          (!best || match.score < best.score || (match.score === best.score && count < best.count))
        ) {
          best = { count, ...match };
          // The longest exact match wins; fuzzy ties go shorter so they do not swallow the next word.
          if (best.score === 0) break;
        }
      }
      if (!best) {
        index += 1;
        continue;
      }
      const last = tokens[index + best.count - 1]!;
      output.push(
        text.slice(cursor, first.start),
        preserveCase(text.slice(first.start, last.end - best.suffix.length), best.word),
        best.suffix,
      );
      cursor = last.end;
      index += best.count;
    }
    output.push(text.slice(cursor));
    return output.join("");
  };

  const keys = customWordKeys(words);
  const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const foldApostrophes = (value: string) => value.replaceAll("’", "'");
  const escapeSpelling = (value: string) =>
    escapePattern(value).replace(/['’]/g, "['’]").replaceAll(" ", "[\\t\\p{Zs}]+");

  const { spellings } = normalizeSpeechCustomWords(dictionary);
  if (spellings.length === 0) return apply;
  const lookup = new Map(
    spellings.map(({ spelling, term }) => [spelling.toLocaleLowerCase(), term]),
  );
  const foldedLookup = new Map<string, string>();
  for (const { spelling, term } of spellings) {
    const key = foldApostrophes(spelling).toLocaleLowerCase();
    if (!foldedLookup.has(key)) foldedLookup.set(key, term);
  }
  // A Turkish host lowercases I to dotless ı, so a match in capitals misses its English spelling.
  // The host's casing still decides first, because Turkish tells I from i.
  let anyLocaleLookup: Map<string, string> | undefined;
  const lookupAnyLocale = (matched: string) => {
    if (!anyLocaleLookup) {
      anyLocaleLookup = new Map();
      for (const { spelling, term } of spellings) {
        const key = foldApostrophes(spelling).toLowerCase();
        if (!anyLocaleLookup.has(key)) anyLocaleLookup.set(key, term);
      }
    }
    return anyLocaleLookup.get(foldApostrophes(matched).toLowerCase());
  };
  const branches = [...new Set(spellings.map(({ spelling }) => escapeSpelling(spelling)))];
  const pattern = new RegExp(
    `(?<!${WORD_CHARACTER})(?:${branches.join("|")})(?!${WORD_CHARACTER})`,
    "giv",
  );
  return (text: string) => {
    let output = "";
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
      output += apply(text.slice(cursor, match.index));
      const spoken = normalizeWord(match[0]);
      const matched = spoken.toLocaleLowerCase();
      output +=
        lookup.get(matched) ??
        foldedLookup.get(foldApostrophes(matched)) ??
        lookupAnyLocale(spoken) ??
        match[0];
      cursor = match.index + match[0].length;
    }
    return output + apply(text.slice(cursor));
  };
}

const ALIAS_CACHE_MAX = 64;
const aliasCorrectorCache = new Map<string, (text: string) => string>();

export function applySpeechAliases(text: string, words: SpeechCustomWords): string {
  if (words.length === 0) return text;
  const cacheKey = JSON.stringify(words);
  let corrector = aliasCorrectorCache.get(cacheKey);
  if (!corrector) {
    corrector = makeSpeechTextCorrector([], words);
    if (aliasCorrectorCache.size >= ALIAS_CACHE_MAX) aliasCorrectorCache.clear();
    aliasCorrectorCache.set(cacheKey, corrector);
  }
  return corrector(text);
}

/** Hints first, so they survive the 100-term cap that cloud providers such as xAI enforce. */
export const speechRecognitionWords = (
  hints: readonly string[] | undefined,
  terms: readonly string[],
  accepts?: (term: string) => boolean,
): string[] => {
  const words = [...new Set([...(hints ?? []), ...terms])];
  return (accepts ? words.filter(accepts) : words).slice(0, 100);
};

const normalizeWord = (word: string) => word.replace(/\s+/g, " ").trim();

export function normalizeSpeechCustomWords(words: SpeechCustomWords) {
  const seen = new Map<string, string>();
  const terms: string[] = [];
  const spellings: { readonly spelling: string; readonly term: string }[] = [];
  for (const { term, aliases } of words.slice(0, 100)) {
    const named = normalizeWord(term);
    if (!named || named.length > 50) continue;
    // The first spelling wins. A later entry named like it lends its aliases to that first term,
    // because cleanup corrects the text again and must not change it.
    const preferred = seen.get(named.toLocaleLowerCase()) ?? named;
    for (const spelling of [named, ...aliases.slice(0, 8).map(normalizeWord)]) {
      const key = spelling.toLocaleLowerCase();
      if (!spelling || spelling.length > 50 || seen.has(key)) continue;
      seen.set(key, preferred);
      if (spelling === preferred) terms.push(preferred);
      spellings.push({ spelling, term: preferred });
    }
  }
  spellings.sort((left, right) => right.spelling.length - left.spelling.length);
  return { terms, spellings };
}
