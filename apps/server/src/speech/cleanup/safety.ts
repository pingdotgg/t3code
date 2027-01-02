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

/** Another "yes" or negation in the sentence: "yes for Monday, no, for Tuesday". */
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

/**
 * The tagger can delete the instruction with the corrected value, or leave a repeated label.
 * For a correction it marked in `start..end`, the words to delete instead: `from..to`.
 */
function correctedValue(
  words: ReadonlyArray<string>,
  states: ReadonlyArray<number>,
  start: number,
  end: number,
) {
  const cue = end - 1;
  if (
    cue < 2 ||
    end >= words.length ||
    states[start] !== CORRECTION_START ||
    states[cue] !== CUE_START ||
    !/^(?:sorry|no),?$/i.test(words[cue]!) ||
    states.slice(start + 1, cue).some((state) => state !== CORRECTION_CONTINUE) ||
    words.slice(start, cue).some(endsTerminal)
  )
    return undefined;
  const { from, to, matched } = substitution(words, cue);
  if (
    from < start ||
    states.slice(end, to + 1).some((state) => state !== 0) ||
    !/^[a-z0-9]+(?:[.:][0-9]+)*,?$/i.test(words[from]!) ||
    !/^[a-z0-9]+(?:[.:][0-9]+)*[.!?,]?$/i.test(words[to]!)
  )
    return undefined;
  const last = to + (cue - 1 - from);
  const next = words[last + 1];
  const finishes = next === undefined || endsTerminal(words[last]!);
  // A new clause replaces the whole instruction: "Use the old one, sorry, the new one is better".
  // A preposition can still lead to one, so an instruction comes back only at a sentence end.
  const restoresInstruction = from - start > to - end;
  if (
    !finishes &&
    (restoresInstruction ||
      !(
        words[last]!.endsWith(",") ||
        /^(?:at|for|in|on|to|with|by|before|after|then|and|morning|afternoon|evening|instead)$/.test(
          norm(next),
        )
      ))
  )
    return undefined;
  const isNo = norm(words[cue]!) === "no";
  if (!isNo) return matched ? { from, to, isNo } : undefined;
  // In doubt "no" is a negation, and dropping it inverts the text.
  const old = bareCase(words[from]!);
  const replacement = bareCase(words[to]!);
  const replaces =
    words[cue]!.endsWith(",") &&
    words[cue - 1]!.endsWith(",") &&
    !words[last]!.endsWith(",") &&
    !(from === 1 && PREPOSITION.test(words[0]!)) &&
    (to > end || sameValueKind(old, replacement) || (NAME.test(old) && NAME.test(replacement))) &&
    !hasOtherAnswer(words, cue);
  return replaces ? { from, to, isNo } : undefined;
}

/** For each word, whether a negation comes before it in its sentence. */
function negatedWords(words: ReadonlyArray<string>): boolean[] {
  let negated = false;
  return words.map((word) => {
    const before = negated;
    negated = !endsTerminal(word) && (negated || isNegation(apostrophe(word)));
    return before;
  });
}

const opensOrHoldsQuote = (word: string) => containsAny(word, '"“”`') || startsWithAny(word, "'‘");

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

/** What an object opens with: "restart it", "open the file" */
const OBJECT = /^(?:an?|her|him|his|it|its|me|my|our|the|their|them|these|those|us|you|your)$/;
/** Verbs people dictate to an agent. An unknown word is taken for a corrected value. */
const VERB =
  /^(?:add|ask|build|call|change|check|close|commit|create|delete|deploy|drop|edit|fix|give|install|keep|leave|make|merge|message|move|open|push|put|read|rebase|remove|rename|restart|revert|run|send|set|show|skip|start|stop|tell|test|update|use|write)$/;
const FUNCTION_WORD =
  /^(?:about|after|an?|and|any|as|at|before|by|every|for|from|he|her|his|i|in|into|it|its|my|of|on|onto|or|our|she|some|that|the|their|these|they|this|those|to|until|we|with|you|your)$/;
const ADVERB = /^(?:also|even|ever|just|maybe|only|please|then|.+[^p]ly)$/;
/** What can stand between a "don't" and its verb: nothing, "want to", "think we should" */
const LEADS_TO_VERB =
  /^(?:(?:(?:able|afford|allowed|can|could|go(?:ing|t)|ha(?:d|s|ve)|he|i|intend(?:ed)?|it|like|meant?|need(?:ed|s)?|plan(?:ned|ning|s)?|ready|reason|she|should|supposed|sure|they|think|to|try(?:ing)?|want(?:ed|s)?|we|would|you) )*(?:can|could|gonna|should|to|wanna|would) )?$/;
/** What can also stand before a value: "going to Paris", "let new users" */
const MAY_LEAD_TO_VALUE = /^(?:(?:.* )?going to|let (?:(?:my|our|the|your) )?\S+) $/;

/** What a "don't" is followed by when its instruction still lacks a word: "want to", "let Sam" */
const UNFINISHED =
  /^(?:let (?:(?:my|our|the|your) )?\S+|(?:.* )?(?:an?|and|at|can|could|for|from|gonna|he|i|into|my|of|or|our|she|should|the|their|they|think|to|wanna|want|we|with|would|your))?$/;

/** "Do not" and "let's not" need a verb. "Not Monday" and "it's not staging" deny a value. */
const AUXILIARY =
  /^(?:better|can|could|did|do|does|let's|may|might|must|shall|should|to|will|would|.+'(?:d|ll))$/;
const NOT_BE = /^(?:ai|are|is|was|were)n't$/;
const PERSON_IS = /^(?:i'm|(?:he|she)'s|(?:they|we|you)'re)$/;

/** Whether the next verb would inherit a "don't": "don't use Redis, sorry, use Postgres". */
function carriesNegation(
  words: ReadonlyArray<string>,
  actions: ReadonlyArray<Action>,
  repeated: ReadonlyArray<boolean>,
  start: number,
  end: number,
): boolean {
  const isNot = (word: string) => isNegation(word) && word !== "without";
  // The bound keeps a long line without punctuation linear.
  const from = Math.max(0, start - 24);
  if (!words.slice(from, start).some((word) => isNot(apostrophe(word)))) return false;
  // "Just text him" has its verb after the adverb. The bound is for a run of them.
  const skip = (first: number) => {
    const last = Math.min(words.length, first + 8);
    let i = first;
    while (i < last && (actions[i] === "filler" || ADVERB.test(apostrophe(words[i]!)))) i += 1;
    return i;
  };
  const at = (i: number) => apostrophe(words[i] ?? "");
  // "Don't stop, uh, open the log" starts a new instruction, "don't let Sam, uh, open it" does not.
  const startsInstruction = (first: number) => {
    let i = first;
    while (i < start && actions[i] !== "keep") i += 1;
    i = skip(i);
    return (
      /^[a-z'’]+$/.test(words[i] ?? "") &&
      !FUNCTION_WORD.test(at(i)) &&
      !UNFINISHED.test(clause.slice(clause.findLastIndex(isNot) + 1).join(" "))
    );
  };
  const clause: string[] = [];
  for (let i = from; i < start; i += 1) {
    if (actions[i] !== "keep") continue;
    const word = apostrophe(words[i]!);
    if (!ADVERB.test(word)) clause.push(word);
    // The comma in "Don't, um, call Sam" belongs to the "um". In "No, um, call Sam" it ends an answer.
    const pauses =
      words[i]!.endsWith(",") &&
      word !== "no" &&
      i + 1 < start &&
      actions[i + 1] !== "keep" &&
      !startsInstruction(i + 1);
    if (endsTerminal(words[i]!) || (endsWithAny(words[i]!, ",;:") && !pauses)) clause.length = 0;
  }
  const not = clause.findLastIndex(isNot);
  if (not < 0) return false;
  const to = skip(end);
  const [first, next] = [at(start), at(to)];
  // "She's not in Berlin, sorry, in Paris"
  if (FUNCTION_WORD.test(first) && FUNCTION_WORD.test(next)) return false;
  // The tagger can take the "to" along: "don't want [to push to main, sorry,] push to develop".
  const lead = [...clause.slice(not + 1), first === "to" ? "to " : ""].join(" ");
  const old = first === "to" ? start + 1 : start;
  const takesObject = (i: number) =>
    /^[a-z'’]+$/.test(words[i] ?? "") && OBJECT.test(at(skip(i + 1)));
  const swapsVerbs = VERB.test(at(old)) || VERB.test(next) || takesObject(old) || takesObject(to);
  const [negation, before] = [clause[not]!, clause[not - 1] ?? ""];
  // "We're not merging it, sorry, closing it", unlike "it's not staging, sorry, production"
  const swapsGerunds =
    first.endsWith("ing") &&
    next.endsWith("ing") &&
    (takesObject(start) || takesObject(to) || PERSON_IS.test(before));
  const governsVerb =
    lead !== "" ||
    swapsGerunds ||
    (negation === "not" && AUXILIARY.test(before)) ||
    (negation === "never" && swapsVerbs) ||
    negation === "cannot" ||
    (negation.endsWith("n't") && !NOT_BE.test(negation));
  const losesVerb =
    governsVerb &&
    // "I can't Monday, sorry, Tuesday" and "I can't today, sorry, tomorrow"
    !startsUppercaseLetter(words[old]!) &&
    !/^(?:now|today|tomorrow|tonight)$/.test(first) &&
    (LEADS_TO_VERB.test(lead) || MAY_LEAD_TO_VALUE.test(lead)) &&
    (swapsVerbs || !MAY_LEAD_TO_VALUE.test(lead));
  // "Don't push it to main, sorry, open a pull request"
  const addsVerb =
    VERB.test(next) && takesObject(to) && actions.slice(start, end).includes("correction");
  const repeatsLead = !FUNCTION_WORD.test(next) && clause.slice(not).includes(next);
  return (
    (losesVerb || addsVerb || repeatsLead) &&
    // "Don't um open", "don't open the, open the file" and "can't ren, rename" lose nothing.
    words.slice(start, end).some((word, k) => {
      const removed = apostrophe(word);
      return actions[start + k] !== "filler" && !repeated[k] && !next.startsWith(removed);
    })
  );
}

/**
 * Permanent vetoes. A proposed deletion run comes back whole when it would lose a protected
 * word without a matching replacement, cross a sentence end without an exact repeat, or is
 * grammatical context. `states` are the tagger's; a correction moved onto its value updates them.
 * An all-delete line is restored. Returns how many words were restored.
 */
export function enforce(
  words: ReadonlyArray<string>,
  actions: Action[],
  states: number[],
  terms: ProtectedTerms,
): number {
  let restored = 0;
  let quoted: boolean | undefined;
  let negated: boolean[] | undefined;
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
    let correctingNo: number | undefined;
    const value = kind === "correction" ? correctedValue(words, states, start, end) : undefined;
    const cueEnd = end;
    // Quoted text can be a literal to keep, so only the tagger edits a line with quotes.
    // "Don't use 3.10, sorry, use 3.11" must not become "Don't use 3.11".
    if (
      value &&
      !(quoted ??= words.some(opensOrHoldsQuote)) &&
      !(negated ??= negatedWords(words))[value.from]
    ) {
      if (value.isNo) correctingNo = end - 1;
      actions.fill("keep", start, value.from);
      states.fill(0, start, value.from);
      actions.fill("correction", end, value.to);
      states.fill(CUE_CONTINUE, end, value.to);
      restored += value.from - start;
      start = value.from;
      end = value.to;
    }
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
    const spanPaired =
      start === 0 || states[start - 1]! < CORRECTION_START || actions[start - 1] !== "keep";
    const repeated = repeatedMask(words, actions, start, end);
    let veto =
      (kind !== "filler" && carriesNegation(words, actions, repeated, start, end)) ||
      clauseFinalActually(words, actions, start, end) ||
      clauseBoundaryRepeat(words, start, end);
    for (let i = start; i < end && !veto; i += 1) {
      veto =
        ((quotative(words, i) || grammaticalVerbLike(words, i)) && actions[i] !== "keep") ||
        idiomaticLaLa(words, i) ||
        (!repeated[i - start] &&
          isProtected(words[i]!, terms) &&
          !(
            spanPaired &&
            states[i]! >= CORRECTION_START &&
            (i === correctingNo ||
              // The label repeated after the cue survives before the value.
              i >= cueEnd ||
              pairedReplacementAllows(words, start, end, i, terms) ||
              (cueEnd < end && pairedReplacementAllows(words, start, cueEnd, i, terms)))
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
  return restored;
}
