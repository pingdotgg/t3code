import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as NodeBuffer from "node:buffer";

export interface CollectedUint8StreamText {
  readonly text: string;
  readonly truncated: boolean;
  readonly bytes: number;
  readonly invalidUtf8: boolean;
}

export const decodeUtf8 = (
  bytes: Uint8Array,
): Pick<CollectedUint8StreamText, "text" | "invalidUtf8"> => ({
  text: Buffer.from(bytes).toString("utf8"),
  invalidUtf8: !NodeBuffer.isUtf8(bytes),
});

interface CollectState {
  chunks: Uint8Array[];
  readonly bytes: number;
  readonly truncated: boolean;
}

interface CollectUint8StreamInput<E> {
  readonly stream: Stream.Stream<Uint8Array, E>;
  readonly maxBytes?: number | undefined;
}

export const collectUint8StreamChunks = <E>(input: CollectUint8StreamInput<E>) => {
  const maxBytes = input.maxBytes ?? Number.POSITIVE_INFINITY;

  return input.stream.pipe(
    Stream.runFold(
      (): CollectState => ({
        chunks: [],
        bytes: 0,
        truncated: false,
      }),
      (state, chunk): CollectState => {
        // Keep draining after truncation; killing a child on Windows can invoke expensive taskkill.
        if (state.truncated || chunk.byteLength === 0) {
          return state;
        }

        const remainingBytes = maxBytes - state.bytes;
        if (remainingBytes <= 0) {
          return {
            ...state,
            truncated: true,
          };
        }

        const nextChunk =
          chunk.byteLength > remainingBytes ? chunk.slice(0, remainingBytes) : chunk;
        state.chunks.push(nextChunk);
        const bytes = state.bytes + nextChunk.byteLength;
        const truncated = chunk.byteLength > remainingBytes;

        return {
          chunks: state.chunks,
          bytes,
          truncated,
        };
      },
    ),
  );
};

// On capped streams, trim only a well-formed incomplete trailing UTF-8 prefix so valid
// multi-byte characters are not split into U+FFFD while corrupt trailing bytes still fail.
const trimTrailingIncompleteUtf8 = (bytes: Uint8Array): Uint8Array => {
  const len = bytes.byteLength;
  let start = len - 1;
  while (start >= 0 && len - start <= 3 && (bytes[start]! & 0xc0) === 0x80) {
    start -= 1;
  }
  if (start < 0) return bytes;

  const lead = bytes[start]!;
  let expected = 0;
  if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
  else return bytes;

  const trailing = len - start;
  if (trailing >= expected) return bytes;

  if (trailing >= 2) {
    const second = bytes[start + 1]!;
    if (lead === 0xe0 && second < 0xa0) return bytes;
    if (lead === 0xed && second > 0x9f) return bytes;
    if (lead === 0xf0 && second < 0x90) return bytes;
    if (lead === 0xf4 && second > 0x8f) return bytes;
  }

  return bytes.subarray(0, start);
};

export const collectUint8StreamText = <E>(
  input: CollectUint8StreamInput<E> & { readonly truncatedMarker?: string | null | undefined },
): Effect.Effect<CollectedUint8StreamText, E> =>
  collectUint8StreamChunks(input).pipe(
    Effect.map(({ chunks, bytes, truncated }) => {
      const collected = Buffer.concat(chunks, bytes);
      const decoded = decodeUtf8(truncated ? trimTrailingIncompleteUtf8(collected) : collected);
      const marker = input.truncatedMarker ?? "";
      return {
        text: truncated ? decoded.text + marker : decoded.text,
        bytes,
        truncated,
        invalidUtf8: decoded.invalidUtf8,
      };
    }),
  );
