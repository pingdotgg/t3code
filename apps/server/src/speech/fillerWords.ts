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

// Polish pauses must stand alone. A period can also be part of a name such as eee.pl.
function removePolishHesitations(text: string, cuePattern: string | undefined) {
  const pause = /(?<=^|[\s,])(?:y{3,4}|e{3,4})(?=[\s,]|$|[.?!…;:](?![\p{L}\p{N}_])),?/giu;
  const pattern = cuePattern
    ? new RegExp(`(?<![\\p{L}\\p{N}_])(${cuePattern})(?![\\p{L}\\p{N}_])|${pause.source}`, "giu")
    : pause;
  const ending = /[^\S\r\n]*([.?!…;:]+|$)/uy;
  let result = "";
  let cursor = 0;
  let cueEnd = 0;
  for (const match of text.matchAll(pattern)) {
    result += text.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    if (match[1]) {
      result += match[1];
      cueEnd = result.length;
      continue;
    }
    ending.lastIndex = cursor;
    const suffix = ending.exec(text);
    if (!suffix) continue;

    let end = result.length;
    while (end > cueEnd && /[^\S\r\n]/u.test(result.charAt(end - 1))) end--;
    if (end > cueEnd && result[end - 1] === ",") end--;
    result = result.slice(0, end);
    if (result && !/[.?!…;:\r\n]$/u.test(result)) result += suffix[1];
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
  const words = [
    ...UNIVERSAL_FILLER_WORDS,
    ...(baseLanguage ? (LANGUAGE_FILLER_WORDS[baseLanguage] ?? []) : []),
  ];
  const cuePattern = correctionCue?.trim().split(/\s+/).map(escapeRegex).join("\\s+");
  if (baseLanguage === "pl") text = removePolishHesitations(text, cuePattern);
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:(${cuePattern || "(?!)"})(?![\\p{L}\\p{N}_])|(?:${words.map(escapeRegex).join("|")})(?![\\p{L}\\p{N}_])[,.]?)`,
    "giu",
  );
  const filtered = text.replace(pattern, (_match, cue: string | undefined) => cue ?? "");
  return filtered
    .replace(/[^\S\r\n]{2,}/g, " ")
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, "$1")
    .trim();
}
