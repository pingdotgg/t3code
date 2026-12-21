/**
 * A dictation's place in a draft or a waiting message: the composer shows it as a chip, and its
 * words take its place once they are transcribed. Markers never leave the phone; whatever sends
 * text fills them or takes them out first.
 */
const SCHEME = "t3-voice://";
const MARKER_PATTERN = /\[([^[\]\n]*)\]\(t3-voice:\/\/([\w-]+)\)/gu;
/** A few words in the chip; the rest of what was heard waits for the transcript. */
const LABEL_MAX_CHARACTERS = 40;
const NO_IDS: ReadonlySet<string> = new Set();

export const VOICE_MARKER_ICON = "🎙";

export type VoiceMarkerRange = {
  readonly id: string;
  /** The icon and the words heard so far, as the chip shows them. */
  readonly label: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
};

export function voiceMarker(id: string, previewText?: string): string {
  // Brackets and line breaks would end the marker early.
  const words = (previewText ?? "")
    .replace(/[[\]()\n]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const characters = Array.from(words);
  const shown =
    characters.length > LABEL_MAX_CHARACTERS
      ? `${characters.slice(0, LABEL_MAX_CHARACTERS).join("").trimEnd()}…`
      : words;
  return `[${shown ? `${VOICE_MARKER_ICON} ${shown}` : VOICE_MARKER_ICON}](${SCHEME}${id})`;
}

export function collectVoiceMarkers(text: string): ReadonlyArray<VoiceMarkerRange> {
  if (!text.includes(SCHEME)) return [];
  return Array.from(text.matchAll(MARKER_PATTERN), (match) => ({
    id: match[2]!,
    label: match[1]!,
    source: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export const hasVoiceMarker = (text: string, id: string) =>
  collectVoiceMarkers(text).some((marker) => marker.id === id);

/** Joins the text around a marker that goes without words, as if it had never been there. */
function joinAround(before: string, after: string): string {
  const left = before.replace(/[ \t]+$/u, "");
  const right = after.replace(/^[ \t]+/u, "");
  if (!left) return right.replace(/^\n+/u, "");
  if (!right) return left.replace(/\n+$/u, "");
  const leftBreaks = /\n*$/u.exec(left)![0].length;
  const rightBreaks = /^\n*/u.exec(right)![0].length;
  const head = left.slice(0, left.length - leftBreaks);
  const tail = right.slice(rightBreaks);
  const breaks = Math.min(2, Math.max(leftBreaks, rightBreaks));
  if (breaks > 0) return `${head}${"\n".repeat(breaks)}${tail}`;
  return /^[.,!?;:)\]}]/u.test(tail) || /[([{]$/u.test(head) ? `${head}${tail}` : `${head} ${tail}`;
}

export type VoiceMarkerFill = {
  readonly text: string;
  /** Where the marker began, and how the text after it moved. */
  readonly start: number;
  readonly end: number;
  readonly shift: number;
};

/** The words in place of the recording's marker; null when the text has none for it. */
export function fillVoiceMarker(text: string, id: string, words: string): VoiceMarkerFill | null {
  const marker = collectVoiceMarkers(text).find((candidate) => candidate.id === id);
  if (!marker) return null;
  const trimmed = words.trim();
  const before = text.slice(0, marker.start);
  const after = text.slice(marker.end);
  const filled = trimmed ? `${before}${trimmed}${after}` : joinAround(before, after);
  return {
    text: filled,
    start: marker.start,
    end: marker.end,
    shift: filled.length - text.length,
  };
}

/** Takes out every marker but those of `keep`. */
export function removeVoiceMarkers(text: string, keep: ReadonlySet<string> = NO_IDS): string {
  let result = text;
  for (const marker of [...collectVoiceMarkers(text)].reverse()) {
    if (keep.has(marker.id)) continue;
    result = joinAround(result.slice(0, marker.start), result.slice(marker.end));
  }
  return result;
}

/**
 * The text with markers for exactly these recordings: others go, and one the text lacks (the
 * recording that sent it, say) follows at the end, in the order given.
 */
export function withVoiceMarkers(
  text: string,
  ids: ReadonlyArray<string>,
  previewOf: (id: string) => string | undefined,
): string {
  const kept = removeVoiceMarkers(text, new Set(ids)).trim();
  const missing = ids
    .filter((id) => !hasVoiceMarker(kept, id))
    .map((id) => voiceMarker(id, previewOf(id)));
  return [kept, ...missing].filter(Boolean).join("\n\n");
}

/**
 * Each recording's words in place of its marker, or after the text when it has none, in the
 * order given; markers of other recordings go.
 */
export function composeVoiceText(
  text: string,
  parts: ReadonlyArray<readonly [id: string, words: string]>,
): string {
  let result = text;
  const appended: Array<string> = [];
  for (const [id, words] of parts) {
    const filled = fillVoiceMarker(result, id, words);
    if (filled) result = filled.text;
    else if (words.trim()) appended.push(words.trim());
  }
  return [removeVoiceMarkers(result).trim(), ...appended].filter(Boolean).join("\n\n");
}

/** A waiting message as the chat shows it: each marker as its icon and the words heard so far. */
export function voiceMarkersForDisplay(text: string): string {
  let result = text;
  for (const marker of [...collectVoiceMarkers(text)].reverse()) {
    const label = marker.label === VOICE_MARKER_ICON ? `${VOICE_MARKER_ICON} …` : marker.label;
    result = `${result.slice(0, marker.start)}${label}${result.slice(marker.end)}`;
  }
  return result;
}
