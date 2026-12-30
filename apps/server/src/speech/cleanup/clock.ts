import { endsSentence, isAmountWord, isClockZone, MERIDIEMS, norm, TIME_LEADS } from "./itn.ts";
import type { ProtectedTerms } from "./safety.ts";
import { trimEndChars, whitespaceWords } from "./text.ts";

// Clock times in the rendered line: "meet at 2.30" is "meet at 2:30", "1830 UTC" is "18:30 UTC",
// and "from 18 to 20, 30" is "from 18:00 to 20:30". Versions, prices, years and ports keep theirs.

const CLOCK_DOT = /^([("'[]*)(\p{Nd}{1,2})\.([0-5]\p{Nd})(am|pm)?([,.?!;:)"'\]]*)$/iu;

/** Words before "at" that make it a price or metric: "trading at 2.30". */
const AMOUNT_LEADS = [
  "priced",
  "trading",
  "trades",
  "traded",
  "valued",
  "sold",
  "selling",
  "costs",
  "cost",
  "rated",
  "capped",
  "pegged",
  "peaked",
  "pinned",
  "locked",
  "measured",
  "clocked",
  "benchmarked",
  "stayed",
];
/** Words after a number that make it an amount: "2.30 a share", "2.30 GB". */
const AMOUNT_FOLLOWERS = [
  "percent",
  "percentage",
  "per",
  "times",
  "x",
  "a",
  "an",
  "each",
  "apiece",
  "points",
  "point",
  "gb",
  "mb",
  "kb",
  "tb",
  "ms",
  "ns",
  "us",
  "ghz",
  "mhz",
  "khz",
  "hz",
  "fps",
  "db",
  "px",
  "rem",
  "em",
  "people",
  "words",
  "lines",
  "items",
  "requests",
  "records",
  "users",
  "files",
  "rows",
  "columns",
  "ports",
  "years",
  "dollars",
];
const NON_TIME_LEADS = ["in", "since", "year", "port", "rfc", "iso", "over", "under"];
/** Words before "at" that make it a version: "pin the package at 2.30". */
const VERSION_LEADS = ["version", "versions", "package", "packages", "release", "pin", "bump"];
const RANGE_WORDS = ["to", "until", "through", "and", "or"];
const DOTTED = /^\p{Nd}+\.\p{Nd}/u;

/** "3.10 to 3.11" and "2.30 to 3 GB" are version and amount ranges, never clock times. */
const versionOrAmountRange = (ahead: ReadonlyArray<string>) =>
  RANGE_WORDS.includes(norm(ahead[0] ?? "")) &&
  (DOTTED.test(norm(ahead[1] ?? "")) || amount(ahead[2] ?? ""));

const twelveHour = (word: string) => MERIDIEMS.includes(word) || word === "o'clock";

function clockTime(beforeLead: string, lead: string, word: string, ahead: ReadonlyArray<string>) {
  const next = ahead[0] ?? "";
  const found = CLOCK_DOT.exec(word);
  if (!found) return undefined;
  if (!/^[0-9]+$/.test(found[2]!)) return undefined;
  const hour = Number(found[2]);
  if (hour > 23) return undefined;
  const minute = found[3]!;
  const meridiem = found[4] ?? "";
  const trail = found[5]!;
  const follows = trail === "" ? norm(next) : "";
  if (isAmountWord(follows) || AMOUNT_FOLLOWERS.includes(follows)) return undefined;
  const timed = meridiem !== "" || twelveHour(follows);
  // A closing bracket or quote does not separate the hour from its meridiem: "(00.30) pm".
  const closed = /^[)"'\]]+$/.test(trail);
  if (hour === 0 && (found[2] !== "00" || timed || (closed && twelveHour(norm(next)))))
    return undefined;
  const bareLead = norm(lead);
  const anchored =
    trail === "" &&
    timeAnchor(next, ahead[1] ?? "") &&
    !NON_TIME_LEADS.includes(bareLead) &&
    !VERSION_LEADS.includes(bareLead) &&
    !AMOUNT_LEADS.includes(bareLead);
  if (
    !timed &&
    (!(TIME_LEADS.includes(bareLead) || anchored) ||
      AMOUNT_LEADS.includes(norm(beforeLead)) ||
      VERSION_LEADS.includes(norm(beforeLead)) ||
      (!anchored && RANGE_WORDS.includes(bareLead) && DOTTED.test(norm(beforeLead))) ||
      (trail === "" && versionOrAmountRange(ahead)))
  )
    return undefined;
  return `${found[1]}${found[2]}:${minute}${meridiem}${trail}`;
}

const amount = (word: string) => {
  const bare = norm(word);
  return isAmountWord(bare) || AMOUNT_FOLLOWERS.includes(bare);
};

const timeAnchor = (next: string, following: string) => {
  const bare = norm(next);
  return (
    isClockZone(bare, following) ||
    (["your", "my", "our"].includes(bare) && norm(following) === "time")
  );
};

function timeContext(
  before: string,
  lead: string,
  [next = "", following = ""]: ReadonlyArray<string>,
  rangeStart = false,
) {
  const bareLead = norm(lead);
  return (
    !NON_TIME_LEADS.includes(bareLead) &&
    !NON_TIME_LEADS.includes(norm(before)) &&
    !AMOUNT_LEADS.includes(norm(before)) &&
    !VERSION_LEADS.includes(norm(before)) &&
    !amount(next) &&
    (TIME_LEADS.includes(bareLead) || rangeStart || timeAnchor(next, following))
  );
}

/** A word that ends the previous sentence gives no context to the next one. */
const sentenceWord = (word: string | undefined) =>
  word === undefined || endsSentence(word) ? "" : word;

/** Verbs that can take the number before them as their subject: "15 is too many", "15 won't fit". */
const CLAUSE_VERB =
  /^(?:(?:is|was|are|were|would|should|could|does|did|has|had)(?:n['’]t)?|will|won['’]t|can|cannot|can['’]t|might|must|seem(?:s|ed)?|feels?|felt|look(?:s|ed)?|sound(?:s|ed)?|work(?:s|ed)?|fail(?:s|ed)?|breaks?|broke|makes?|made|causes?|caused|gets?|got|takes?|took|needs?|needed)$/;

/** Verbs that change their object from one value to another: "bump the retries from 5 to 10". */
const CHANGE_VERB =
  /^(?:(?:bump|raise?|increase?|decrease?|lower|reduce?|change?|dropp?|cutt?|scale?|update?|adjust|tweak|crank)(?:s|d|ed|ing)?|sets?|setting)$/;
/** Verbs whose subject moves between two values: "the limit went from 10 to 20". */
const MOVE_VERB =
  /^(?:went|goes|grew|rose|fell|jumped|climbed|dropped|increased|decreased|shrank)$/;
/** Words that put the word after them in a verb position: "we raised", "to bump", "please set". */
const VERB_LEAD =
  /^(?:(?:i|we|you|they|he|she|it)(?:['’](?:ll|d|ve))?|to|please|let['’]?s|and|then|just|should|could|would|can|will|must|might|don['’]t|didn['’]t)$/;
const OBJECT_STARTS = [
  "the",
  "this",
  "that",
  "these",
  "those",
  "my",
  "your",
  "our",
  "its",
  "their",
];
/** A preposition after the verb takes the range away from it: "set for Friday from". */
const DETOURS = ["for", "on", "at", "in", "with", "by", "after", "before", "during"];

/**
 * Whether the range opened at `lead` is what a verb in its clause changes. Many change verbs are
 * nouns too ("the update call", "the DJ set"), so one counts only in a verb position and with an
 * object of its own.
 */
function changesQuantity(words: ReadonlyArray<string>, lead: number) {
  const startsClause = (at: number) => at < 0 || /[,;:.?!]$/.test(words[at]!);
  for (let at = lead - 1; !startsClause(at); at -= 1) {
    const word = norm(words[at]!);
    if (at === lead - 1 && MOVE_VERB.test(word)) return true;
    if (DETOURS.includes(word)) return false;
    if (CHANGE_VERB.test(word))
      return (
        OBJECT_STARTS.includes(norm(words[at + 1]!)) &&
        (startsClause(at - 1) || VERB_LEAD.test(norm(words[at - 1]!)))
      );
  }
  return false;
}

/**
 * In "10 to 20, 30 to 40", 30 starts another range. In "bump the retries from 5 to 10, 15 is too
 * many" it starts another clause; without the change verb the verb after the range belongs to
 * what the range times: "the meeting from 18 to 20, 30 is cancelled".
 */
function splitTimeContext(words: ReadonlyArray<string>, at: number) {
  const lead = sentenceWord(words[at - 1]);
  const before = lead === "" ? "" : sentenceWord(words[at - 2]);
  const ahead = clockLookahead(words, at + 3);
  const next = norm(ahead[0] ?? "");
  if (RANGE_WORDS.includes(next) && /^\d/.test(norm(ahead[1] ?? ""))) return false;
  if (/\d$/.test(words[at + 3]!) && CLAUSE_VERB.test(next) && changesQuantity(words, at - 1))
    return false;
  return timeContext(before, lead, ahead);
}

function militaryTime(word: string, anchored: boolean) {
  const core = trimEndChars(word, ",.?!;:");
  if (!/^[0-9]{4}$/.test(core)) return undefined;
  const hour = Number(core.slice(0, 2));
  const minute = Number(core.slice(2));
  return hour <= 23 && minute <= 59 && (anchored || (hour !== 19 && hour !== 20))
    ? `${core.slice(0, 2)}:${core.slice(2)}${word.slice(core.length)}`
    : undefined;
}

function clockLookahead(words: ReadonlyArray<string>, at: number) {
  let end = at;
  while (end < at + 4 && end + 1 < words.length && !endsSentence(words[end]!)) end += 1;
  return words.slice(at + 1, end + 1);
}

/** The joiners each range opener allows; "" is a range that opens its sentence. */
const RANGE_JOINERS = new Map([
  ["", ["to", "-"]],
  ["from", ["to", "until", "through", "-"]],
  ["between", ["and"]],
]);

function opensRange(lead: string, next: string) {
  const joiner = next === "-" || next === "–" ? "-" : norm(next);
  // A lead of punctuation alone normalizes to "" but does not open the sentence.
  const opener = lead === "" ? "" : norm(lead) || undefined;
  return opener !== undefined && RANGE_JOINERS.get(opener)?.includes(joiner) === true;
}

/**
 * The start of "from 2.30 to 3.45 pm" is timed by the meridiem of its end. Without an opener the
 * meridiem may belong to a deadline instead: "keep the price at 2.30 through 5.15 pm".
 */
function dottedRangeStart(
  beforeLead: string,
  lead: string,
  word: string,
  [next = "", end = "", ...afterEnd]: ReadonlyArray<string>,
  terms: ProtectedTerms,
) {
  return opensRange(lead, next) &&
    CLOCK_DOT.exec(word)?.[5] === "" &&
    !terms.contains(end) &&
    clockTime("", "", end, afterEnd) !== undefined
    ? clockTime(beforeLead, "from", word, [])
    : undefined;
}

/**
 * The start of "1830 to 1930 UTC" is timed by the zone of its end, when that end is a time too.
 * Without an opener or a time lead the zone may time a deadline instead: "limit it to 1500 until
 * 1930 UTC".
 */
function militaryRangeStart(
  lead: string,
  word: string,
  [next = "", end = "", zone = "", afterZone = ""]: ReadonlyArray<string>,
  terms: ProtectedTerms,
) {
  return (
    (opensRange(lead, next) ||
      (TIME_LEADS.includes(norm(lead)) && RANGE_WORDS.includes(norm(next)))) &&
    militaryTime(word, true) !== undefined &&
    militaryTime(norm(end), true) !== undefined &&
    !terms.contains(end) &&
    !amount(zone) &&
    timeAnchor(zone, afterZone)
  );
}

function clockTimes(words: string[], terms: ProtectedTerms) {
  const read = [...words];
  read.forEach((word, at) => {
    if (!/\d/.test(word) || terms.contains(word)) return;
    const lead = sentenceWord(read[at - 1]);
    const beforeLead = lead === "" ? "" : sentenceWord(read[at - 2]);
    const ahead = clockLookahead(read, at);
    const [next = "", following = ""] = ahead;
    // A preposition alone also introduces addresses, years, multipliers and versions.
    const anchored = timeAnchor(next, following);
    const beforeZonedNumber =
      RANGE_WORDS.includes(norm(next)) &&
      /^[0-9]{4}$/.test(norm(following)) &&
      timeAnchor(ahead[2] ?? "", ahead[3] ?? "");
    const militaryStart = militaryRangeStart(lead, word, ahead, terms);
    const meeting =
      norm(beforeLead) === "meet" && norm(lead) === "at" && (next === "" || CLOCK_DOT.test(word));
    const rangeStart = dottedRangeStart(beforeLead, lead, word, ahead, terms);
    if (
      !anchored &&
      !beforeZonedNumber &&
      !militaryStart &&
      !meeting &&
      rangeStart === undefined &&
      !twelveHour(norm(next)) &&
      !/\d(?:am|pm)\b/i.test(word)
    )
      return;
    // "from 1830 to 2960 UTC": a zone after an end that is no time says nothing about the start.
    const military =
      (militaryStart || !beforeZonedNumber) && timeContext(beforeLead, lead, ahead, militaryStart)
        ? militaryTime(word, anchored || militaryStart)
        : undefined;
    const written = military ?? rangeStart ?? clockTime(beforeLead, lead, word, ahead);
    if (written !== undefined) words[at] = written;
  });
}

// Rust's `u8` parse: optional plus sign, any leading zeros.
const smallInt = (text: string) =>
  /^\+?[0-9]+$/.test(text) && Number(text) <= 255 ? Number(text) : undefined;

/** Formats clock times while preserving every untouched byte of whitespace. */
export function formatClockText(text: string, terms: ProtectedTerms): string {
  const raw = whitespaceWords(text);
  const rawWords = raw.map(({ word }) => word);
  const words = [...rawWords];
  clockTimes(words, terms);
  for (let i = 0; i + 3 < rawWords.length;) {
    const first = rawWords[i]!;
    const h1 = smallInt(first);
    const second = rawWords[i + 2]!;
    const h2 = /^[0-9]{1,2},$/.test(second) ? smallInt(second.slice(0, -1)) : undefined;
    const minute = trimEndChars(rawWords[i + 3]!, ",.?!;:");
    const mm = smallInt(minute);
    if (
      ["to", "until", "through"].includes(rawWords[i + 1]!) &&
      /^[0-9]{1,2}$/.test(first) &&
      h1 !== undefined &&
      h1 <= 23 &&
      h2 !== undefined &&
      h2 <= 23 &&
      /^[0-9]{2}$/.test(minute) &&
      mm !== undefined &&
      mm <= 55 &&
      mm % 5 === 0 &&
      !rawWords.slice(i, i + 4).some((word) => terms.contains(word)) &&
      splitTimeContext(rawWords, i)
    ) {
      words[i] = `${first}:00`;
      words[i + 2] = `${second.slice(0, -1)}:${minute}${rawWords[i + 3]!.slice(minute.length)}`;
      words[i + 3] = "";
      i += 4;
      continue;
    }
    i += 1;
  }
  let out = "";
  let end = 0;
  raw.forEach(({ word, start }, i) => {
    if (words[i] !== "") out += text.slice(end, start) + words[i];
    end = start + word.length;
  });
  return out + text.slice(end);
}
