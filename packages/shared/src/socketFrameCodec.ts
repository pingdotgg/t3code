import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

// Old clients omit it; old servers ignore it. The value lists the stream codecs the client can
// decode, comma separated, and the server picks at most one.
export const SOCKET_FRAME_CODECS_QUERY_PARAM = "frameCodecs";

/**
 * Both codecs carry the same byte stream, compressed in one context for the life of the socket:
 * each message is its UTF-8 length as a 4-byte little-endian integer, then its bytes. The server
 * flushes after every message, so one binary frame always decodes to exactly one message.
 *
 * `zstd`: a single zstd frame. `deflate`: a single raw deflate stream, sync-flushed.
 */
export const SOCKET_FRAME_CODECS = ["zstd", "deflate"] as const;
export type SocketFrameCodec = (typeof SOCKET_FRAME_CODECS)[number];
export const SOCKET_FRAME_LENGTH_BYTES = 4;
// Decoders refuse a longer message before allocating for it.
export const SOCKET_FRAME_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

// A zstd decoder must accept a window this large. The server's window is smaller (see its
// encoder) and can grow to this without a new native build on the phones.
export const SOCKET_ZSTD_WINDOW_LOG_MAX = 23;

// No JSON message and no frame part starts with a unit separator. A server that picked a codec
// sends this once, as text, before its first binary frame; every later frame is binary.
const CODEC_ACCEPTED_PREFIX = "\u001f";

export const socketFrameCodecAccepted = (codec: SocketFrameCodec): string =>
  CODEC_ACCEPTED_PREFIX + codec;

export const isSocketFrameCodecAccepted = (frame: string): boolean =>
  frame.startsWith(CODEC_ACCEPTED_PREFIX);

const isSocketFrameCodec = (value: string): value is SocketFrameCodec =>
  (SOCKET_FRAME_CODECS as ReadonlyArray<string>).includes(value);

export function parseSocketFrameCodecs(
  value: string | null | undefined,
): ReadonlyArray<SocketFrameCodec> {
  if (value === null || value === undefined) return [];
  return Arr.dedupe(value.split(",").filter(isSocketFrameCodec));
}

/** One per socket. Frames arrive in wire order; each decodes to the whole text of one message. */
export interface SocketFrameDecoder {
  readonly decode: (frame: Uint8Array) => string | Promise<string>;
  readonly close: () => void;
}

export type SocketFrameDecoders = {
  readonly [Codec in SocketFrameCodec]?: () => SocketFrameDecoder;
};

const readFailure = (message: string, cause?: unknown) =>
  new Socket.SocketError({
    reason: new Socket.SocketReadError({ cause: new Error(message, { cause }) }),
  });

/**
 * Client side: turns the binary frames of an accepted codec back into text frames. A server that
 * ignored the offer sends text only, which passes through.
 */
export function decodeSocketFrames(
  socket: Socket.Socket,
  decoders: SocketFrameDecoders,
  options?: {
    readonly onDecodeError?: (codec: SocketFrameCodec) => void;
    readonly onDecoded?: (codec: SocketFrameCodec, bytes: number, message: string) => void;
  },
): Socket.Socket {
  return Socket.make({
    reader: Effect.gen(function* () {
      const reader = yield* socket.reader;
      let active: {
        readonly codec: SocketFrameCodec;
        readonly decoder: SocketFrameDecoder;
      } | null = null;
      // A stream that lost a frame cannot resume, so the first failure is final.
      let failure: Socket.SocketError | undefined;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          active?.decoder.close();
          active = null;
        }),
      );

      // A decoder that cannot start counts as one that failed, so its codec is not offered again.
      const accept = (name: string) => {
        const make = isSocketFrameCodec(name) ? decoders[name] : undefined;
        if (active !== null || make === undefined || !isSocketFrameCodec(name)) {
          throw new Error(`Unexpected socket frame codec: ${name}`);
        }
        try {
          active = { codec: name, decoder: make() };
        } catch (cause) {
          options?.onDecodeError?.(name);
          throw cause;
        }
      };

      const decodeBatch = async (frames: ReadonlyArray<string | Uint8Array>) => {
        const out: Array<string | Uint8Array> = [];
        for (const frame of frames) {
          if (typeof frame !== "string") {
            if (active === null) throw new Error("Binary socket frame without a codec");
            const { codec, decoder } = active;
            try {
              const message = await decoder.decode(frame);
              options?.onDecoded?.(codec, frame.byteLength, message);
              out.push(message);
            } catch (cause) {
              options?.onDecodeError?.(codec);
              throw cause;
            }
          } else if (isSocketFrameCodecAccepted(frame)) {
            accept(frame.slice(CODEC_ACCEPTED_PREFIX.length));
          } else {
            out.push(frame);
          }
        }
        return out as ReadonlyArray<string | Uint8Array>;
      };

      // Text from a server that did not accept has nothing to decode and nothing to copy.
      const isPlainText = (frames: ReadonlyArray<string | Uint8Array>) =>
        active === null &&
        frames.every((frame) => typeof frame === "string" && !isSocketFrameCodecAccepted(frame));

      // Frames taken off the socket are decoded before an interrupt lands: a pull either leaves
      // them unread or returns them, as the socket's own pull does.
      const pullDecoded = Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() =>
          failure === undefined ? restore(reader.pull) : Effect.fail(failure),
        ).pipe(
          Effect.filterOrElse(isPlainText, (frames) =>
            Effect.tryPromise({
              try: () => decodeBatch(frames),
              catch: (cause) => {
                failure = readFailure("Socket frame decode failed", cause);
                return failure;
              },
            }),
          ),
        ),
      );
      // The accepted notice alone decodes to nothing, and a pull returns at least a frame.
      const pull: typeof reader.pull = pullDecoded.pipe(
        Effect.filterOrElse(Arr.isReadonlyArrayNonEmpty, () => pull),
      );

      return { upgrade: reader.upgrade, pull };
    }),
    writer: socket.writer,
  });
}

export const SOCKET_UPLOAD_QUERY_PARAM = "frameUploads";
export const SOCKET_UPLOAD_MAX_BYTES = 64 * 1024;
// One KiB captures repeated RPC envelopes and subscription options without retaining large bodies.
export function makeUploadDictionary() {
  const buffer = new Uint8Array(1024);
  let used = 0;
  return {
    get bytes() {
      return buffer.subarray(buffer.length - used);
    },
    append(bytes: Uint8Array) {
      const tail = bytes.subarray(-buffer.length);
      buffer.copyWithin(0, tail.length);
      buffer.set(tail, buffer.length - tail.length);
      used = Math.min(buffer.length, used + tail.length);
    },
  };
}

export const loadUploadDeflate = Effect.promise(() =>
  import("fflate").then(
    ({ deflateSync }) => deflateSync,
    () => undefined,
  ),
);

/**
 * Browsers cannot sync-flush CompressionStream. Each binary request is instead a complete
 * raw deflate block with the tail of earlier compressed requests as its dictionary.
 * Plain messages never advance it, including requests too big for synchronous compression.
 */
export function encodeSocketUploads(
  socket: Socket.Socket,
  deflate: typeof import("fflate").deflateSync,
  enabled: () => boolean,
  onCompressed?: (raw: number, compressed: number) => void,
): Socket.Socket {
  const text = new TextEncoder();
  const dictionary = makeUploadDictionary();
  // Cancellation is safe while queued. Once encoding advances the dictionary, finish sending
  // the entire batch before another writer can use those bytes as history.
  const ordered = Semaphore.makeUnsafe(1);
  const send = (write: () => Effect.Effect<void, Socket.SocketError>) =>
    ordered.withPermits(1)(Effect.uninterruptible(Effect.suspend(write)));
  const encode = (chunk: string | Uint8Array) => {
    if (typeof chunk !== "string" || chunk.length > SOCKET_UPLOAD_MAX_BYTES) return chunk;
    const bytes = text.encode(chunk);
    if (bytes.byteLength > SOCKET_UPLOAD_MAX_BYTES) return chunk;
    const compressed = deflate(bytes, { level: 1, mem: 3, dictionary: dictionary.bytes });
    if (compressed.byteLength >= bytes.byteLength) return chunk;
    dictionary.append(bytes);
    onCompressed?.(bytes.byteLength, compressed.byteLength);
    return compressed;
  };
  return Socket.make({
    reader: socket.reader,
    writer: Effect.map(socket.writer, (writer) => ({
      write: (chunk) =>
        Effect.suspend(() =>
          enabled()
            ? send(() => writer.write(Socket.isCloseEvent(chunk) ? chunk : encode(chunk)))
            : writer.write(chunk),
        ),
      writeAll: (chunks) =>
        Effect.suspend(() =>
          enabled()
            ? send(() => writer.writeAll(Arr.map(chunks, encode)))
            : writer.writeAll(chunks),
        ),
    })),
  });
}
