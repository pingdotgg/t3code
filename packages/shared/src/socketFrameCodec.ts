import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

// Lists the codecs a client can decode, comma separated. Old clients omit it; old servers ignore it.
export const SOCKET_FRAME_CODECS_QUERY_PARAM = "frameCodecs";
/** One zstd frame for the life of the socket, flushed after every message. */
export const SOCKET_ZSTD_CODEC = "zstd";

// A server that picked the codec sends this once, as text, and only binary frames after it.
// No JSON message and no frame part starts with a unit separator.
export const SOCKET_ZSTD_ACCEPTED = `\u001f${SOCKET_ZSTD_CODEC}`;

export const offersSocketZstd = (codecs: string | null | undefined): boolean =>
  codecs?.split(",").includes(SOCKET_ZSTD_CODEC) ?? false;

/** One per socket. Frames arrive in wire order, and each decodes to the text of one message. */
export interface SocketFrameDecoder {
  readonly decode: (frame: Uint8Array) => string;
  readonly close: () => void;
}
/** A platform that loads its decoder can still be loading it when a server accepts. */
export type OpenSocketFrameDecoder = () => SocketFrameDecoder | Promise<SocketFrameDecoder>;

type Frames = Arr.NonEmptyReadonlyArray<string | Uint8Array>;

/**
 * Client side: turns the binary frames of an accepted codec back into text. A server that ignored
 * the offer sends text only, which passes through.
 */
export function decodeSocketFrames(
  socket: Socket.Socket,
  open: OpenSocketFrameDecoder,
  onDecoderFailed: () => void,
): Socket.Socket {
  return Socket.make({
    reader: Effect.gen(function* () {
      const reader = yield* socket.reader;
      let decoder: SocketFrameDecoder | undefined;
      let closed = false;
      // A stream that lost a frame cannot resume, so the first failure is final.
      let failure: Socket.SocketError | undefined;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed = true;
          decoder?.close();
        }),
      );

      const fail = (cause: unknown) => {
        onDecoderFailed();
        failure = new Socket.SocketError({
          reason: new Socket.SocketReadError({
            cause: new Error("Socket frame decode failed", { cause }),
          }),
        });
        return failure;
      };
      const openDecoder = Effect.tryPromise({
        try: async () => {
          const opened = await open();
          if (closed) opened.close();
          else decoder = opened;
        },
        catch: fail,
      });
      const decode = (frames: Frames) =>
        Effect.try({
          try: (): ReadonlyArray<string | Uint8Array> => {
            const decoded: Array<string | Uint8Array> = [];
            for (const frame of frames) {
              if (frame === SOCKET_ZSTD_ACCEPTED) continue;
              if (typeof frame === "string") decoded.push(frame);
              else if (decoder === undefined) throw new Error("No codec was accepted");
              else decoded.push(decoder.decode(frame));
            }
            return decoded;
          },
          catch: fail,
        });

      const pull: typeof reader.pull = Effect.suspend(() =>
        failure === undefined ? reader.pull : Effect.fail(failure),
      ).pipe(
        Effect.flatMap((frames) =>
          decoder === undefined && frames.includes(SOCKET_ZSTD_ACCEPTED)
            ? Effect.andThen(openDecoder, decode(frames))
            : decode(frames),
        ),
        // The accepted notice alone decodes to nothing, and a pull returns at least a frame.
        Effect.filterOrElse(Arr.isReadonlyArrayNonEmpty, () => pull),
      );
      return { upgrade: reader.upgrade, pull };
    }),
    writer: socket.writer,
  });
}
