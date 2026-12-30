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

const CORRECTION_START = 11;
const CORRECTION_CONTINUE = 12;
const CUE_START = 13;
const CUE_CONTINUE = 14;

const actionOf = (state: number): Action =>
  state === 0
    ? "keep"
    : state <= 2
      ? "opener"
      : state <= 6
        ? "filler"
        : state <= 10
          ? "restart"
          : "correction";

const WEEKDAY = /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i;
const NUMERAL = /^\d+(?:\.\d+)*$/;
const CLOCK = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;
const PREPOSITION = /^(?:at|on|to|from|by|for|in)$/i;
const NAME = /^[A-Z][a-zA-Z]+$/;

const sameValueKind = (left: string, right: string) =>
  [WEEKDAY, NUMERAL, CLOCK, /^(?:true|false)$/i].some(
    (kind) => kind.test(left) && kind.test(right),
  ) ||
  (number([left]) !== undefined && number([right]) !== undefined);

/**
 * The changed value on each side of a cue. When the phrase around it repeats ("on the staging
 * server, sorry, on the main server"), the shared prefix stays on the left, so safety compares
 * 3.10 with 3.11 and not 3.10 with "Python".
 */
function substitution(words: ReadonlyArray<string>, cue: number) {
  const right = cue + 1;
  for (let n = Math.min(4, cue, words.length - right); n >= 2; n -= 1) {
    const left = cue - n;
    let same = 0;
    while (same < n && sameWord(words[left + same]!, words[right + same]!)) same += 1;
    if (same === n) continue;
    const sameLast = sameWord(words[cue - 1]!, words[cue + n]!);
    // Only the number changes: "45 minutes, no, 25 minutes".
    if (same === 0) {
      if (n === 2 && sameLast && NUMERAL.test(words[left]!) && NUMERAL.test(words[right]!))
        return { from: left, to: right, matched: true };
      continue;
    }
    if (n - same > 2 || (n - same === 2 && !sameLast)) continue;
    // Only the unit changes: a number belongs to its unit, so both are replaced.
    const at = NUMERAL.test(words[left + same - 1]!) ? same - 1 : same;
    return { from: left + at, to: right + at, matched: true };
  }
  return { from: cue - 1, to: right, matched: false };
}

/** "Do A, sorry B.": single letters ending the sentence after a word that takes a label. */
const isLabelEdit = (words: ReadonlyArray<string>, from: number, to: number) =>
  /^[A-Z],?$/.test(words[from]!) &&
  /^[A-Z][.!?]?$/.test(words[to]!) &&
  (to === words.length - 1 || endsTerminal(words[to]!)) &&
  /^(?:do|use|choose|select|pick|run|try|option|plan|tab|version|branch|file|case|step)$/i.test(
    words[from - 1] ?? "",
  );

/** Another "yes" or negation in the sentence: "yes for Monday, no for Tuesday". */
function hasOtherAnswer(words: ReadonlyArray<string>, cue: number): boolean {
  const answers = (word: string) => norm(word) === "yes" || isNegation(apostrophe(word));
  for (let i = cue - 1; i >= 0 && !endsTerminal(words[i]!); i -= 1)
    if (answers(words[i]!)) return true;
  for (let i = cue + 1; i < words.length; i += 1) {
    if (answers(words[i]!)) return true;
    if (endsTerminal(words[i]!)) return false;
  }
  return false;
}

/** Whether "no" replaces a value. In doubt it is a negation, and dropping it inverts the text. */
function correctingNo(
  words: ReadonlyArray<string>,
  cue: number,
  from: number,
  to: number,
  predicted: boolean,
): boolean {
  const end = to + (cue - 1 - from);
  const last = words[end]!;
  if (!words[cue - 1]!.endsWith(",") || last.endsWith(",") || hasOtherAnswer(words, cue))
    return false;
  const next = words[end + 1];
  // Otherwise a new clause can follow: "Alice, no, Bob was invited".
  const continues =
    next === undefined ||
    endsTerminal(last) ||
    /^(?:at|for|in|on|to|with|by|before|after|then|and|morning|afternoon|evening|instead)$/.test(
      norm(next),
    );
  const old = bareCase(words[from]!);
  const replacement = bareCase(words[to]!);
  if (WEEKDAY.test(old) && !continues) return false;
  const afterPreposition = PREPOSITION.test(words[from - 1] ?? "");
  if (afterPreposition && from === 1) return false;
  const paired = sameValueKind(old, replacement);
  if (predicted && words[cue]!.endsWith(","))
    return to > cue + 1 || paired || (continues && NAME.test(old) && NAME.test(replacement));
  // Only "at 3, no at 4": in "errors on Monday, no on Tuesday" the "no" can be an answer.
  return to === cue + 2 && norm(words[from - 1]!) === "at" && paired;
}

/**
 * The tagger can delete the instruction with the corrected value, or leave a repeated label.
 * Moves such a correction onto the value alone, before the vetoes judge it. Returns the "no"
 * cues that are not negations and how many words came back.
 */
function alignCorrections(words: ReadonlyArray<string>, states: number[]) {
  const correctingNos = new Set<number>();
  let restored = 0;
  // Quoted text can be a literal to keep, so only the tagger edits it.
  if (words.some((word) => containsAny(word, '"“”`') || startsWithAny(word, "'‘")))
    return { correctingNos, restored };
  for (let cue = 2; cue + 1 < words.length; cue += 1) {
    if (!/^(?:sorry|no),?$/i.test(words[cue]!)) continue;
    const predicted = states[cue] === CUE_START;
    const { from, to, matched } = substitution(words, cue);
    if (
      !/^[a-z0-9]+(?:[.:][0-9]+)*,?$/i.test(words[from]!) ||
      !/^[a-z0-9]+(?:[.:][0-9]+)*[.!?,]?$/i.test(words[to]!) ||
      states.slice(cue + 1, to + 1).some((state) => state !== 0)
    )
      continue;
    const isNo = norm(words[cue]!) === "no";
    if (
      isNo
        ? !correctingNo(words, cue, from, to, predicted)
        : !(predicted && matched) && !isLabelEdit(words, from, to)
    )
      continue;
    let begin = from;
    if (predicted) {
      begin = cue - 1;
      while (begin > 0 && states[begin] === CORRECTION_CONTINUE) begin -= 1;
      if (
        states[begin] !== CORRECTION_START ||
        begin > from ||
        words.slice(begin, cue).some(endsTerminal)
      )
        continue;
    } else if (states.slice(from, cue + 1).some((state) => state !== 0)) continue;
    restored += from - begin;
    states.fill(0, begin, from);
    states[from] = CORRECTION_START;
    states.fill(CORRECTION_CONTINUE, from + 1, cue);
    states[cue] = CUE_START;
    states.fill(CUE_CONTINUE, cue + 1, to);
    if (isNo) correctingNos.add(cue);
  }
  return { correctingNos, restored };
}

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
 * grammatical context. An all-delete line is restored. `states` are the tagger's, corrected in
 * place; `restored` counts the words that came back.
 */
export function enforce(
  words: ReadonlyArray<string>,
  states: number[],
  terms: ProtectedTerms,
): { readonly actions: Action[]; readonly restored: number } {
  const aligned = alignCorrections(words, states);
  const actions = states.map(actionOf);
  const paired = states.map((state) => state >= CORRECTION_START);
  let restored = aligned.restored;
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
          !(
            spanPaired &&
            paired[i] &&
            (aligned.correctingNos.has(i) || pairedReplacementAllows(words, start, end, i, terms))
          ));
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
    }
    start = end;
  }
  if (!actions.includes("keep")) {
    restored += actions.length;
    actions.fill("keep");
  }
  return { actions, restored };
}
