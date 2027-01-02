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
  pl: ["yyy", "yyyy", "eee", "eeee"],
};

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const WORD_CHARACTER = "[\\p{L}\\p{M}\\p{N}_]";
const COMMA = ",，،、､";
const SPACE = "[^\\S\\r\\n]";
const AFTER_WORD = /(?<=[\p{L}\p{M}\p{N}\p{Sc}\p{So}_%#](?:[\p{Pe}\p{Pf}"'“‘«]*|\s»(?=[\s,])))/uy;
const AFTER_SENTENCE = /(?<=(?:^|[\r\n]|[\p{Sentence_Terminal}…][\p{Pe}\p{Pf}"'“‘«\s]*))/uy;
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
    const cue = `(?:${cuePattern || "(?!)"})(?!${WORD_CHARACTER})`;
    // A filler inside hmm.ai, hmm@example.com, x-uh or src/hmm is part of that name.
    const word = `(?!${cue})(?:${words.map(escapeRegex).join("|")})`;
    // A stuttered um-um goes as one filler, while uh-uh means no.
    const filler = `(?!uh-uh(?!${WORD_CHARACTER}))${word}(?:-${word})*(?![-.@/\\\\]?${WORD_CHARACTER})`;
    const notCue = `(?!(?<!${WORD_CHARACTER})${cue})`;
    const comma = `${notCue}[${COMMA}]`;
    // An ASCII mark glued to what follows starts the next token: !important, :root, !=, :).
    const nextToken = `(?![!?:;]+\\.*[^\\s${COMMA}\\p{Terminal_Punctuation}\\p{Pe}\\p{Pf}"'“‘«…\\u2013\\u2014]|[:;]\\))`;
    // One full stop, or several marks such as "?!" and "...". French puts a space before "?".
    const ending = `(?:${SPACE}+(?!\\.))?(?:${notCue}${nextToken}(?![${COMMA}])[\\p{Terminal_Punctuation}…])+`;
    pattern = new RegExp(
      `(?<!${WORD_CHARACTER})(${cue})|(?<!${SPACE})((?:${SPACE}*${comma}){0,3}${SPACE}*)(?<!${WORD_CHARACTER}-?|[@/\\\\])${filler}(?:(?:${comma}|${SPACE})+${filler})*(?:${comma})?(${ending}|\\s*$)?`,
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
  const filtered = text.replace(
    pattern,
    (match, cue: string | undefined, separator: string, ending = "", at: number) => {
      if (cue) return cue;
      if (!ending && at + match.length < text.length) return separator;
      AFTER_WORD.lastIndex = AFTER_SENTENCE.lastIndex = at;
      const afterWord = AFTER_WORD.test(text);
      // The period before a comma ends an abbreviation (etc., uh?), not the sentence.
      const afterComma = /\S/.test(separator);
      const ownsEnding =
        !afterComma && AFTER_SENTENCE.test(text)
          ? !/…|\.\./.test(ending)
          : /^[.。．｡।۔]$/.test(ending);
      if (!afterWord && ownsEnding) return "";
      return afterWord || afterComma ? ending : separator + ending;
    },
  );
  return filtered
    .replace(/[^\S\r\n]{2,}/g, " ")
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, "$1")
    .trim();
}
