// Rust's char classes, which the reference decoder was written against. JS `\s` and
// `String.trim` differ from Rust (U+0085, U+FEFF), so whitespace is spelled out.
const WHITESPACE = /^\p{White_Space}$/u;
const ALPHABETIC = /^\p{Alphabetic}$/u;
const NUMERIC = /^\p{N}$/u;
const UPPERCASE = /^\p{Uppercase}$/u;
const LOWERCASE = /^\p{Lowercase}$/u;

export const isWhitespace = (ch: string) => WHITESPACE.test(ch);
export const isAlphabetic = (ch: string) => ALPHABETIC.test(ch);
export const isNumeric = (ch: string) => NUMERIC.test(ch);
export const isAlphanumeric = (ch: string) => isAlphabetic(ch) || isNumeric(ch);
export const isUppercase = (ch: string) => UPPERCASE.test(ch);
export const isLowercase = (ch: string) => LOWERCASE.test(ch);
export const isAsciiDigit = (ch: string) => ch >= "0" && ch <= "9";

export const chars = (text: string): string[] => Array.from(text);
export const firstChar = (text: string): string | undefined =>
  text.length === 0 ? undefined : String.fromCodePoint(text.codePointAt(0)!);
export const lastChar = (text: string): string | undefined => chars(text).at(-1);

export const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");

type CharTest = string | ((ch: string) => boolean);
const matcher = (set: CharTest) =>
  typeof set === "string" ? (ch: string) => set.includes(ch) : set;

export function trimStartChars(text: string, set: CharTest): string {
  const test = matcher(set);
  let at = 0;
  for (const ch of text) {
    if (!test(ch)) break;
    at += ch.length;
  }
  return text.slice(at);
}

export function trimEndChars(text: string, set: CharTest): string {
  const test = matcher(set);
  const list = chars(text);
  let end = list.length;
  while (end > 0 && test(list[end - 1]!)) end -= 1;
  return list.slice(0, end).join("");
}

export const trimChars = (text: string, set: CharTest) =>
  trimEndChars(trimStartChars(text, set), set);

export const trimEndWhitespace = (text: string) => trimEndChars(text, isWhitespace);

export const endsWithAny = (text: string, set: string) => {
  const last = lastChar(text);
  return last !== undefined && set.includes(last);
};

export const startsWithAny = (text: string, set: string) => {
  const first = firstChar(text);
  return first !== undefined && set.includes(first);
};

export const containsAny = (text: string, set: string) =>
  chars(set).some((ch) => text.includes(ch));

/** Rust's `split_whitespace`, with each word's UTF-16 offset. */
export function whitespaceWords(
  text: string,
): Array<{ readonly word: string; readonly start: number }> {
  const words: Array<{ word: string; start: number }> = [];
  let start = -1;
  let at = 0;
  for (const ch of text) {
    if (isWhitespace(ch)) {
      if (start >= 0) words.push({ word: text.slice(start, at), start });
      start = -1;
    } else if (start < 0) {
      start = at;
    }
    at += ch.length;
  }
  if (start >= 0) words.push({ word: text.slice(start), start });
  return words;
}

export const splitWhitespace = (text: string) => whitespaceWords(text).map(({ word }) => word);
