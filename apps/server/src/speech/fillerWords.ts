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
      `(?<!${WORD_CHARACTER})(?:(${cuePattern || "(?!)"})(?!${WORD_CHARACTER})|(?:${words.map(escapeRegex).join("|")})(?!${WORD_CHARACTER}),?)`,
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
  const ending = /[^\S\r\n]*(?:[.?!…;:](?![\p{L}\p{M}\p{N}_])|$)/uy;
  let filtered = "";
  let before = "";
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const cue = match[1];
    if (cue) {
      // A comma inside the cue is never a removable filler separator.
      if (cue.endsWith(",")) {
        const end = match.index + cue.length;
        filtered += before + text.slice(cursor, end);
        before = "";
        cursor = end;
      }
      continue;
    }

    // Keep the text before a run of fillers pending until we know what follows it.
    const gap = text.slice(cursor, match.index);
    if (/\S|[\r\n]/.test(gap)) {
      filtered += before;
      before = gap;
    }
    cursor = match.index + match[0].length;
    ending.lastIndex = cursor;
    if (!ending.test(text)) continue;

    const separator = /(?<=[^\s.?!…;:]),?[^\S\r\n]*$/u.exec(before);
    if (separator) {
      before = before.slice(0, separator.index);
    } else if (text[cursor] === "." && text[cursor + 1] !== ".") {
      // A sentence made entirely of fillers takes its period with it.
      cursor++;
      filtered += before;
      before = "";
    }
  }
  filtered += before + text.slice(cursor);
  return filtered
    .replace(/[^\S\r\n]{2,}/g, " ")
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, "$1")
    .trim();
}
