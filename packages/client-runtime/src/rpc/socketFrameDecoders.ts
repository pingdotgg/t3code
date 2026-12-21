import {
  SOCKET_FRAME_CODECS,
  SOCKET_FRAME_LENGTH_BYTES,
  SOCKET_FRAME_MAX_MESSAGE_BYTES,
  type SocketFrameCodec,
  type SocketFrameDecoder,
  type SocketFrameDecoders,
} from "@t3tools/shared/socketFrameCodec";
import * as Context from "effect/Context";

/**
 * The platform's native zstd stream decoder; a client without one never offers zstd. Only
 * apps/mobile-nitro provides one. Browsers have no zstd in `DecompressionStream` and a WASM or JS
 * decoder costs more time than it saves, so web and desktop offer the deflate stream below.
 * apps/mobile offers nothing until it has this decoder and binary frames without base64.
 */
export const SocketZstdDecoder = Context.Reference<(() => SocketFrameDecoder) | undefined>(
  "@t3tools/client-runtime/rpc/SocketZstdDecoder",
  { defaultValue: () => undefined },
);

/** Hermes has no `DecompressionStream`, so the phones are zstd or nothing. */
function makeDeflateDecoder(): SocketFrameDecoder {
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const text = new TextDecoder("utf-8", { fatal: true });
  let inflated = new Uint8Array(0);

  // Browsers hand over a message's bytes in several chunks and do not say which chunk is its
  // last, so the length each message starts with says when it is whole.
  const read = async (byteLength: number) => {
    const target = new Uint8Array(byteLength);
    let offset = 0;
    while (offset < byteLength) {
      if (inflated.byteLength === 0) {
        const next = await reader.read();
        if (next.done) throw new Error("Socket frame stream ended");
        inflated = next.value;
        continue;
      }
      const taken = inflated.subarray(0, byteLength - offset);
      target.set(taken, offset);
      offset += taken.byteLength;
      inflated = inflated.subarray(taken.byteLength);
    }
    return target;
  };

  return {
    decode: async (frame) => {
      // A write settles once its output is read, so it is awaited after the reads. Its failure
      // also fails them.
      const written = writer.write(frame as Uint8Array<ArrayBuffer>);
      written.catch(() => undefined);
      const header = await read(SOCKET_FRAME_LENGTH_BYTES);
      const byteLength = new DataView(header.buffer).getUint32(0, true);
      if (byteLength > SOCKET_FRAME_MAX_MESSAGE_BYTES) {
        throw new Error(`Socket frame of ${byteLength} bytes is too large`);
      }
      const message = await read(byteLength);
      await written;
      if (inflated.byteLength > 0) throw new Error("Socket frame holds more than one message");
      return text.decode(message);
    },
    close: () => {
      reader.cancel().catch(() => undefined);
      writer.abort().catch(() => undefined);
    },
  };
}

let deflateSupported: boolean | undefined;
const supportsDeflate = (): boolean => {
  if (deflateSupported === undefined) {
    try {
      makeDeflateDecoder().close();
      deflateSupported = true;
    } catch {
      deflateSupported = false;
    }
  }
  return deflateSupported;
};

// A codec whose stream failed to decode is not offered again until the app restarts, so a broken
// decoder costs one reconnect instead of a reconnect loop.
const failedCodecs = new Set<SocketFrameCodec>();
export const hasFailedSocketFrameCodec = () => failedCodecs.size > 0;

export const markSocketFrameCodecFailed = (codec: SocketFrameCodec): void => {
  failedCodecs.add(codec);
};

/** The decoders this client can offer a server, keyed by codec. */
export function availableSocketFrameDecoders(
  zstd: (() => SocketFrameDecoder) | undefined,
): SocketFrameDecoders {
  return {
    ...(zstd !== undefined && !failedCodecs.has("zstd") ? { zstd } : {}),
    ...(!failedCodecs.has("deflate") && supportsDeflate() ? { deflate: makeDeflateDecoder } : {}),
  };
}

export const offeredSocketFrameCodecs = (
  decoders: SocketFrameDecoders,
): ReadonlyArray<SocketFrameCodec> =>
  SOCKET_FRAME_CODECS.filter((codec) => decoders[codec] !== undefined);
