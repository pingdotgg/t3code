const UNIVERSAL_FILLER_WORDS = [
  "uh",
  "uhm",
  "umm",
  "uhh",
  "uhhh",
  "ehh",
  "ehm",
  "ahm",
  "hmm",
  "hm",
  "mmm",
  "хм",
  "ммм",
] as const;

const LANGUAGE_FILLER_WORDS: Readonly<Record<string, readonly string[]>> = {
  en: ["um", "ah", "eh"],
  de: ["äh", "ähm"],
  fr: ["euh"],
};

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const WORD_CHARACTER = "[\\p{L}\\p{M}\\p{N}_]";
// Polish pauses must stand alone. A period can also be part of a name such as eee.pl.
const POLISH_PAUSE = `(?<=^|[\\s,])(?:y{3,4}|e{3,4})(?=[\\s,]|$|[.?!…;:](?!${WORD_CHARACTER}))`;
const FILLER_REGEX_CACHE_MAX = 64;
const fillerRegexCache = new Map<string, RegExp>();

function getFillerPattern(baseLanguage: string | undefined, cuePattern: string | undefined) {
  const key = `${baseLanguage ?? ""}\0${cuePattern ?? ""}`;
  let pattern = fillerRegexCache.get(key);
  if (!pattern) {
    const words = [
      ...UNIVERSAL_FILLER_WORDS,
      ...(baseLanguage ? (LANGUAGE_FILLER_WORDS[baseLanguage] ?? []) : []),
    ];
    const fillers = `(?:${words.map(escapeRegex).join("|")})(?!${WORD_CHARACTER})`;
    const removable =
      baseLanguage === "pl" ? `(?:${fillers}|${POLISH_PAUSE}),?` : `${fillers}[,.]?`;
    pattern = new RegExp(
      `(?<!${WORD_CHARACTER})(?:(${cuePattern || "(?!)"})(?!${WORD_CHARACTER})|${removable})`,
      "giu",
    );
    if (fillerRegexCache.size >= FILLER_REGEX_CACHE_MAX) fillerRegexCache.clear();
    fillerRegexCache.set(key, pattern);
  }
  pattern.lastIndex = 0;
  return pattern;
}

function removePolishHesitations(text: string, pattern: RegExp) {
  const ending = /[^\S\r\n]*([.?!…;:]+|$)/uy;
  let result = "";
  let cursor = 0;
  let cueEnd = 0;
  let next = pattern.exec(text);
  while (next) {
    const match = next;
    next = pattern.exec(text);
    result += text.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    if (match[1]) {
      result += match[1];
      cueEnd = result.length;
      continue;
    }
    ending.lastIndex = cursor;
    const suffix = ending.exec(text);
    if (!suffix || (next && next.index < ending.lastIndex)) continue;

    let end = result.length;
    while (end > cueEnd && /[^\S\r\n]/u.test(result.charAt(end - 1))) end--;
    const afterComma = end > cueEnd && result[end - 1] === ",";
    result = result.slice(0, afterComma ? end - 1 : end);
    const punctuation = suffix[1]!;
    // A period before a comma ends an abbreviation (itp., yyy?), not the sentence.
    const afterAbbreviation = afterComma && result.endsWith(".") && !punctuation.startsWith(".");
    if (result && (afterAbbreviation || !/[,.?!…;:\r\n]$/u.test(result))) result += punctuation;
    cursor = ending.lastIndex;
  }
  return result + text.slice(cursor);
}

export function removeSpeechFillerWords(
  text: string,
  language?: string,
  correctionCue?: string,
): string {
  const baseLanguage = language?.split(/[-_]/, 1)[0]?.toLowerCase();
  const cuePattern = correctionCue?.trim().split(/\s+/).map(escapeRegex).join("\\s+");
  const pattern = getFillerPattern(baseLanguage, cuePattern);
  const filtered =
    baseLanguage === "pl"
      ? removePolishHesitations(text, pattern)
      : text.replace(pattern, (_match, cue: string | undefined) => cue ?? "");
  return filtered
    .replace(/[^\S\r\n]{2,}/g, " ")
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, "$1")
    .trim();
}
