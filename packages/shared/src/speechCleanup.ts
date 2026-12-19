import {
  CASUAL_SPEECH_POST_PROCESSING_PROMPT,
  type SpeechCleanupStyle,
  type SpeechPostProcessingPromptSettings,
} from "@t3tools/contracts";

export function speechCleanupStyle(settings: {
  readonly speechCleanupStyle?: SpeechCleanupStyle;
  readonly speechRemoveFillerWords?: boolean;
}): SpeechCleanupStyle {
  return (
    settings.speechCleanupStyle ?? (settings.speechRemoveFillerWords === false ? "off" : "clean")
  );
}

export function speechCleanupPrompt(
  style: SpeechCleanupStyle,
  prompt: SpeechPostProcessingPromptSettings = { mode: "default", customInstructions: "" },
): SpeechPostProcessingPromptSettings {
  if (prompt.mode === "custom" && prompt.customInstructions.trim()) return prompt;
  return style === "casual"
    ? { mode: "custom", customInstructions: CASUAL_SPEECH_POST_PROCESSING_PROMPT }
    : prompt;
}

const languageFillers: Readonly<Record<string, string>> = {
  en: "um|ah|eh|erm",
  de: "äh|ähm",
  fr: "euh",
};

// Match whole speech tokens only. In particular, leave paths, URLs, hyphenated
// words, quoted examples and inline code alone.
const universal = "uh|uhm|umm|uhh|uhhh|ehh|ehm|ahm|hmm|hm|mmm|хм|ммм";
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const patterns = new Map<string, RegExp>();
function fillerPattern(language: string, cue: string) {
  const key = language + "\0" + cue;
  const cached = patterns.get(key);
  if (cached) return cached;
  const extra = languageFillers[language];
  const words = extra ? universal + "|" + extra : universal;
  const keep = cue ? cue.split(/\s+/).map(escapeRegex).join("\\s+") : "(?!)";
  const pattern = new RegExp(
    "(?<!\\S)(?:(" + keep + ")(?=[\\s,.!?]|$)|(?:" + words + ")[,.]?(?=\\s|$|[!?]))",
    "giu",
  );
  if (patterns.size >= 64) patterns.clear();
  patterns.set(key, pattern);
  return pattern;
}

// Restrict case changes to common English openings. An unknown first word
// could be a name, a command, or a case-sensitive identifier.
const opening =
  /^(?:a|an|the|it|this|that|there|we|you|he|she|they|can|could|would|should|will|do|does|did|is|are|let|please|hey|hello|hi|just|okay|ok|so|now|who|what|when|where|why|how|add|change|build|check|create|delete|fix|give|help|keep|make|move|open|remove|run|set|show|tell|test|try|update|use|write)(?=[ ’'!?,]|\.(?:\s|$)|$)/i;
const question =
  /^(?:(?:can|could|would|will|do|did) you|(?:who|what|when|where|why|how)(?:[’'](?:s|re|ve|d|ll)\b| (?:am|is|are|was|were|do|does|did|can|could|would|will|should|have|has|had|might|must)\b)|(?:who|what) (?!(?:i|we|you|he|she|they|it|this|that|these|those|the|a|an|my|our|your|his|her|their|its|some|any|no|all|every|each|both|few|many|most|other|such)\b)[a-z]+|what about\b|how (?:about|many|much|long|often)\b)/i;
const stutter =
  /(?<!\S)(i|we|you|he|she|they|it|the|a|an|to|could|would|let)(?:(?:,?[ \t]+|-[ \t]*)\1)+(?=\s|[,.!?](?:\s|$)|$)/gi;

export function cleanSpeechTranscript(
  text: string,
  style: SpeechCleanupStyle | undefined,
  locale?: string,
  correctionCue = "",
): string {
  if (style === "off" || !text) return text;
  return cleanSpeechFragments([text], style, locale, correctionCue)[0]!;
}

/** Timing boundaries split one utterance. Preserve indices, including empty filler-only fragments. */
export function cleanSpeechFragments(
  fragments: readonly string[],
  style: SpeechCleanupStyle | undefined,
  locale?: string,
  correctionCue = "",
): string[] {
  if (style === "off") return [...fragments];
  const language = locale?.split(/[-_]/, 1)[0]?.toLowerCase();
  const english = language === "en";
  const cue = correctionCue.trim();
  const pattern = fillerPattern(language ?? "", cue);
  function cleanPhrase(phrase: string) {
    const filtered = phrase.replace(pattern, (match, preserved: string | undefined) =>
      preserved || /^[A-Z]{2,}[,.]?$/.test(match) ? match : "",
    );
    let result = filtered;
    if (filtered !== phrase) {
      result = result
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]*([\r\n])[ \t]*/g, "$1")
        .replace(/,[ \t]*([,.!?])/g, "$1")
        .replace(/[ \t]+([,!?])/g, "$1");
      if (english) result = result.replace(/\b(I|we|you|they|the|a|an|to), (?=\w)/gi, "$1 ");
    }
    // Older clients requested filler removal only and expect the recognizer's casing.
    if (!style || !english) return result;
    if (!cue) result = result.replace(stutter, "$1");
    return result.replace(/(?<!\S)i(?=\s|[’']|[,.!?](?:\s|$)|$)/g, "I");
  }
  const joined = fragments.join(" ");
  const protectedSpans: Array<readonly [number, number]> = [];
  if (joined.includes("`") || joined.includes('"') || joined.includes("'")) {
    const spanPattern = /`[^`]*`|"(?:\\.|[^"\\])*"|(?<!\w)'(?:\\.|[^'\\])*'(?!\w)/g;
    for (const match of joined.matchAll(spanPattern)) {
      protectedSpans.push([match.index, match.index + match[0].length]);
    }
  }
  let offset = 0;
  const parts = fragments.map((text) => {
    const fragStart = offset;
    const fragEnd = fragStart + text.length;
    offset = fragEnd + 1;
    let filtered: string;
    if (protectedSpans.length === 0 || text.length === 0) {
      filtered = cleanPhrase(text);
    } else {
      let cursor = fragStart;
      const chunks: string[] = [];
      for (const [spanStart, spanEnd] of protectedSpans) {
        if (spanEnd <= fragStart) continue;
        if (spanStart >= fragEnd) break;
        const keepStart = Math.max(spanStart, fragStart);
        const keepEnd = Math.min(spanEnd, fragEnd);
        if (keepStart > cursor) {
          chunks.push(cleanPhrase(text.slice(cursor - fragStart, keepStart - fragStart)));
        }
        chunks.push(text.slice(keepStart - fragStart, keepEnd - fragStart));
        cursor = keepEnd;
      }
      if (cursor < fragEnd) {
        chunks.push(cleanPhrase(text.slice(cursor - fragStart)));
      }
      filtered = chunks.join("");
    }
    const result = filtered.trim();
    return filtered === text ? result : result.replace(/^[, ]+|[, ]+$/g, "");
  });
  if (!style || !english) return parts;
  const start = parts.findIndex(Boolean);
  if (start === -1) return parts;
  const end = parts.findLastIndex(Boolean);
  if (!cue) {
    parts[start] = parts[start]!.replace(
      /^(can)(?:,?[ \t]+can)+(?=[ \t]+(?:i|we|you|he|she|they|it)\b)/i,
      "$1",
    );
  }
  const result = parts.filter(Boolean).join(" ");
  const first = opening.exec(result)?.[0];
  if (style === "casual") {
    if (result.length > 120 || /[.!?]\s|[\r\n]/.test(result)) return parts;
    if (first && first !== "Will" && /^[A-Z][a-z]*$/.test(first))
      parts[start] = first.toLowerCase() + parts[start]!.slice(first.length);
    if (!/(?:\b[A-Za-z]\.){2,}$/.test(result))
      parts[end] = parts[end]!.replace(/(?<=[^\s.])\.$/, "");
    return parts;
  }
  if (first && /^[a-z]+$/.test(first))
    parts[start] = first[0]!.toUpperCase() + parts[start]!.slice(1);
  if ((first || result.startsWith("I ")) && / [a-z]+$/.test(result) && !result.includes("\n"))
    parts[end] += question.test(result) ? "?" : ".";
  return parts;
}
