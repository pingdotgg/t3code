/**
 * The bars a sent voice message shows in its bubble. The audio is not kept, so the shape is
 * decorative: drawn from the message id (the same message always looks the same) and as long as
 * the transcript suggests, within a range that fits every bubble.
 */
export const VOICE_MESSAGE_MIN_BARS = 16;
export const VOICE_MESSAGE_MAX_BARS = 34;

/** Roughly how many words one bar stands for; a short note gets a short strip. */
const WORDS_PER_BAR = 2.5;
/** Quietest bar, so the strip never shows gaps. */
const FLOOR = 0.18;

export function voiceMessageBarCount(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.round(
    Math.min(VOICE_MESSAGE_MAX_BARS, Math.max(VOICE_MESSAGE_MIN_BARS, words / WORDS_PER_BAR)),
  );
}

/** Levels between FLOOR and 1, one per bar: speech-like bursts that fade in and out. */
export function voiceMessageLevels(seed: string, count: number): ReadonlyArray<number> {
  const next = mulberry32(hashString(seed));
  const levels: number[] = [];
  let level = 0.5;
  for (let index = 0; index < count; index += 1) {
    // A random walk with the odd jump reads as syllables rather than noise.
    level = next() < 0.22 ? next() : level * 0.55 + next() * 0.45;
    const edge = Math.min(1, (index + 1) / 3, (count - index) / 3);
    levels.push(FLOOR + (1 - FLOOR) * level * edge);
  }
  return levels;
}

function hashString(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}
