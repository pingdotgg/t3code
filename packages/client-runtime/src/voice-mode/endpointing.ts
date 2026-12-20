import { DEFAULT_VOICE_MODE_PAUSE_MS } from "@t3tools/contracts";

/** When a microphone reports levels, an utterance ends by itself after speech and then silence. */
export const VOICE_MODE_ENDPOINTING = {
  /** On the dictation meter's 0–1 scale; quieter input never counts as speech. */
  speechLevel: 0.08,
  /** Shorter sounds, such as a click or a cough, are not speech. */
  minSpeechMs: 250,
  /** Longer than a pause to think mid-sentence. */
  endOfSpeechMs: DEFAULT_VOICE_MODE_PAUSE_MS,
} as const;

/**
 * Follows one utterance's levels, returning true once, for the level that ends it. Silence alone
 * never ends one, so capture that hears nothing keeps listening instead of sending.
 */
export function createSpeechEndpointer(
  now: () => number,
  endOfSpeechMs: number = VOICE_MODE_ENDPOINTING.endOfSpeechMs,
): (level: number) => boolean {
  const { speechLevel, minSpeechMs } = VOICE_MODE_ENDPOINTING;
  let soundStartedAt: number | null = null;
  let lastSpeechAt: number | null = null;
  let ended = false;
  return (level) => {
    if (ended) return false;
    const at = now();
    if (level >= speechLevel) {
      soundStartedAt ??= at;
      if (lastSpeechAt !== null || at - soundStartedAt >= minSpeechMs) lastSpeechAt = at;
      return false;
    }
    soundStartedAt = null;
    ended = lastSpeechAt !== null && at - lastSpeechAt >= endOfSpeechMs;
    return ended;
  };
}
