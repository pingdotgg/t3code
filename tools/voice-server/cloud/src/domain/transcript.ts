import type { Segment } from "./recognition.ts";
import type { Vocabulary } from "./vocabulary.ts";

/*
 * The quality gates and clean-up a host's voice service runs on every transcript
 * (tools/voice-server/src/adapters.ts, worker.ts, vocabulary.ts), for recordings phones send here
 * directly. Kept in step with those by hand: the host runs Node, this runs on Workers, and the two
 * packages share no code.
 */

/** Thresholds from real recordings: a muffled or distant mic sat below both, clear speech above. */
const UNCLEAR_MEAN_LOGPROB = -0.5;
const UNCLEAR_WORST_SEGMENT_LOGPROB = -0.9;

/** Whisper always writes something; this catches the words it was guessing. */
export function soundsUnclear(segments: ReadonlyArray<Segment>): boolean {
  const scored = segments.flatMap(({ start, end, avg_logprob }) =>
    avg_logprob === undefined ? [] : [{ seconds: end - start, logprob: avg_logprob }],
  );
  const seconds = scored.reduce((sum, segment) => sum + segment.seconds, 0);
  if (seconds <= 0) return false;
  const mean =
    scored.reduce((sum, segment) => sum + segment.logprob * segment.seconds, 0) / seconds;
  const worst = Math.min(...scored.map((segment) => segment.logprob));
  return mean < UNCLEAR_MEAN_LOGPROB && worst < UNCLEAR_WORST_SEGMENT_LOGPROB;
}

/** Whisper labels silence and noise, as in "* Musik *"; only a text of nothing else is empty. */
const ONLY_NOISE_MARKERS = /^(?:\s*(?:\*[^*]*\*|\[[^\]]*\]|\([^)]*\)))+\s*$/;

/** Segments keep their own leading space and may split a word, so lines join without one. */
const singleLine = (text: string) =>
  text
    .split(/[\r\n]+/)
    .join("")
    .trim();

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole words only: "Pidor" becomes "Pidohr", also in "Pidor-App", but no word contains it. */
export function applyCorrections(text: string, corrections: Vocabulary["corrections"]): string {
  const rightSpelling = new Map(
    Object.entries(corrections).flatMap(([right, heard]) =>
      heard.map((variant) => [variant.toLowerCase(), right] as const),
    ),
  );
  if (rightSpelling.size === 0) return text;
  const variants = [...rightSpelling.keys()]
    .toSorted((a, b) => b.length - a.length)
    .map(escapeRegExp);
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${variants.join("|")})(?![\\p{L}\\p{N}])`,
    "giu",
  );
  return text.replace(pattern, (match) => rightSpelling.get(match.toLowerCase()) ?? match);
}

/** The words as the phone gets them, before the unclear check. */
export function cleanTranscript(text: string, corrections: Vocabulary["corrections"]): string {
  const line = singleLine(text);
  return ONLY_NOISE_MARKERS.test(line) ? "" : applyCorrections(line, corrections);
}

export type FinishedTranscript =
  | { readonly kind: "words"; readonly text: string }
  /** Kept back until the user retries: the same audio would come out the same way. */
  | { readonly kind: "unclear"; readonly text: string };

export function finishTranscript(
  recognition: { readonly text: string; readonly segments: ReadonlyArray<Segment> },
  corrections: Vocabulary["corrections"],
  acceptUnclear: boolean,
): FinishedTranscript {
  const text = cleanTranscript(recognition.text, corrections);
  if (text && !acceptUnclear && soundsUnclear(recognition.segments)) {
    return { kind: "unclear", text };
  }
  return { kind: "words", text };
}
