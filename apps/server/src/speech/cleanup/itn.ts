import { DASHES } from "./atoms.ts";
import { code } from "./itnCode.ts";
import { chars, isAlphabetic, trimChars, trimEndChars } from "./text.ts";

// Closed, deterministic grammars for model-tagged spans. An unrecognised span gives
// undefined and the words stay as heard; a formatter never adds a word. Values follow the
// reference's u128 arithmetic, so a number past it is not formatted.
export type Kind = "number" | "email" | "url" | "code" | "unit";

const U128_MAX = (1n << 128n) - 1n;
const checked = (value: bigint) => (value > U128_MAX ? undefined : value);

const ONES = new Map<string, bigint>(
  [
    "zero",
    "oh",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
  ].map((word, i) => [word, BigInt(i === 0 ? 0 : i - 1)]),
);
const TENS = new Map<string, bigint>(
  ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"].map((word, i) => [
    word,
    BigInt((i + 2) * 10),
  ]),
);
const SCALES = new Map<string, bigint>([
  ["thousand", 1_000n],
  ["million", 1_000_000n],
  ["billion", 1_000_000_000n],
]);
const ORDINALS: ReadonlyArray<readonly [string, bigint, string]> = [
  ["first", 1n, "st"],
  ["second", 2n, "nd"],
  ["third", 3n, "rd"],
  ["fourth", 4n, "th"],
  ["fifth", 5n, "th"],
  ["sixth", 6n, "th"],
  ["seventh", 7n, "th"],
  ["eighth", 8n, "th"],
  ["ninth", 9n, "th"],
  ["tenth", 10n, "th"],
  ["eleventh", 11n, "th"],
  ["twelfth", 12n, "th"],
  ["thirteenth", 13n, "th"],
  ["fourteenth", 14n, "th"],
  ["fifteenth", 15n, "th"],
  ["sixteenth", 16n, "th"],
  ["seventeenth", 17n, "th"],
  ["eighteenth", 18n, "th"],
  ["nineteenth", 19n, "th"],
  ["twentieth", 20n, "th"],
  ["thirtieth", 30n, "th"],
  ["fortieth", 40n, "th"],
  ["fiftieth", 50n, "th"],
  ["sixtieth", 60n, "th"],
  ["seventieth", 70n, "th"],
  ["eightieth", 80n, "th"],
  ["ninetieth", 90n, "th"],
];
const CURRENCIES = new Map([
  ["dollar", "$"],
  ["dollars", "$"],
  ["buck", "$"],
  ["bucks", "$"],
  ["euro", "€"],
  ["euros", "€"],
  ["pound", "£"],
  ["pounds", "£"],
]);
const UNITS = new Map([
  ["millisecond", "millisecond"],
  ["milliseconds", "milliseconds"],
  ["ms", "ms"],
  ["second", "second"],
  ["seconds", "seconds"],
  ["sec", "s"],
  ["secs", "s"],
  ["minute", "minute"],
  ["minutes", "minutes"],
  ["min", "min"],
  ["mins", "min"],
  ["hour", "hour"],
  ["hours", "hours"],
  ["hr", "hr"],
  ["hrs", "hrs"],
  ["kilogram", "kg"],
  ["kilograms", "kg"],
  ["kilo", "kg"],
  ["kilos", "kg"],
  ["gram", "g"],
  ["grams", "g"],
  ["milligram", "milligram"],
  ["milligrams", "milligrams"],
  ["pound", "lb"],
  ["pounds", "lb"],
  ["ounce", "oz"],
  ["ounces", "oz"],
  ["kilometer", "km"],
  ["kilometers", "km"],
  ["kilometre", "km"],
  ["kilometres", "km"],
  ["meter", "m"],
  ["meters", "m"],
  ["metre", "m"],
  ["metres", "m"],
  ["centimeter", "cm"],
  ["centimeters", "cm"],
  ["millimeter", "mm"],
  ["millimeters", "mm"],
  ["mile", "mi"],
  ["miles", "mi"],
  ["foot", "ft"],
  ["feet", "ft"],
  ["inch", "in"],
  ["inches", "in"],
  ["byte", "B"],
  ["bytes", "B"],
  ["kilobyte", "KB"],
  ["kilobytes", "KB"],
  ["megabyte", "MB"],
  ["megabytes", "MB"],
  ["meg", "MB"],
  ["megs", "MB"],
  ["gigabyte", "GB"],
  ["gigabytes", "GB"],
  ["gig", "GB"],
  ["gigs", "GB"],
  ["terabyte", "TB"],
  ["terabytes", "TB"],
  ["hertz", "Hz"],
  ["kilohertz", "kHz"],
  ["megahertz", "MHz"],
  ["gigahertz", "GHz"],
  ["watt", "W"],
  ["watts", "W"],
  ["kilowatt", "kW"],
  ["kilowatts", "kW"],
  ["volt", "V"],
  ["volts", "V"],
  ["amp", "A"],
  ["amps", "A"],
  ["pixel", "px"],
  ["pixels", "px"],
  ["mph", "mph"],
]);
const SYMBOLS = new Map([
  ["at", "@"],
  ["dot", "."],
  ["period", "."],
  ["point", "."],
  ["slash", "/"],
  ["backslash", "\\"],
  ["colon", ":"],
  ["dash", "-"],
  ["hyphen", "-"],
  ["minus", "-"],
  ["underscore", "_"],
  ["plus", "+"],
  ["hash", "#"],
  ["pound", "#"],
  ["question", "?"],
  ["equals", "="],
  ["ampersand", "&"],
  ["tilde", "~"],
]);
const WEB_TLDS = new Set([
  "com",
  "org",
  "net",
  "io",
  "dev",
  "ai",
  "co",
  "app",
  "edu",
  "gov",
  "ly",
  "gg",
  "xyz",
  "me",
  "uk",
  "ca",
  "de",
  "fr",
  "jp",
  "sh",
  "so",
  "to",
]);

// Rust's `\d` is Unicode Nd; `parse` still accepts only ASCII digits.
const INTEGER = /^(?:\p{Nd}{1,3}(?:,\p{Nd}{3})+|\p{Nd}+)$/u;
const DIGITS = /^\p{Nd}+$/u;
const DIGIT = /^\p{Nd}$/u;
const DECIMAL = /^(?:\p{Nd}{1,3}(?:,\p{Nd}{3})+|\p{Nd}+)\.\p{Nd}+$/u;
const WRITTEN =
  /^(?:[$€£]?\p{Nd}[\p{Nd},]*(?:\.\p{Nd}+)?(?:%|k|st|nd|rd|th)?|\p{Nd}{1,2}:\p{Nd}{2}(?:am|pm)?)$/u;
const HOST_TLD = /[a-z0-9]\.([a-z]{2,})$/;
export const CODE_MARK = /[_/\-.:@#=~+&\\]/;
export const IDENTIFIER = /^[a-z][a-z0-9]*$/;
const LEAD = new RegExp(`^[([{"'\`\u201c\u2018${DASHES}]+`, "u");
const TRAIL = /[,.?!:;)\]}”’"'`]+$/u;

const NORM_EDGES = "\"'()[]{}“”‘’`";

/** A word with quotes, brackets and trailing punctuation off, casing kept. */
export const bareCase = (token: string) => trimEndChars(trimChars(token, NORM_EDGES), ",.?!;:");

/** A word as the grammars read it: `bareCase`, lowercased. */
export const norm = (token: string) => bareCase(token).toLowerCase();

const norms = (tokens: ReadonlyArray<string>) => tokens.map(norm).filter((word) => word !== "");

export const isAmountWord = (word: string) => UNITS.has(word) || CURRENCIES.has(word);

const ones = (word: string) => ONES.get(word);
const digitWord = (word: string) => {
  const value = ones(word);
  return value !== undefined && value < 10n ? value : undefined;
};

function parseInteger(text: string): bigint | undefined {
  const digits = text.replaceAll(",", "");
  if (!/^[0-9]+$/.test(digits)) return undefined;
  return checked(BigInt(digits));
}

function grouped(value: bigint): string {
  const digits = value.toString();
  let out = "";
  for (let i = 0; i < digits.length; i += 1) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
    out += digits[i];
  }
  return out;
}

const isDigitString = (words: ReadonlyArray<string>) =>
  words.length >= 2 && words.every((word) => digitWord(word) !== undefined || DIGIT.test(word));

const digitString = (words: ReadonlyArray<string>) =>
  words.map((word) => digitWord(word)?.toString() ?? word).join("");

type Last = "one" | "teen" | "ten" | "hundred" | "scale" | "num";

/** English cardinals, round hundreds included; spoken single digits are a digit string. */
function intWords(words: ReadonlyArray<string>): bigint | undefined {
  if (words.length === 0) return undefined;
  if (words.length === 1 && INTEGER.test(words[0]!)) return parseInteger(words[0]!);
  if (isDigitString(words) || words.at(-1) === "and") return undefined;
  let total = 0n;
  let current = 0n;
  let last: Last | undefined;
  let any = false;
  for (const word of words) {
    if (word === "and") {
      if (!any || !(last === "hundred" || last === "scale")) return undefined;
      continue;
    }
    const one = ones(word);
    const ten = TENS.get(word);
    if (DIGITS.test(word)) {
      if (last !== undefined) return undefined;
      const parsed = parseInteger(word);
      if (parsed === undefined) return undefined;
      current = parsed;
      last = "num";
    } else if (one !== undefined) {
      if (word === "oh" || last === "one" || last === "teen" || last === "num") return undefined;
      if (last === "ten" && one >= 10n) return undefined;
      const sum = checked(current + one);
      if (sum === undefined) return undefined;
      current = sum;
      last = one >= 10n ? "teen" : "one";
    } else if (ten !== undefined) {
      if (last === "one" || last === "teen" || last === "ten" || last === "num") return undefined;
      const sum = checked(current + ten);
      if (sum === undefined) return undefined;
      current = sum;
      last = "ten";
    } else if (word === "hundred") {
      if (last === "hundred") return undefined;
      if (last === undefined || last === "scale") current = 100n;
      else if (current === 0n) return undefined;
      else if (current < 100n) current *= 100n;
      else return undefined;
      last = "hundred";
    } else {
      const scale = SCALES.get(word);
      if (scale === undefined || last === "scale") return undefined;
      if (current === 0n && last !== undefined) return undefined;
      const product = checked((last === undefined ? 1n : current) * scale);
      const sum = product === undefined ? undefined : checked(total + product);
      if (sum === undefined) return undefined;
      total = sum;
      current = 0n;
      last = "scale";
    }
    any = true;
  }
  return any ? checked(total + current) : undefined;
}

type Parsed = { readonly whole: bigint | undefined; readonly written: string };

function numberValue(words: ReadonlyArray<string>): Parsed | undefined {
  if (words.length === 0) return undefined;
  if (words.length === 1 && DECIMAL.test(words[0]!))
    return { whole: undefined, written: words[0]!.replaceAll(",", "") };
  const point = words.indexOf("point");
  if (point >= 0) {
    const right = words.slice(point + 1);
    if (right.length === 0) return undefined;
    const left = point === 0 ? 0n : intWords(words.slice(0, point));
    if (left === undefined) return undefined;
    let fraction = "";
    for (const word of right) {
      const digit = digitWord(word);
      if (digit !== undefined) fraction += digit.toString();
      else if (DIGITS.test(word)) fraction += word;
      else return undefined;
    }
    return { whole: undefined, written: `${left}.${fraction}` };
  }
  const value = intWords(words);
  return value === undefined ? undefined : { whole: value, written: value.toString() };
}

const amount = (symbol: string, parsed: Parsed) =>
  parsed.whole === undefined
    ? `${symbol}${parsed.written}`
    : `${symbol}${parsed.whole >= 1000n ? grouped(parsed.whole) : parsed.whole.toString()}`;

const isCardinalWord = (word: string) =>
  ONES.has(word) || TENS.has(word) || SCALES.has(word) || word === "hundred";

/** The tagger can stop inside a number: "five" of "five thirty pm", "twenty" of "twenty first". */
const continuesNumber = (last: string, next: string, proseAfterNext: string) =>
  ["hundred", "thousand", "million", "billion", "trillion"].includes(next) ||
  (isCardinalWord(last) && (ONES.has(next) || TENS.has(next))) ||
  (next === "and" &&
    (last === "hundred" || SCALES.has(last)) &&
    (ONES.has(proseAfterNext) || TENS.has(proseAfterNext))) ||
  // "thirty second timeout" is a duration, so "second" does not continue "thirty".
  (TENS.has(last) &&
    next !== "second" &&
    ORDINALS.some(([said, value]) => said === next && value < 10n));

/** A NUMBER span with no surrounding context. */
export const number = (tokens: ReadonlyArray<string>) =>
  numberInContext(tokens, undefined, undefined, undefined);

function numberInContext(
  tokens: ReadonlyArray<string>,
  prev: string | undefined,
  next: string | undefined,
  proseAfterNext: string | undefined,
): string | undefined {
  const words = norms(tokens);
  const count = words.length;
  if (count === 0) return undefined;
  if (
    next !== undefined &&
    continuesNumber(words[count - 1]!, norm(next), norm(proseAfterNext ?? ""))
  )
    return undefined;
  if (count === 1 && WRITTEN.test(words[0]!)) return tokens[0];
  const lastWord = words[count - 1]!;
  if (count >= 4 && (lastWord === "cent" || lastWord === "cents")) {
    const at = words.findIndex((word) => CURRENCIES.has(word));
    if (at > 0) {
      const symbol = CURRENCIES.get(words[at]!) ?? "";
      let cents = words.slice(at + 1, count - 1);
      if (cents[0] === "and") cents = cents.slice(1);
      const whole = intWords(words.slice(0, at));
      const centValue = intWords(cents);
      if (whole !== undefined && centValue !== undefined && centValue < 100n) {
        const wholeText = whole >= 1000n ? grouped(whole) : whole.toString();
        return `${symbol}${wholeText}.${centValue.toString().padStart(2, "0")}`;
      }
    }
  }
  if (count >= 2) {
    const symbol = CURRENCIES.get(lastWord);
    const parsed = symbol === undefined ? undefined : numberValue(words.slice(0, -1));
    if (symbol !== undefined && parsed) return amount(symbol, parsed);
  }
  if (count >= 2 && (lastWord === "percent" || lastWord === "percentage")) {
    const parsed = numberValue(words.slice(0, -1));
    if (parsed) return `${parsed.written}%`;
  }
  const clock = time(
    words,
    prev !== undefined && isTimeLead(prev) && !(next && isAmountWord(norm(next))),
    next,
  );
  if (clock !== undefined) return clock;
  const ordinal = ORDINALS.find(([said]) => said === lastWord);
  if (ordinal) {
    const [, value, suffix] = ordinal;
    if (count === 1) {
      if (
        (next !== undefined && ["one", "ones"].includes(norm(next))) ||
        (words[0] === "second" &&
          prev !== undefined &&
          ["a", "another", "each", "every", "one", "per", "split"].includes(norm(prev)))
      )
        return undefined;
      return `${value}${suffix}`;
    }
    const prefix = intWords(words.slice(0, -1));
    if (prefix !== undefined) {
      // "twenty first" is 21st, but "one third" is a fraction.
      const rest = prefix % 100n;
      const joins =
        rest === 0n ? prefix > 0n && value < 100n : rest >= 20n && rest % 10n === 0n && value < 10n;
      const sum = joins ? checked(prefix + value) : undefined;
      return sum === undefined ? undefined : `${sum}${suffix}`;
    }
  }
  if (count >= 2 && (lastWord === "k" || lastWord === "grand")) {
    const value = intWords(words.slice(0, -1));
    if (value !== undefined) return `${value}k`;
  }
  if (isDigitString(words)) return digitString(words);
  if (count >= 3 && words[count - 2] === "oh") {
    const digit =
      digitWord(lastWord) ?? (DIGIT.test(lastWord) ? parseInteger(lastWord) : undefined);
    const prefix = intWords(words.slice(0, count - 2));
    if (prefix !== undefined && digit !== undefined && prefix >= 10n && prefix <= 99n)
      return `${prefix}0${digit}`;
  }
  return numberValue(words)?.written;
}

/** A UNIT span: "two hundred fifty milliseconds" is "250 milliseconds". */
function unit(tokens: ReadonlyArray<string>): string | undefined {
  const words = norms(tokens);
  const count = words.length;
  if (count < 2) return undefined;
  const lastWord = words[count - 1]!;
  if (
    count >= 3 &&
    (words[count - 2] === "degree" || words[count - 2] === "degrees") &&
    (lastWord === "fahrenheit" || lastWord === "celsius")
  ) {
    const parsed = numberValue(words.slice(0, count - 2));
    if (parsed) return `${parsed.written} ${lastWord === "fahrenheit" ? "°F" : "°C"}`;
  }
  const written = UNITS.get(lastWord);
  if (written === undefined) return undefined;
  const parsed = numberValue(words.slice(0, -1));
  if (!parsed) return undefined;
  if (
    ["second", "minute", "hour", "milligram"].includes(lastWord) &&
    parsed.whole !== undefined &&
    parsed.whole !== 1n
  )
    return undefined;
  return `${parsed.written} ${written}`;
}

function symbolJoin(words: ReadonlyArray<string>, cased: ReadonlyArray<string> = words): string {
  let out = "";
  for (let i = 0; i < words.length;) {
    const word = words[i]!;
    const next = words[i + 1];
    if (word === "forward" && next === "slash") {
      out += "/";
      i += 2;
    } else if (word === "colon" && next === "colon") {
      out += "::";
      i += 2;
    } else {
      out += SYMBOLS.get(word) ?? cased[i]!;
      i += 1;
    }
  }
  return out;
}

/** An EMAIL span: "john at foo dot com" is "john@foo.com". */
function email(tokens: ReadonlyArray<string>): string | undefined {
  const cased = tokens.map(bareCase).filter((word) => word !== "");
  const words = cased.map((word) => word.toLowerCase());
  if (words.length === 0) return undefined;
  const at = words.indexOf("at");
  if (at < 0 && !words.join("").includes("@")) return undefined;
  if (at >= 0) {
    const local = words.slice(0, at);
    if (
      local.length === 0 ||
      local.some(
        (word, i) => i + 1 < local.length && !SYMBOLS.has(word) && !SYMBOLS.has(local[i + 1]!),
      )
    )
      return undefined;
  }
  const joined = symbolJoin(words, cased);
  if (joined.split("@").length !== 2) return undefined;
  const [local, domain] = joined.split("@") as [string, string];
  if (local === "" || !domain.includes(".")) return undefined;
  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  if (chars(tld).length < 2 || !chars(tld).every(isAlphabetic)) return undefined;
  return `${local}@${domain.toLowerCase()}`;
}

/** A URL span: "foo dot com slash docs" is "foo.com/docs". */
function url(tokens: ReadonlyArray<string>): string | undefined {
  const kept = tokens.filter((token) => norm(token) !== "");
  const words = kept.map(norm);
  if (words.length === 0) return undefined;
  const joined = symbolJoin(words);
  const scheme = ["http://", "https://", "www."].some((prefix) => joined.startsWith(prefix));
  const host = joined.split("/")[0] ?? "";
  const tld = HOST_TLD.exec(host)?.[1];
  const bare =
    tld !== undefined && WEB_TLDS.has(tld) && (joined.includes("/") || words.includes("dot"));
  if (!scheme && !bare) return undefined;
  // Hosts are case-insensitive; paths, queries and fragments keep the dictated case.
  const cased = symbolJoin(words, kept.map(bareCase));
  const schemeLength = /^https?:\/\//i.exec(cased)?.[0].length ?? 0;
  const pathAt = cased.slice(schemeLength).search(/[/?#]/);
  const hostEnd = pathAt < 0 ? cased.length : schemeLength + pathAt;
  return cased.slice(0, hostEnd).toLowerCase() + cased.slice(hostEnd);
}

const CLOCK_EDGE = "\"'()[]}”’";
export const endsSentence = (word: string) => /[.?!]$/u.test(trimEndChars(word, CLOCK_EDGE));

export const TIME_LEADS = [
  "at",
  "by",
  "around",
  "until",
  "till",
  "til",
  "before",
  "after",
  "from",
  "between",
];
export const MERIDIEMS = ["am", "pm", "a.m", "p.m", "a.m.", "p.m."];

/** An unpunctuated time preposition anchoring a following spoken clock. */
const isTimeLead = (prev: string) =>
  prev !== "" &&
  !endsSentence(prev) &&
  !/[,;:]$/u.test(trimEndChars(prev, CLOCK_EDGE)) &&
  TIME_LEADS.includes(norm(prev));

export const isClockZone = (word: string, next?: string) =>
  ["hours", "utc", "gmt", "est", "pst", "cet"].includes(word) ||
  (word === "local" && norm(next ?? "") === "time");

/** A time marker after a spoken clock span. */
const isTimeFollower = (next: string) => {
  const word = norm(next);
  return MERIDIEMS.includes(word) || word === "o'clock" || isClockZone(word);
};

const hour = (word: string) => {
  const value = intWords([word]);
  return value !== undefined && value >= 1n && value <= 12n ? value : undefined;
};

/** `HH:MM` (or `H am`) when the words are anchored as a clock time. */
function time(words: ReadonlyArray<string>, timeLead: boolean, next: string | undefined) {
  if (words.length < 2) return undefined;
  let core = [...words];
  let ampm = "";
  const tail = core.at(-1);
  if (tail === "am" || tail === "pm" || tail === "a.m" || tail === "p.m") {
    ampm = core.pop()!.replaceAll(".", "");
  } else if (core.length >= 3) {
    const pair = `${core[core.length - 2]} ${core[core.length - 1]}`;
    if (pair === "a m" || pair === "p m") {
      ampm = pair.replace(" ", "");
      core = core.slice(0, -2);
    }
  }
  if (core.length === 0) return undefined;
  const anchor = isClockZone(core.at(-1)!, next) ? core.pop()! : "";
  const clockAnchor = anchor !== "";
  const zone = anchor === "hours" || anchor === "local" ? anchor : anchor.toUpperCase();
  const suffixed = (text: string) => [text, ampm, zone].filter((part) => part !== "").join(" ");
  if (core.length === 2 && core[1] === "o'clock") {
    const hh = hour(core[0]!);
    return hh === undefined ? undefined : suffixed(`${hh}:00`);
  }
  if (ampm !== "" && core.length === 1) {
    const hh = hour(core[0]!);
    return hh === undefined ? undefined : suffixed(String(hh));
  }
  if (core.length < 2) return undefined;
  const explicitAnchor = ampm !== "" || clockAnchor || (next !== undefined && isTimeFollower(next));
  if (!explicitAnchor && !timeLead) return undefined;
  const split =
    core.length >= 3 && core[0] === "twenty" && ["one", "two", "three"].includes(core[1]!) ? 2 : 1;
  let hh: bigint | undefined;
  if (ampm === "") {
    const value = intWords(core.slice(0, split));
    hh = value !== undefined && value <= 23n ? value : undefined;
  } else {
    hh = hour(core[0]!);
  }
  if (hh === undefined) return undefined;
  if (!explicitAnchor && (hh === 19n || hh === 20n)) return undefined;
  const rest = core.slice(split);
  if (rest[0] === "oh" && rest.length === 2) {
    if (ampm === "") return undefined;
    const mm = intWords(rest.slice(1));
    if (mm === undefined || mm < 1n || mm > 9n) return undefined;
    return suffixed(`${hh}:${mm.toString().padStart(2, "0")}`);
  }
  const explicitMinutes = rest.length === 1 && /^[0-9]{2}$/.test(rest[0]!);
  const mm = intWords(rest);
  if (mm === undefined || mm > 59n || !(explicitMinutes || mm >= 10n)) return undefined;
  return suffixed(`${hh}:${mm.toString().padStart(2, "0")}`);
}

function formatInContext(
  kind: Kind,
  tokens: ReadonlyArray<string>,
  prev: string | undefined,
  next: string | undefined,
  proseAfterNext: string | undefined,
): string | undefined {
  switch (kind) {
    case "number":
      return numberInContext(tokens, prev, next, proseAfterNext);
    case "unit":
      return unit(tokens);
    case "email":
      return email(tokens);
    case "url":
      return url(tokens);
    case "code":
      return code(tokens);
  }
}

/**
 * Formats a span with its surrounding punctuation kept ("(two hundred fifty dollars)," is
 * "($250),"), reading surviving neighbours so partial numbers and prose ordinals stay prose.
 * `proseAfterNext` is the word after `next` when no span marks it.
 */
export function formatWithContext(
  kind: Kind,
  tokens: ReadonlyArray<string>,
  prev: string | undefined,
  next: string | undefined,
  proseAfterNext: string | undefined,
): string | undefined {
  const cores = [...tokens];
  const first = cores[0];
  if (first === undefined) return formatInContext(kind, cores, prev, next, proseAfterNext);
  let lead = "";
  const leadMatch = LEAD.exec(first);
  if (leadMatch && leadMatch[0].length < first.length) {
    lead = leadMatch[0];
    cores[0] = first.slice(lead.length);
  }
  const lastIndex = cores.length - 1;
  const last = cores[lastIndex]!;
  let trail = "";
  const trailMatch = TRAIL.exec(last);
  if (trailMatch && trailMatch[0].length < last.length) {
    trail = trailMatch[0];
    cores[lastIndex] = last.slice(0, trailMatch.index);
  }
  const prevInClause =
    prev !== undefined && !/[,.?!;:]$/u.test(trimEndChars(prev, "\"'”’)]}")) ? prev : undefined;
  const nextInClause = /[,.?!;:]/u.test(trail) ? undefined : next;
  const formatted = formatInContext(kind, cores, prevInClause, nextInClause, proseAfterNext);
  return formatted === undefined ? undefined : `${lead}${formatted}${trail}`;
}
