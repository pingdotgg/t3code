import { number } from "./itn.ts";
import { ProtectedTerms } from "./safety.ts";

const cue =
  /(?<![^\s,;—–])(wait[ ,]+no|no[ ,]+(?:wait|sorry)|no(?:[ \t,]+no)*|sorry|I mean|actually(?:[ ,]+make (?:it|that))?|make that)\b([ \t,;:—–]+)(?:(?:uh|um)[ \t,]+)?/gi;
const preposition = /^(?:at|on|in|to|from|for|with) /i;
const negation = /\b(?:no|not|never|without|cannot|neither|nor|nothing|none)\b|n['’]t\b/i;
const refusal = /\b(?:say|says|saying|said|vote|voted|voting|answer|answered) no\b/i;
const quoted = /[\x60"“”]|(?:^|\s)['‘].+['’](?=\s|[,.!?]|$)/u;
const weekday =
  /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|tonight|yesterday)$/i;
const month =
  /^(?:january|february|march|april|may|june|july|august|september|october|november|december)$/i;
const color = /^(?:red|green|blue|yellow|black|white|orange|purple|grey|gray|pink|brown)$/i;
const categories = [weekday, month, color];

// A recognition alias needs independent context. "Get commit history" is
// a valid instruction. Only repair the noun phrase in a repository context.
function contextualSpellings(text: string, protectedTerms: ProtectedTerms) {
  if (
    /\b(?:branch|rebase|repository|repo|staged|cherry[ -]pick)\b/i.test(text) &&
    !protectedTerms.contains("get") &&
    !protectedTerms.contains("commit") &&
    !protectedTerms.contains("commits")
  ) {
    text = text.replace(/\b(last|previous|latest|first|initial) get (commits?)\b/gi, "$1 Git $2");
  }
  if (
    /\b(?:build|container|image|CI|upgrade)\b/i.test(text) &&
    !protectedTerms.contains("docker") &&
    !protectedTerms.contains("file")
  ) {
    text = text.replace(
      /\bDocker file\b(?! (?:system|sharing|permissions|format)\b)/gi,
      "Dockerfile",
    );
  }
  return text;
}

const unitSuffix =
  /(?: ?(?:[ap]\.?m\.?|%)| (?:percent|dollars?|milliseconds?|minutes?|seconds?|hours?|days?|weeks?|(?:slots?|workers?|requests?|calls?|queries|events?|messages?|records?|items?|tokens?)(?: (?:a|an|per) (?:second|minute|hour|day))?))$/i;
const maxAmountWords = 16;
const ratePeriod = / (?:per|an?) (?:second|minute|hour|day)$/i;
const money = / dollars?$/i;
const identifier = /\b(?:number|id|ticket|invoice|code|pin) $/i;
const numericPart = (word: string) =>
  /^(?:oh|point|hundred|thousand|million|billion|minus|plus|negative|[$£€]?\d[\d.,:]*)$/i.test(
    word,
  ) ||
  (/^[a-z-]+$/i.test(word) && /^\d+$/.test(number(word.split("-")) ?? ""));

// Only recheck explicitly revised IDs. A streaming decoder can collapse
// adjacent copies of a digit. Never take unrelated text from that second pass.
const digit = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)";
const idRepair = new RegExp(
  String.raw`\b(?:number|id|invoice|ticket|code|pin) ((?:${digit} ){2,15}${digit})[,]? (?:no|sorry|i mean)[,]? ((?:${digit} ){2,15}${digit})\b(?! ${digit}\b)`,
  "i",
);

export function findIdRepair(text: string) {
  if (quoted.test(text) || refusal.test(text)) return;
  const match = idRepair.exec(text);
  if (!match || idRepair.test(text.slice(match.index + match[0].length))) return;
  const after = match[2]!;
  return {
    before: number(match[1]!.split(" ")),
    digits: number(after.split(" "))!,
    words: after,
    end: match.index + match[0].length,
  };
}

export function restoreRepeatedDigit(
  text: string,
  id: NonNullable<ReturnType<typeof findIdRepair>>,
  batch: string,
) {
  const other = findIdRepair(batch);
  if (!other || other.before !== id.before || other.digits.length !== id.digits.length + 1)
    return text;
  for (let i = 1; i < other.digits.length; i++) {
    if (
      other.digits[i] === other.digits[i - 1] &&
      other.digits.slice(0, i) + other.digits.slice(i + 1) === id.digits
    )
      return text.slice(0, id.end - id.words.length) + other.words + text.slice(id.end);
  }
  return text;
}

// Consume the whole number on each side. Accepting a valid suffix of an ID can
// splice old digits into the replacement. Never guess at a partial number.
function amount(text: string, clock = false) {
  const unit = text.match(unitSuffix)?.[0] ?? "";
  const currency = text.match(/^[$£€]/)?.[0] ?? "";
  const value = text.slice(currency.length, text.length - unit.length);
  if (/^\d+(?:[.:,]\d+)*$/.test(value)) return { currency, value, unit };
  if (!/^[a-z]+(?:[ -][a-z]+)*$/i.test(value)) return;
  const words = value.split(/[ -]/);
  if (/^\d+$/.test(number(words) ?? "")) return { currency, value, unit };
  if (clock || /[ap]\.?m\.?$/i.test(unit)) {
    const time = number([...words, "am"])?.match(/^(\d+:\d\d) am$/)?.[1];
    if (time) return { currency, value: time, unit };
  }
}

function repeatsPrefix(head: string, prefix: string) {
  return !prefix || (" " + head.toLowerCase()).endsWith(" " + prefix);
}

function correctedAmount(left: string, prefix: string, value: string, bareNo: boolean) {
  const parts = left.split(" ");
  const next = value.split(" ", maxAmountWords + 1);
  if (/^(?:one|two|three|four|five|six|seven|eight|nine) (?:of|in|out)\b/i.test(value)) return;
  for (let n = Math.min(maxAmountWords, parts.length); n > 0; n--) {
    const before = parts.slice(-n).join(" ");
    const a = amount(before);
    if (!a) continue;
    const head = left.slice(0, -before.length);
    if (!repeatsPrefix(head, prefix) || numericPart(parts.at(-n - 1) ?? "")) return;
    const clock = /[ap]\.?m\.?$/i.test(a.unit) || /\bat $/i.test(head);
    for (let m = Math.min(maxAmountWords, next.length); m > 0; m--) {
      const after = next
        .slice(0, m)
        .join(" ")
        .replace(/[.,!?;]$/, "");
      const b = amount(after, clock);
      if (!b) continue;
      const rest = value.slice(after.length);
      if (numericPart((next[m] ?? "").replace(/[.,!?;]$/, "")) && rest.startsWith(" ")) return;
      if (/^ (?:is|was|were|are|has|have|had)\b/i.test(rest)) return;
      if ((a.currency && b.unit) || (b.currency && a.unit)) return;
      if (a.unit && b.unit && money.test(a.unit) !== money.test(b.unit)) return;
      const rate = ratePeriod.test(a.unit);
      if (a.unit && !b.unit && /^ (?:[a-z]+s|per)\b/i.test(rest) && !rate) return;
      if (rate && b.unit && !ratePeriod.test(b.unit)) return;
      // An unpunctuated "no" usually negates what follows. Only an explicit
      // identifier and two spoken digit runs can override that reading.
      if (
        bareNo &&
        !(
          identifier.test(head) &&
          (n >= 3 || /^\d{3,}$/.test(a.value)) &&
          (m >= 3 || /^\d{3,}$/.test(b.value)) &&
          !a.unit &&
          !b.unit &&
          !a.currency &&
          !b.currency &&
          /^(?:$|[.,!?;]| (?:for|due|on)\b)/i.test(rest)
        )
      )
        return;
      const unit = b.unit || a.unit;
      const tail = unit.endsWith(".") && rest.startsWith(".") ? rest.slice(1) : rest;
      return head + (b.currency || a.currency) + b.value + unit + tail;
    }
    return;
  }
}

// A repeated label disambiguates a version, date or time from a second fact.
// Match the whole label on both sides and keep the original capitalization.
function repeatedLabel(left: string, right: string) {
  const lead = right.match(/^([a-z]+(?: at)?) /i)?.[1];
  if (!lead || negation.test(lead) || numericPart(lead)) return;
  const prefix = lead.toLowerCase() + " ";
  const value = right.slice(prefix.length);
  if (month.test(lead)) {
    const date = left.match(/\b([a-z]+) ([a-z]+(?: [a-z]+)?|\d{1,2}(?:st|nd|rd|th)?)$/i);
    if (date && date[1]!.toLowerCase() === lead.toLowerCase()) {
      const old = date[2]!;
      const next = value.split(/[ ,.!?]/, 1)[0]!;
      const day = (part: string) =>
        /^(?:[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?$/i.test(number(part.split(" ")) ?? "");
      if (day(old) && day(next)) return left.slice(0, -old.length) + value;
    }
  }
  return correctedAmount(left, prefix, value, false);
}

function replacement(left: string, right: string, marker: string, bareNo: boolean) {
  const prefix = right.match(preposition)?.[0].toLowerCase() ?? "";
  const value = right.slice(prefix.length);
  if (bareNo || /make (?:that|it)$/i.test(marker))
    return correctedAmount(left, prefix, value, bareNo);
  const repeated = repeatedLabel(left, right);
  if (repeated !== undefined) return repeated;
  // Replace only the repeated noun phrase, retaining the governing verb.
  const noun = left.match(/\bthe ([a-z]+(?: [a-z]+)?) ([a-z]+)(?: this time)?$/i);
  const change = right.match(/^the ([a-z]+) ([a-z]+)\b/i);
  if (
    noun &&
    change &&
    !negation.test(noun[0]) &&
    !negation.test(change[0]) &&
    !/\b(?:and|but|or|with|in|of|to|is|was)\b/i.test(noun[1]!) &&
    !/^ (?:is|was|has|would|could|should)\b/i.test(right.slice(change[0].length))
  ) {
    const colors = color.test(noun[1]!) && color.test(change[1]!);
    const same = noun[2]!.toLowerCase() === change[2]!.toLowerCase();
    if (
      (colors && (same || change[2]!.toLowerCase() === "one")) ||
      (same && /^(?:sorry|i mean|no[ ,]+sorry)$/i.test(marker))
    ) {
      return (
        left.slice(0, noun.index) +
        "the " +
        change[1] +
        " " +
        noun[2] +
        right.slice(change[0].length)
      );
    }
  }
  const word = value.match(/^[\p{L}]+(?:[./][\p{L}]+)*(?=[ ,!?;]|\.(?: |$)|$)/u)?.[0];
  const old = left.match(/(?:^| )([\p{L}]+(?:[./][\p{L}]+)*)$/u)?.[1];
  if (
    word &&
    old &&
    !negation.test(old) &&
    !negation.test(word) &&
    !/^ (?:is|was|were|are|has|had|would|could|should)\b/i.test(value.slice(word.length))
  ) {
    const head = left.slice(0, -old.length);
    const named =
      /^[A-Z][a-z]+$/.test(old) &&
      /^[A-Z][a-z]+$/.test(word) &&
      !/^(?:the|you|we|they|it|this|that|but|please|do|can|let|not|no)$/i.test(word) &&
      !categories.some((kind) => kind.test(old) || kind.test(word));
    const path = /\.\w+$/.test(old) && /\.\w+$/.test(word);
    if (
      repeatsPrefix(head, prefix) &&
      (categories.some((kind) => kind.test(old) && kind.test(word)) ||
        (named && (prefix || /^(?:sorry|i mean)$/i.test(marker))) ||
        (path && prefix))
    ) {
      return head + value;
    }
  }
  // A short restart must repeat the opening words of the same clause.
  const first = left.match(/^[\w'’]+ [\w'’]+\b/)?.[0];
  if (
    first &&
    left.split(" ").length <= 7 &&
    !negation.test(left) &&
    !/[\d/\\_,]|\b(?:and|then|or|also)\b/i.test(left) &&
    right.toLowerCase().startsWith(first.toLowerCase() + " ")
  )
    return left[0] + right.slice(1);
  return correctedAmount(left, prefix, value, false);
}

// A speaker can revise the count after finishing the sentence. Require an
// explicit contrast with one, the same direction and an exact regular plural.
function reviseCount(text: string, terms: ProtectedTerms) {
  return text.replace(
    /\b(last|first|next) ((?:[a-z]+ ){0,2})([a-z]+)((?: [a-z]+){0,6})([.?]) actually[ ,]+no[., ]+the \1 ([a-z]+|\d+) \3s,? not just one[.!]?(?= |$)/gi,
    (
      full: string,
      direction: string,
      modifiers: string,
      noun: string,
      tail: string,
      end: string,
      count: string,
    ) => {
      const n = number([count]);
      if (
        !n ||
        !/^\d+$/.test(n) ||
        Number(n) < 2 ||
        negation.test(modifiers + tail) ||
        modifiers.trim().split(" ").some(numericPart) ||
        full.split(" ").some((word: string) => terms.contains(word))
      )
        return full;
      return direction + " " + count + " " + modifiers + noun + "s" + tail + end;
    },
  );
}

// Apply explicit edits to this utterance only. Require a pause before a command
// and a boundary after it so requests like "delete the last word in foo" stay literal.
const editCommand =
  /[,;.!?—–]\s+(?:(?:scratch|scrap|strike) that|(?:delete|remove|erase) (?:the )?last (?:(one|two|three|four|five|six|seven|eight|nine|ten|10|[1-9]) )?(words?|sentence))(?=$|[,;.!?—–](?:\s|$))/gi;
const counts = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

function applyEdits(text: string, terms: ProtectedTerms) {
  let result = "";
  let from = 0;
  for (const match of text.matchAll(editCommand)) {
    const left = result + text.slice(from, match.index);
    const command = match[0].slice(1).trim();
    const unit = match[2]?.toLowerCase();
    const count = match[1]?.toLowerCase();
    const clause = left
      .slice(
        Math.max(
          left.lastIndexOf(". "),
          left.lastIndexOf("! "),
          left.lastIndexOf("? "),
          left.lastIndexOf("\n"),
        ) + 1,
      )
      .trimStart();
    if (
      !clause ||
      negation.test(clause) ||
      /\b(?:say|write|type|phrase|command|called|example|literal|explain)\b/i.test(clause)
    )
      continue;
    if ((clause + " " + command).split(/\s+/).some((word) => terms.contains(word))) continue;
    let keep = left.slice(0, -clause.length);
    if (unit?.startsWith("word")) {
      if (!count && unit === "words") continue;
      const n = count ? Number(count) || counts.indexOf(count) : 1;
      const words = [...clause.matchAll(/\S+/g)];
      if (words.length < n) continue;
      keep += clause.slice(0, words[words.length - n]!.index);
    } else if (count) continue;
    from = match.index + match[0].length;
    const separator = text[from];
    if (separator) from++;
    result = keep.trimEnd();
    if (result && separator && /[.!?]/.test(separator) && !/[.!?]$/.test(result))
      result += separator;
  }
  return from ? (result + text.slice(from)).trim() || text : text;
}

/**
 * The text in order, with spoken corrections applied. A quoted example or an explicit refusal
 * makes only its own sentence literal: "I said no" must not switch off a whole recording.
 */
export function speechParts(text: string, terms: readonly string[]) {
  const parts: { text: string; literal: boolean }[] = [];
  const isLiteral = (part: string) =>
    refusal.test(part) || (quoted.test(part) && new RegExp(cue).test(part));
  const sentences = isLiteral(text) ? text.split(/(?<=[.!?])\s+(?=\p{Lu})/u) : [text];
  for (const sentence of sentences) {
    const literal = isLiteral(sentence);
    const previous = parts.at(-1);
    // Two harmless sentences can read as a quoted correction once joined.
    const joined = previous && `${previous.text} ${sentence}`;
    if (joined && previous.literal === literal && (literal || !isLiteral(joined)))
      previous.text = joined;
    else parts.push({ text: sentence, literal });
  }
  return parts.map((part) => (part.literal ? part : prepareSpokenRepairs(part.text, terms)));
}

const hesitation = /^(?:u+h*m+|u+h+|e+r+m*|h+m+|m{2,})$/i;

/** Whether cleaning only dropped hesitations, the one change a literal sentence allows. */
export function onlyDropsHesitations(before: string, after: string) {
  const core = (text: string) =>
    text
      .split(/\s+/)
      .map((word) => word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
      .filter(Boolean);
  const kept = core(after);
  let at = 0;
  for (const word of core(before)) {
    if (word === kept[at]) at++;
    else if (!hesitation.test(word)) return false;
  }
  return at === kept.length;
}

function prepareSpokenRepairs(text: string, terms: readonly string[]) {
  const original = text;
  const markers = new RegExp(cue);
  const hasCue = markers.test(text);
  if (
    !hasCue &&
    !/\b(?:get commit|docker file|scratch|scrap|strike|delete|remove|erase)/i.test(text)
  )
    return { text, literal: false };
  if (quoted.test(text) || refusal.test(text)) return { text, literal: hasCue };
  const protectedTerms = new ProtectedTerms(terms);
  text = applyEdits(text, protectedTerms);
  text = contextualSpellings(text, protectedTerms);
  if (
    !protectedTerms.contains("night") &&
    !protectedTerms.contains("morrow") &&
    !protectedTerms.contains("to")
  ) {
    text = text.replace(
      /\bto night([, ]+(?:I mean|sorry|no)[, ]+)to morrow\b/gi,
      "tonight$1tomorrow",
    );
  }
  if (/\bnot just one\b/i.test(text)) text = reviseCount(text, protectedTerms);
  markers.lastIndex = 0;
  for (let i = 0; i < 32; i++) {
    const match = markers.exec(text);
    if (!match) break;
    const marker = match[1]!;
    const end = markers.lastIndex;
    const right = text.slice(end, end + 256).split(/[\r\n]/, 1)[0]!;
    if (right.length === 256 && !right.includes(" ")) continue;
    const prior = text.slice(0, match.index);
    let left = prior.trimEnd().replace(/[,;—–]+$/, "");
    if (!left || !right || /[\r\n]/.test(prior.slice(left.length))) continue;
    if (/^(?:not|never|nothing|without)\b/i.test(right)) continue;
    const bareNo =
      /^no$/i.test(marker) &&
      !match[2]?.includes(",") &&
      !preposition.test(right) &&
      !(/\bport \d+$/i.test(left) && /^\d+[.!?]?$/.test(right));
    // ASR often inserts a stop before a correction. Do not merge ordinary
    // sentences, or merge across a newline, solely because the next starts "No".
    if (/[.?]$/.test(left) && !/ [ap]\.m\.$/i.test(left)) {
      if (bareNo) continue;
      const before = left.slice(0, -1);
      const time =
        /\bat [\w:]+$/i.test(before) &&
        amount(right.replace(/^at /i, "").replace(/[.!?]$/, ""), true);
      const explicit = /\b(?:wait|make)\b/i.test(marker) || /^no[ ,]+sorry$/i.test(marker);
      const calendar = month.test(right.split(" ", 1)[0]!);
      if (!time && !explicit && !calendar) continue;
      left = before;
    }
    const boundary = Math.max(
      left.lastIndexOf(". "),
      left.lastIndexOf("\n"),
      left.lastIndexOf("! "),
      left.lastIndexOf("? "),
    );
    const clause = left.slice(boundary + 1).trimStart();
    if (!clause || clause.length > 256 || (/[.!?]$/.test(clause) && !/ [ap]\.m\.$/i.test(clause)))
      continue;
    if ((clause + " " + match[0]).split(/\s+/).some((w) => protectedTerms.contains(w))) continue;
    const updated = replacement(clause, right, marker, bareNo);
    if (updated === undefined) continue;
    const head = left.slice(0, -clause.length);
    text = head + updated + text.slice(end + right.length);
    markers.lastIndex = head.length;
  }
  // A repair can move the tagger's attention away from a later URL. Lock
  // a spoken separator only after an already-delimited hostname.
  if (text !== original && !protectedTerms.contains("slash")) {
    text = text.replace(/\b((?:[a-z0-9-]+\.)+[a-z]{2,}) slash (?=[a-z0-9_-])/gi, "$1/");
  }
  return { text, literal: false };
}
