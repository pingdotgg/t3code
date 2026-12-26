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
    pattern = new RegExp(
      `(?<!${WORD_CHARACTER})(?:(${cuePattern || "(?!)"})(?!${WORD_CHARACTER})|(?:${words.map(escapeRegex).join("|")})(?!${WORD_CHARACTER})[,.]?)`,
      "giu",
    );
    if (fillerRegexCache.size >= FILLER_REGEX_CACHE_MAX) fillerRegexCache.clear();
    fillerRegexCache.set(key, pattern);
  }
  pattern.lastIndex = 0;
  return pattern;
}

export function removeSpeechFillerWords(
  text: string,
  language?: string,
  correctionCue?: string,
): string {
  const baseLanguage = language?.split(/[-_]/, 1)[0]?.toLowerCase();
  const cuePattern = correctionCue?.trim().split(/\s+/).map(escapeRegex).join("\\s+");
  const pattern = getFillerPattern(baseLanguage, cuePattern);
  // A filler that opened a sentence hands its capital to the next word.
  const filtered = text.replace(pattern, (match, cue: string | undefined, at: number) => {
    if (cue !== undefined) return cue;
    const opens = /^\p{Lu}/u.test(match) && /(?:^|[.!?])\s*$/.test(text.slice(0, at));
    return opens ? "\0" : "";
  });
  return filtered
    .replace(
      /\0([\s\0]*)(\p{Ll}(?=[\p{Ll}'’]*(?![\p{L}\p{N}_])))?/gu,
      (_match, gap: string, letter = "") => gap.replaceAll("\0", "") + letter.toUpperCase(),
    )
    .replace(/[^\S\r\n]{2,}/g, " ")
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, "$1")
    .trim();
}

/** Recognizers sometimes write the English pronoun "I" in lower case; "i.e." and "i7" are not it. */
export const capitalizePronoun = (text: string) =>
  text.replace(/(?<![\p{L}\p{N}_.'’/-])i(?=(?:['’](?:m|d|ll|ve))?[,.!?;:]?(?:\s|$))/gu, "I");
