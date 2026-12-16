/** Quiet after speech that ends an utterance. */
export const VOICE_MODE_END_OF_UTTERANCE_MS = 1_200;
/** Listening this long without hearing anything turns voice mode off. */
export const VOICE_MODE_SILENCE_TIMEOUT_MS = 120_000;

// Levels are smoothed RMS * 4, clamped to 0..1; speech sits well above room noise.
const SPEECH_LEVEL_MIN = 0.1;
const SPEECH_LEVEL_ABOVE_NOISE = 0.06;
const NOISE_FLOOR_SMOOTHING = 0.05;
// A cough or a door is shorter than this; a growing transcript counts at once.
const SPEECH_ARM_MS = 250;

export type EndpointerSample = {
  readonly at: number;
  /** Microphone level, 0..1. */
  readonly level: number;
  /** Characters in the live transcript preview; zero when the destination streams none. */
  readonly previewLength: number;
};

export type EndpointerState = {
  readonly noiseFloor: number | null;
  readonly previewLength: number;
  /** Start of the current run of loud samples, or null while quiet. */
  readonly loudSince: number | null;
  /** The last moment speech was heard, once the person has said something. */
  readonly lastSpeechAt: number | null;
};

export const INITIAL_ENDPOINTER: EndpointerState = {
  noiseFloor: null,
  previewLength: 0,
  loudSince: null,
  lastSpeechAt: null,
};

/** Folds one microphone sample into the endpointer. */
export function advanceEndpointer(
  state: EndpointerState,
  sample: EndpointerSample,
): EndpointerState {
  const floor = state.noiseFloor ?? sample.level;
  const loud = sample.level >= Math.max(SPEECH_LEVEL_MIN, floor + SPEECH_LEVEL_ABOVE_NOISE);
  const previewGrew = sample.previewLength > state.previewLength;
  const loudSince = loud ? (state.loudSince ?? sample.at) : null;
  const speaking =
    previewGrew ||
    (loudSince !== null && (state.lastSpeechAt !== null || sample.at - loudSince >= SPEECH_ARM_MS));
  return {
    noiseFloor: loud ? floor : floor + (sample.level - floor) * NOISE_FLOOR_SMOOTHING,
    previewLength: Math.max(state.previewLength, sample.previewLength),
    loudSince,
    lastSpeechAt: speaking ? sample.at : state.lastSpeechAt,
  };
}

/** The person spoke and has been quiet long enough that the utterance is over. */
export function utteranceEnded(state: EndpointerState, now: number): boolean {
  return state.lastSpeechAt !== null && now - state.lastSpeechAt >= VOICE_MODE_END_OF_UTTERANCE_MS;
}
