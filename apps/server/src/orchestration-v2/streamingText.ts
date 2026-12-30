/**
 * Identifies one append-only text. Every payload carrying the same source holds a prefix of that
 * text, so of two such payloads the longer one extends the shorter. A rewrite gets a new source.
 */
export interface StreamingTextSource {
  // How much of the text has been sized, filled in only when a size is asked for.
  sizedLength: number;
  sizedBytes: number;
}

export const makeStreamingTextSource = (): StreamingTextSource => ({
  sizedLength: 0,
  sizedBytes: 2,
});

// Keyed by payload, so subscribers share it and neither storage nor the wire carries it.
const sources = new WeakMap<object, StreamingTextSource>();

export function setStreamingTextSource<T extends object>(
  payload: T,
  source: StreamingTextSource | undefined,
): T {
  if (source !== undefined) sources.set(payload, source);
  return payload;
}

export const streamingTextSource = (payload: object) => sources.get(payload);
