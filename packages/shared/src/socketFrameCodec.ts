import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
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
  options?: { readonly onDecodeError?: (codec: SocketFrameCodec) => void },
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
              out.push(await decoder.decode(frame));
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

      // A decoder handed a frame that ends short of its message waits for bytes no later frame
      // can bring, so a decode has to be interruptible or the socket could never be closed. The
      // interrupt drops frames already taken off the socket, which ends the stream like any other
      // lost frame, and the codec is not offered again in case it was the one that stalled.
      const stopDecoding = Effect.sync(() => {
        failure = readFailure("Socket frame decode interrupted");
        const stopped = active;
        active = null;
        if (stopped === null) return;
        options?.onDecodeError?.(stopped.codec);
        stopped.decoder.close();
      });
      const pullDecoded = Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() =>
          failure === undefined ? restore(reader.pull) : Effect.fail(failure),
        ).pipe(
          Effect.filterOrElse(isPlainText, (frames) =>
            restore(
              Effect.tryPromise({
                try: () => decodeBatch(frames),
                catch: (cause) => {
                  failure = readFailure("Socket frame decode failed", cause);
                  return failure;
                },
              }),
            ).pipe(Effect.onInterrupt(() => stopDecoding)),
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
