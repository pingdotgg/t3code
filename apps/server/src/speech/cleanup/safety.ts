import { isCjk } from "./atoms.ts";
import { bareCase, norm, number } from "./itn.ts";
import {
  chars,
  containsAny,
  endsWithAny,
  isAlphabetic,
  isAlphanumeric,
  isAsciiDigit,
  isLowercase,
  isNumeric,
  isUppercase,
  lastChar,
  startsWithAny,
  trimEndChars,
  trimStartChars,
  utf8Length,
} from "./text.ts";

export type Action = "keep" | "filler" | "opener" | "restart" | "correction";

const isWordCharacter = (ch: string) => isAlphabetic(ch) || isNumeric(ch) || ch === "_";

/** A word as vocabulary protection compares it: lowercased, NFC, edge punctuation off. */
function bare(word: string): string {
  const lowered = word.toLowerCase().normalize("NFC");
  return trimEndChars(
    trimStartChars(lowered, (ch) => !(isWordCharacter(ch) || ch === "$" || ch === "#")),
    (ch) => !(isWordCharacter(ch) || ch === "%" || ch === "#" || ch === "+"),
  );
}

/** Dictionary terms, word by word. A term of several words protects each; one letter, none. */
export class ProtectedTerms {
  private readonly words: ReadonlySet<string>;
  constructor(terms: Iterable<string> = []) {
    const words = new Set<string>();
    for (const term of terms)
      for (const word of term.split(/\p{White_Space}+/u)) {
        const value = bare(word);
        if (chars(value).length >= 2) words.add(value);
      }
    this.words = words;
  }
  contains(word: string): boolean {
    return this.words.has(bare(word));
  }
}

const apostrophe = (word: string) => norm(word).replaceAll("’", "'");

/** Structured tokens are never repunctuated; plain integers may change clause punctuation. */
export function surfaceLocked(word: string): boolean {
  const list = chars(word);
  return (
    list.some(isCjk) ||
    containsAny(word, "。、，！？：；") ||
    containsAny(word, "@/\\_`-") ||
    word.startsWith("--") ||
    (list.some(isNumeric) && !chars(norm(word)).every(isAsciiDigit)) ||
    list.some((ch, i) => i + 1 < list.length && isLowercase(ch) && isUppercase(list[i + 1]!)) ||
    (word.includes(".") &&
      word.split(".").filter((part) => chars(part).some(isAlphanumeric)).length > 1)
  );
}

export const caseLocked = (word: string) => surfaceLocked(word) || chars(word).some(isNumeric);

const isVocalBackchannel = (word: string) => ["uh-huh", "mm-hmm", "mm-hm", "uh-uh"].includes(word);

const isNegation = (word: string) =>
  [
    "no",
    "not",
    "never",
    "none",
    "nothing",
    "nobody",
    "cannot",
    "neither",
    "nor",
    "without",
  ].includes(word) || word.endsWith("n't");

function isProtected(word: string, terms: ProtectedTerms): boolean {
  const bareWord = apostrophe(word);
  if (isVocalBackchannel(bareWord)) return terms.contains(word);
  return (
    terms.contains(word) ||
    caseLocked(word) ||
    chars(word).some(isCjk) ||
    word.includes("-") ||
    isNegation(bareWord)
  );
}

const CLOSERS = "\"'”’)]}»";
const endsTerminal = (word: string) => endsWithAny(trimEndChars(word, CLOSERS), ".?!。？！");

export const startsUppercaseLetter = (word: string) => {
  const first = chars(trimStartChars(word, "\"'([{“‘«"))[0];
  return first !== undefined && isUppercase(first);
};

const endsWord = (word: string) => {
  const last = lastChar(word);
  return last !== undefined && isAlphanumeric(last);
};
const endsWordOrApostrophe = (word: string) => {
  const last = lastChar(word);
  return last !== undefined && (isAlphanumeric(last) || last === "'" || last === "’");
};

/** Quotative "like" before reported speech, never "was like super flaky". */
function quotative(words: ReadonlyArray<string>, i: number): boolean {
  if (i === 0 || i + 1 === words.length || norm(words[i]!) !== "like") return false;
  const left = apostrophe(words[i - 1]!);
  const right = apostrophe(words[i + 1]!);
  return (
    [
      "am",
      "is",
      "are",
      "was",
      "were",
      "be",
      "been",
      "i'm",
      "he's",
      "she's",
      "it's",
      "we're",
      "they're",
      "you're",
      "say",
      "says",
      "said",
      "go",
      "goes",
      "went",
    ].includes(left) &&
    (startsWithAny(words[i + 1]!, '"“‘') ||
      [
        "i",
        "we",
        "you",
        "he",
        "she",
        "they",
        "it",
        "let's",
        "wait",
        "stop",
        "hey",
        "wow",
        "oh",
        "what",
        "why",
        "how",
      ].includes(right))
  );
}

/** "I mean" as subject and verb right after an unpunctuated subordinator ("what I mean is"). */
function subordinateIMean(words: ReadonlyArray<string>, actions: ReadonlyArray<Action>, i: number) {
  return (
    i > 0 &&
    i + 1 < words.length &&
    actions[i] === "filler" &&
    actions[i + 1] === "filler" &&
    norm(words[i]!) === "i" &&
    norm(words[i + 1]!) === "mean" &&
    endsWord(words[i - 1]!) &&
    ["when", "whenever", "what", "whatever", "if"].includes(norm(words[i - 1]!))
  );
}

/** "sixty" and "60" are cardinal, "second" and "2nd" ordinal; other words are neither. */
function numberKind(word: string) {
  const value = number([word]) ?? (chars(word).some(isNumeric) ? norm(word) : undefined);
  if (value === undefined) return undefined;
  const last = lastChar(value);
  return last !== undefined && isNumeric(last) ? "cardinal" : "ordinal";
}

const MAX_REPEATED_WORDS = 4;
const CLAUSE_ADVERBS = [
  "actually",
  "anyway",
  "apparently",
  "basically",
  "clearly",
  "definitely",
  "exactly",
  "honestly",
  "hopefully",
  "kinda",
  "literally",
  "maybe",
  "mostly",
  "obviously",
  "ok",
  "okay",
  "probably",
  "really",
  "right",
  "seriously",
  "sure",
  "technically",
  "though",
  "totally",
  "whatever",
  "yeah",
  "yes",
];

/**
 * "I mean" closing the filler run before `first`, correcting the kept word `before` ("the
 * header, I mean the footer"), never opening a clause ("On the server, I mean the logs are
 * empty"). The replacement is a number for a number, a name for a name, one new word ending
 * the clause, alone or after repeated words, or new words leading back to the rejected one.
 */
function correctingIMean(
  words: ReadonlyArray<string>,
  actions: ReadonlyArray<Action>,
  before: number,
  first: number,
) {
  if (
    before < 0 ||
    first - before < 3 ||
    first >= words.length ||
    actions[before] !== "keep" ||
    actions[first] !== "keep" ||
    actions[first - 1] !== "filler" ||
    norm(words[first - 2]!) !== "i" ||
    norm(words[first - 1]!) !== "mean" ||
    !endsWord(words[first - 1]!) ||
    endsTerminal(words[before]!)
  )
    return false;
  const rejected = words[before]!;
  const replacement = words[first]!;
  if (norm(rejected) === "" || sameWord(rejected, replacement)) return false;
  const kind = numberKind(rejected);
  if (kind !== undefined && kind === numberKind(replacement)) return true;
  if (before === 0 || endsTerminal(words[before - 1]!)) return false;
  if (
    (startsUppercaseLetter(rejected) && startsUppercaseLetter(replacement)) ||
    (surfaceLocked(rejected) && surfaceLocked(replacement))
  )
    return apostrophe(replacement).split("'")[0] !== "i";
  const kept = (at: number) => at < words.length && actions[at] === "keep";
  const endsClause = (at: number) => at + 1 === words.length || !endsWord(words[at]!);
  if (endsClause(first)) return !CLAUSE_ADVERBS.includes(norm(replacement));
  if (kept(first + 1) && sameWord(rejected, words[first + 1]!))
    return !sameWord(words[before - 1]!, replacement);
  for (let back = 1; back <= MAX_REPEATED_WORDS; back += 1) {
    const from = before - back;
    if (from < 0 || actions[from] !== "keep" || !endsWord(words[from]!)) return false;
    if (!sameWord(words[from]!, replacement)) continue;
    let at = first + 1;
    while (
      at < first + back &&
      kept(at) &&
      endsWord(words[at]!) &&
      sameWord(words[from + at - first]!, words[at]!)
    )
      at += 1;
    if (!kept(at)) continue;
    if (endsClause(at) && !sameWord(words[from + at - first]!, words[at]!)) return true;
    const last = first + back;
    if (at === last || !kept(last)) continue;
    let open = at;
    while (open < last && endsWord(words[open]!)) open += 1;
    if (open === last && sameWord(rejected, words[last]!)) return true;
  }
  return false;
}

/** Emphatic or transitive verb "like" ("I do like the layout"), never filler "like". */
function grammaticalVerbLike(words: ReadonlyArray<string>, i: number): boolean {
  if (i === 0 || i + 1 >= words.length || norm(words[i]!) !== "like") return false;
  if (!endsWordOrApostrophe(words[i - 1]!)) return false;
  const left = apostrophe(words[i - 1]!);
  const right = apostrophe(words[i + 1]!);
  const isGerund =
    utf8Length(right) >= 5 &&
    right.endsWith("ing") &&
    !["anything", "everything", "nothing", "something"].includes(right);
  const definite =
    isGerund ||
    [
      "the",
      "this",
      "that",
      "these",
      "those",
      "it",
      "them",
      "him",
      "her",
      "us",
      "me",
      "you",
      "my",
      "our",
      "your",
      "his",
      "its",
      "their",
    ].includes(right);
  const anyNoun = definite || right === "a" || right === "an";
  if (["i", "you", "we", "they", "who"].includes(left)) return anyNoun && endsWord(words[i]!);
  const prev2 =
    i >= 2 && endsWordOrApostrophe(words[i - 2]!) ? apostrophe(words[i - 2]!) : undefined;
  switch (left) {
    case "don't":
    case "doesn't":
    case "didn't":
      return anyNoun;
    case "do":
    case "does":
    case "did":
      return (
        definite &&
        prev2 !== undefined &&
        ![
          "to",
          "let's",
          "lets",
          "can",
          "could",
          "will",
          "would",
          "shall",
          "should",
          "may",
          "might",
          "must",
        ].includes(prev2)
      );
    case "actually":
    case "really":
      return anyNoun && prev2 !== undefined && ["i", "you", "we", "they", "who"].includes(prev2);
    default:
      return false;
  }
}

const idiomaticLaLa = (words: ReadonlyArray<string>, i: number) =>
  norm(words[i]!) === "la" &&
  ((i + 1 < words.length && norm(words[i + 1]!) === "la") ||
    (i > 0 && norm(words[i - 1]!) === "la"));

/** Comma-separated `[object, subject]` pronoun boundary ("drop it, it works"). */
function clauseBoundaryRepeat(words: ReadonlyArray<string>, start: number, end: number) {
  if (end - start !== 1 || start === 0 || end + 1 >= words.length) return false;
  const word = words[start]!;
  if (!word.endsWith(",")) return false;
  const bareWord = norm(word);
  if (!["it", "that", "this"].includes(bareWord) || norm(words[end]!) !== bareWord) return false;
  const prevRaw = words[start - 1]!;
  if (!endsWord(prevRaw)) return false;
  const prev = norm(prevRaw);
  if (
    [
      "and",
      "but",
      "or",
      "nor",
      "so",
      "yet",
      "if",
      "when",
      "whenever",
      "while",
      "because",
      "since",
      "although",
      "though",
      "unless",
      "until",
      "whereas",
      "whether",
      "where",
      "i",
      "you",
      "he",
      "she",
      "we",
      "they",
      "who",
      "the",
      "a",
      "an",
      "am",
      "is",
      "are",
      "was",
      "were",
    ].includes(prev)
  )
    return false;
  if (start === 1 && ["at", "by", "for", "from", "in", "of", "on", "to", "with"].includes(prev))
    return false;
  return ![
    "i",
    "you",
    "he",
    "she",
    "we",
    "they",
    "the",
    "a",
    "an",
    "my",
    "our",
    "your",
    "his",
    "her",
    "their",
  ].includes(apostrophe(words[end + 1]!));
}

function clauseFinalActually(
  words: ReadonlyArray<string>,
  actions: ReadonlyArray<Action>,
  start: number,
  end: number,
) {
  return (
    end - start >= 2 &&
    actions.slice(start, end).includes("correction") &&
    norm(words[end - 1]!) === "actually" &&
    (end === words.length ||
      endsTerminal(words[end - 1]!) ||
      endsWithAny(trimEndChars(words[end - 1]!, "\"'”’)]}"), ";:"))
  );
}

function pairedReplacementAllows(
  words: ReadonlyArray<string>,
  start: number,
  end: number,
  i: number,
  terms: ProtectedTerms,
): boolean {
  if (end >= words.length) return false;
  const word = words[i]!;
  const bareWord = apostrophe(word);
  const right = words[end]!;
  const rightBare = apostrophe(right);
  if (isNegation(bareWord)) {
    const cueNo =
      bareWord === "no" &&
      !["what", "why", "how", "where", "who", "when"].includes(rightBare) &&
      words
        .slice(start, end)
        .some((w) => ["wait", "sorry", "mean", "meant", "instead", "rather"].includes(norm(w)));
    if (!cueNo && !isNegation(rightBare)) return false;
  }
  if (chars(word).some(isNumeric) && !chars(right).some(isNumeric) && number([right]) === undefined)
    return false;
  if (chars(word).some(isCjk) && !chars(right).some(isCjk)) return false;
  const bothCapitalized = startsUppercaseLetter(word) && startsUppercaseLetter(right);
  if (
    (surfaceLocked(word) || word.includes("-")) &&
    !surfaceLocked(right) &&
    !right.includes("-") &&
    !bothCapitalized
  )
    return false;
  if (terms.contains(word) && !terms.contains(right) && !surfaceLocked(right) && !bothCapitalized)
    return false;
  return true;
}

/** Structured tokens repeat only with the same casing: "fooBar, foobar" is not a repeat. */
const sameWord = (a: string, b: string) =>
  norm(a) !== "" &&
  (caseLocked(a) || caseLocked(b) ? bareCase(a) === bareCase(b) : norm(a) === norm(b));

const sameWords = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.every((a, k) => sameWord(a, right[k]!));

/** Positions in `start..end` covered by a stacked or suffix exact repeat of `words[end..]`. */
function repeatedMask(
  words: ReadonlyArray<string>,
  actions: ReadonlyArray<Action>,
  start: number,
  end: number,
): boolean[] {
  const len = end - start;
  const validTail = Array.from({ length: len + 1 }, () => false);
  const stepEnd: Array<{ next: number; repeated: boolean } | undefined> = Array.from(
    { length: len },
    () => undefined,
  );
  validTail[len] = true;
  for (let off = len - 1; off >= 0; off -= 1) {
    const idx = start + off;
    if (actions[idx] === "filler" && validTail[off + 1]) {
      validTail[off] = true;
      stepEnd[off] = { next: off + 1, repeated: false };
      continue;
    }
    for (let nextOff = len; nextOff > off; nextOff -= 1) {
      if (!validTail[nextOff]) continue;
      const n = nextOff - off;
      if (
        end + n <= words.length &&
        actions.slice(end, end + n).every((a) => a === "keep") &&
        sameWords(words.slice(idx, start + nextOff), words.slice(end, end + n)) &&
        !(n === 1 && ["no", "not", "never"].includes(norm(words[idx]!)))
      ) {
        validTail[off] = true;
        stepEnd[off] = { next: nextOff, repeated: true };
        break;
      }
    }
  }
  const mask = Array.from({ length: len }, () => false);
  let cur = validTail.findIndex((valid, off) => valid && off < len);
  while (cur >= 0 && cur < len) {
    const step = stepEnd[cur];
    if (!step) break;
    if (step.repeated) mask.fill(true, cur, step.next);
    cur = step.next;
  }
  return mask;
}

/**
 * Permanent vetoes. A proposed deletion run comes back whole when it would lose a protected
 * word without a matching replacement, cross a sentence end without an exact repeat, or is
 * grammatical context. `paired` marks structural reparandum+cue states only. An all-delete
 * line is restored. Returns how many words were restored.
 */
export function enforce(
  words: ReadonlyArray<string>,
  actions: Action[],
  paired: ReadonlyArray<boolean>,
  terms: ProtectedTerms,
): number {
  let restored = 0;
  let start = 0;
  while (start < actions.length) {
    if (actions[start] === "keep") {
      start += 1;
      continue;
    }
    let end = start;
    const kind = actions[start]!;
    if (kind === "filler" || kind === "opener")
      while (end < actions.length && actions[end] === kind) end += 1;
    else while (end < actions.length && actions[end] !== "keep") end += 1;
    let prevKept = start - 1;
    while (prevKept >= 0 && actions[prevKept] !== "keep") prevKept -= 1;
    if (prevKept >= 0 && !endsTerminal(words[prevKept]!)) {
      let termIdx = start;
      while (termIdx < end && !endsTerminal(words[termIdx]!)) termIdx += 1;
      if (termIdx < end && !actions.slice(start, termIdx + 1).every((a) => a === "filler")) {
        const n = termIdx + 1 - start;
        const exactRepeat =
          end + n <= words.length &&
          actions.slice(end, end + n).every((a) => a === "keep") &&
          sameWords(words.slice(start, termIdx + 1), words.slice(end, end + n)) &&
          endsTerminal(words[end + n - 1]!) &&
          !(n === 1 && ["no", "not", "never"].includes(norm(words[start]!)));
        if (!exactRepeat) {
          actions.fill("keep", start, termIdx + 1);
          restored += n;
          start = termIdx + 1;
          continue;
        }
      }
    }
    const spanPaired = start === 0 || !paired[start - 1] || actions[start - 1] !== "keep";
    const repeated = repeatedMask(words, actions, start, end);
    let veto =
      clauseFinalActually(words, actions, start, end) || clauseBoundaryRepeat(words, start, end);
    for (let i = start; i < end && !veto; i += 1) {
      veto =
        ((quotative(words, i) || grammaticalVerbLike(words, i)) && actions[i] !== "keep") ||
        idiomaticLaLa(words, i) ||
        (!repeated[i - start] &&
          isProtected(words[i]!, terms) &&
          !(spanPaired && paired[i] && pairedReplacementAllows(words, start, end, i, terms)));
    }
    if (veto) {
      actions.fill("keep", start, end);
      restored += end - start;
    } else {
      for (let i = start; i < end; i += 1) {
        if (subordinateIMean(words, actions, i)) {
          actions.fill("keep", i, i + 2);
          restored += 2;
        }
      }
      if (kind === "filler" && correctingIMean(words, actions, start - 1, end)) {
        actions.fill("keep", end - 2, end);
        restored += 2;
      }
    }
    start = end;
  }
  if (!actions.includes("keep")) {
    restored += actions.length;
    actions.fill("keep");
  }
  return restored;
}
