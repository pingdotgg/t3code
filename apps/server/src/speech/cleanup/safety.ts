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

/** Multiword terms protect each word. Single letters are explicit, case-sensitive labels. */
export class ProtectedTerms {
  private readonly words: ReadonlySet<string>;
  private readonly labels = new Set<string>();
  constructor(terms: Iterable<string> = []) {
    const words = new Set<string>();
    for (const term of terms)
      for (const word of term.split(/\p{White_Space}+/u)) {
        const value = bare(word);
        if (chars(value).length >= 2) words.add(value);
        else if (value && word === term) this.labels.add(bareCase(word));
      }
    this.words = words;
  }
  contains(word: string): boolean {
    return this.words.size > 0 && this.words.has(bare(word));
  }
  isLabel(word: string): boolean {
    return this.labels.size > 0 && this.labels.has(bareCase(word));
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
    terms.isLabel(word) ||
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
  if (terms.isLabel(word)) return false;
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
const sameWord = (a: string, b: string, terms: ProtectedTerms) =>
  norm(a) !== "" &&
  (caseLocked(a) || caseLocked(b) || terms.isLabel(a) || terms.isLabel(b)
    ? bareCase(a) === bareCase(b)
    : norm(a) === norm(b));

const sameWords = (
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
  terms: ProtectedTerms,
) => left.every((a, k) => sameWord(a, right[k]!, terms));

const CORRECTION_START = 11;
const CORRECTION_CONTINUE = 12;
const CUE_START = 13;
const CUE_CONTINUE = 14;

const WEEKDAY = /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i;
const NUMERAL = /^\d+(?:\.\d+)*$/;
const CLOCK = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;
const PREPOSITION = /^(?:at|on|to|from|by|for|in)$/i;

function sameValueKind(left: string, right: string) {
  return (
    (NUMERAL.test(left) && NUMERAL.test(right)) ||
    (CLOCK.test(left) && CLOCK.test(right)) ||
    (number([left]) !== undefined && number([right]) !== undefined) ||
    (left === "true" && right === "false") ||
    (left === "false" && right === "true")
  );
}

// Find a repeated phrase with one changed value, e.g. "on the staging server,
// sorry, on the main server". Keep the common prefix on the left so safety
// compares the values (3.10 with 3.11, not 3.10 with Python).
function substitution(words: ReadonlyArray<string>, cue: number, terms: ProtectedTerms) {
  const width = Math.min(4, cue, words.length - cue - 1);
  for (let n = width; n >= 2; n--) {
    const left = cue - n;
    const right = cue + 1;
    let offset = 0;
    while (offset < n && sameWord(words[left + offset]!, words[right + offset]!, terms)) offset++;
    if (offset === n) continue;
    // A unit can repeat after the number. If the number itself repeats,
    // keep the existing model edit so its two numbers are checked together.
    if (offset === 0) {
      if (
        n === 2 &&
        NUMERAL.test(words[left]!) &&
        NUMERAL.test(words[right]!) &&
        sameWord(words[cue - 1]!, words[cue + 2]!, terms)
      )
        return { from: left, to: right };
      continue;
    }
    if (NUMERAL.test(words[left + offset - 1]!)) continue;
    if (n - offset === 1 || (n - offset === 2 && sameWord(words[cue - 1]!, words[cue + n]!, terms)))
      return { from: left + offset, to: right + offset };
  }
  return { from: cue - 1, to: cue + 1 };
}

function isLabelEdit(words: ReadonlyArray<string>, from: number, to: number) {
  return (
    /^[A-Z],?$/.test(words[from]!) &&
    /^[A-Z][.!?]?$/.test(words[to]!) &&
    (to === words.length - 1 || endsTerminal(words[to]!)) &&
    /^(?:do|use|choose|select|pick|run|try|option|plan|tab|version|branch|file|case|step)$/i.test(
      words[from - 1] ?? "",
    )
  );
}

// "No" outside a correction is protected negation. Without a matching label
// require both a model-predicted cue and two values of the same kind.
function correctionNo(
  words: ReadonlyArray<string>,
  cue: number,
  from: number,
  to: number,
  predicted: boolean,
) {
  // Both "yes for Monday, no for Tuesday" and "for A, no, for B, yes"
  // contain answers, even when the tagger predicts a correction.
  const left = from - (to - cue - 1);
  if (["yes", "no"].includes(norm(words[left - 1] ?? ""))) return false;
  const end = to + (cue - 1 - from);
  const last = words[end]!;
  if (!words[cue - 1]!.endsWith(",") || last.endsWith(",")) return false;
  // A new clause ("Alice, no, Bob was invited") is not a replacement.
  const next = words[end + 1];
  if (next && /^(?:yes|no)$/.test(norm(next))) return false;
  const continues =
    !next ||
    endsTerminal(last) ||
    /^(?:at|for|in|on|to|with|by|before|after|then|and|morning|afternoon|evening|instead)$/.test(
      norm(next),
    );
  const old = bareCase(words[from]!);
  const replacement = bareCase(words[to]!);
  const day = WEEKDAY.test(old) && WEEKDAY.test(replacement);
  if (day && !continues) return false;
  const paired = day || sameValueKind(old.toLowerCase(), replacement.toLowerCase());
  const repeated = to > cue + 1;
  const prep = PREPOSITION.test(words[from - 1] ?? "");
  if (prep && from === 1) return false;
  if (predicted && words[cue]!.endsWith(",")) {
    const name = /^[A-Z][a-zA-Z]+$/;
    return (
      repeated ||
      paired ||
      (continues &&
        name.test(old) &&
        name.test(replacement) &&
        !/^(?:Yes|No|Maybe|Please|Sorry)$/i.test(old))
    );
  }
  return repeated && prep && paired;
}

// A leading apostrophe can be an elision ("'Cause we um need it"). Only
// treat it as a quote if it closes before another opening single quote.
function opensSingleQuote(words: ReadonlyArray<string>, start: number, close: string) {
  for (let i = start; i < words.length; i++) {
    const word = words[i]!;
    if (i > start && word !== close && /^['‘]/.test(word)) return false;
    if ((i > start || word.length > 1) && trimEndChars(word, ",.!?;:").endsWith(close)) return true;
  }
  return false;
}

// The model can include the verb in a correction or leave a duplicated label.
// Adjust the proposed deletion before applying the same vetoes as other edits.
function alignCorrections(words: ReadonlyArray<string>, states: number[], terms: ProtectedTerms) {
  const confirmedNo = new Set<number>();
  let restored = 0;
  let quote: string | undefined;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const inside = quote !== undefined;
    if (!inside) {
      const open = word[0];
      if (open === '"' || open === "`") quote = open;
      else if (open === "“") quote = "”";
      else if (open === "'" || open === "‘") {
        const close = open === "‘" ? "’" : "'";
        if (opensSingleQuote(words, i, close)) quote = close;
      }
    }
    if (quote) {
      const closes = (inside || word.length > 1) && trimEndChars(word, ",.!?;:").endsWith(quote);
      // In “Pending”, sorry, “Queued” the cue is outside both literals.
      const quotedPair =
        !inside &&
        closes &&
        states[i] === CORRECTION_START &&
        states[i + 1] === CUE_START &&
        words[i + 2]?.startsWith(word[0]!) &&
        trimEndChars(words[i + 2]!, ",.!?;:").endsWith(quote);
      if (!quotedPair && states[i] !== 0) {
        let start = i;
        while (start > 0 && states[start - 1] !== 0) start--;
        let end = i + 1;
        while (end < words.length && states[end] !== 0) end++;
        restored += end - start;
        states.fill(0, start, end);
      }
      if (closes) quote = undefined;
      continue;
    }
    if (i < 2 || i + 1 >= words.length || !/^(?:sorry|no),?$/i.test(word)) continue;
    const predicted = states[i] === CUE_START;
    if (!predicted && states[i] !== 0) continue;
    const { from, to } = substitution(words, i, terms);
    const old = words[from]!;
    const replacement = words[to]!;
    if (
      states[to] !== 0 ||
      !/^[a-z0-9]+(?:[.:][0-9]+)*,?$/i.test(old) ||
      !/^[a-z0-9]+(?:[.:][0-9]+)*[.!?,]?$/i.test(replacement) ||
      isNegation(norm(replacement))
    )
      continue;
    const no = norm(word) === "no";
    if (no) {
      if (!correctionNo(words, i, from, to, predicted)) continue;
    } else if (!(predicted && to > i + 1) && !isLabelEdit(words, from, to)) continue;
    let begin = from;
    if (predicted) {
      begin = i - 1;
      while (begin > 0 && states[begin] === CORRECTION_CONTINUE) begin--;
      if (
        states[begin] !== CORRECTION_START ||
        begin > from ||
        words.slice(begin, i).some(endsTerminal)
      )
        continue;
    }
    if (
      words
        .slice(from, to)
        .some(
          (w, k) =>
            terms.contains(w) ||
            terms.isLabel(w) ||
            endsTerminal(w) ||
            (from + k !== i && isNegation(norm(w))),
        )
    )
      continue;
    if (states.slice(i + 1, to).some((s) => s !== 0)) continue;
    if (!predicted && states.slice(from, i).some((s) => s !== 0)) continue;
    restored += from - begin;
    states.fill(0, begin, from);
    states[from] = CORRECTION_START;
    states.fill(CORRECTION_CONTINUE, from + 1, i);
    states[i] = CUE_START;
    states.fill(CUE_CONTINUE, i + 1, to);
    if (no) confirmedNo.add(i);
  }
  return { confirmedNo, restored };
}

/** Positions in `start..end` covered by a stacked or suffix exact repeat of `words[end..]`. */
function repeatedMask(
  words: ReadonlyArray<string>,
  actions: ReadonlyArray<Action>,
  start: number,
  end: number,
  terms: ProtectedTerms,
): boolean[] {
  const len = end - start;
  const mask = Array.from({ length: len }, () => false);
  let kept = 0;
  while (kept < len && actions[end + kept] === "keep") kept++;
  if (kept === 0) return mask;

  if (
    len > 1 &&
    kept === len &&
    actions[start] !== "filler" &&
    sameWords(words.slice(start, end), words.slice(end, end + len), terms)
  )
    return mask.fill(true);

  // A mismatch rules out every longer prefix. Compare each prefix once per
  // offset and remember the longest one that leaves a valid suffix.
  const tokens = words.slice(start, end + kept).map((word) => {
    const raw = bareCase(word);
    return { raw, lower: raw.toLowerCase(), locked: caseLocked(word) || terms.isLabel(word) };
  });
  // Zero is unreachable, -1 skips a filler, a positive step marks a repeat.
  const step = new Int32Array(len + 1);
  step[len] = 1;
  for (let off = len - 1; off >= 0; off--) {
    if (actions[start + off] === "filler" && step[off + 1]) {
      step[off] = -1;
      continue;
    }
    const limit = Math.min(kept, len - off);
    for (let k = 0; k < limit; k++) {
      const a = tokens[off + k]!;
      const b = tokens[len + k]!;
      if (!a.raw || (a.locked || b.locked ? a.raw !== b.raw : a.lower !== b.lower)) break;
      if (k === 0 && ["no", "not", "never"].includes(a.lower)) continue;
      if (step[off + k + 1]) step[off] = k + 1;
    }
  }
  let cur = step.findIndex((n) => n !== 0);
  while (cur >= 0 && cur < len) {
    const n = step[cur]!;
    if (n > 0) mask.fill(true, cur, cur + n);
    cur += Math.abs(n);
  }
  return mask;
}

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

/**
 * Permanent vetoes. A proposed deletion run comes back whole when it would lose a protected
 * word without a matching replacement, cross a sentence end without an exact repeat, or is
 * grammatical context. An all-delete line is restored.
 */
export function enforce(words: ReadonlyArray<string>, states: number[], terms: ProtectedTerms) {
  const { confirmedNo, restored: aligned } = alignCorrections(words, states, terms);
  const actions = states.map(actionOf);
  if (states.every((state) => state === 0)) return { actions, restored: aligned };
  let restored = aligned;
  let start = 0;
  let prevKept = -1;
  while (start < actions.length) {
    if (actions[start] === "keep") {
      prevKept = start;
      start += 1;
      continue;
    }
    let end = start;
    const kind = actions[start]!;
    if (kind === "filler" || kind === "opener")
      while (end < actions.length && actions[end] === kind) end += 1;
    else while (end < actions.length && actions[end] !== "keep") end += 1;
    if (prevKept >= 0 && !endsTerminal(words[prevKept]!)) {
      let termIdx = start;
      while (termIdx < end && !endsTerminal(words[termIdx]!)) termIdx += 1;
      if (termIdx < end && !actions.slice(start, termIdx + 1).every((a) => a === "filler")) {
        const n = termIdx + 1 - start;
        const exactRepeat =
          end + n <= words.length &&
          actions.slice(end, end + n).every((a) => a === "keep") &&
          sameWords(words.slice(start, termIdx + 1), words.slice(end, end + n), terms) &&
          endsTerminal(words[end + n - 1]!) &&
          !(n === 1 && ["no", "not", "never"].includes(norm(words[start]!)));
        if (!exactRepeat) {
          actions.fill("keep", start, termIdx + 1);
          restored += n;
          prevKept = termIdx;
          start = termIdx + 1;
          continue;
        }
      }
    }
    const spanPaired =
      start === 0 || states[start - 1]! < CORRECTION_START || actions[start - 1] !== "keep";
    let repeated: boolean[] | undefined;
    let veto =
      clauseFinalActually(words, actions, start, end) || clauseBoundaryRepeat(words, start, end);
    for (let i = start; i < end && !veto; i += 1) {
      veto =
        ((quotative(words, i) || grammaticalVerbLike(words, i)) && actions[i] !== "keep") ||
        idiomaticLaLa(words, i);
      if (veto || !isProtected(words[i]!, terms)) continue;
      if (
        spanPaired &&
        states[i]! >= CORRECTION_START &&
        (confirmedNo.has(i) || pairedReplacementAllows(words, start, end, i, terms))
      )
        continue;
      // Only a protected deletion without a replacement needs a repeat proof.
      repeated ??= repeatedMask(words, actions, start, end, terms);
      veto = !repeated[i - start];
    }
    if (veto) {
      actions.fill("keep", start, end);
      restored += end - start;
      prevKept = end - 1;
    } else {
      for (let i = start; i < end; i += 1) {
        if (subordinateIMean(words, actions, i)) {
          actions.fill("keep", i, i + 2);
          restored += 2;
          prevKept = i + 1;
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
