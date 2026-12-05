// No imports: native code that never draws a model reads these without loading Three.js.

/** The largest model file a preview reads. */
export const MODEL_MAX_BYTES = 128 * 1024 * 1024;
/** What every workspace companion of one model may read together. */
export const MODEL_COMPANION_MAX_BYTES = 128 * 1024 * 1024;
export const MODEL_COMPANION_MAX_FILES = 64;
