import * as NodeZlib from "node:zlib";

import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  isSocketFrameCodecAccepted,
  makeUploadDictionary,
  SOCKET_UPLOAD_MAX_BYTES,
  type SocketFrameCodec,
  SOCKET_FRAME_LENGTH_BYTES,
  socketFrameCodecAccepted,
} from "@t3tools/shared/socketFrameCodec";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

const {
  ZSTD_c_chainLog,
  ZSTD_c_compressionLevel,
  ZSTD_c_hashLog,
  ZSTD_c_windowLog,
  ZSTD_e_flush,
  Z_SYNC_FLUSH,
} = NodeZlib.constants;

// Level 5 with a 1 MiB window and match tables half the level's default: 3.0 MiB per socket,
// against 0.3 MiB for permessage-deflate. The level's defaults (2 MiB window) hold 5.2 MiB for
// 0.9% fewer bytes, and a 128 KiB window still holds 3.4 MiB for 13% more.
const ZSTD_PARAMS = {
  [ZSTD_c_compressionLevel]: 5,
  [ZSTD_c_windowLog]: 20,
  [ZSTD_c_hashLog]: 18,
  [ZSTD_c_chainLog]: 17,
};

// A frame part compresses to at most its own size plus a few bytes, so one output buffer holds
// any part and a message costs one trip to the thread pool.
const OUTPUT_CHUNK_BYTES = 64 * 1024;

const zstdAvailable = typeof NodeZlib.createZstdCompress === "function";

/**
 * zstd whenever the client can decode it. The deflate stream only stands in for permessage-deflate
 * on an upgrade that arrived without the extension offer, as one through a cloudflared tunnel was
 * measured to: where the extension works, every client inflates it natively.
 */
export function selectSocketFrameCodec(input: {
  readonly offered: ReadonlyArray<SocketFrameCodec>;
  readonly extensionOffered: boolean;
}): SocketFrameCodec | undefined {
  if (zstdAvailable && input.offered.includes("zstd")) return "zstd";
  if (!input.extensionOffered && input.offered.includes("deflate")) return "deflate";
  return undefined;
}

export const offersPerMessageDeflate = (extensions: string | undefined): boolean =>
  extensions !== undefined &&
  extensions.split(",").some((offer) => offer.split(";")[0]!.trim() === "permessage-deflate");

// What a codec compressed, so the socket can tell it from a frame permessage-deflate should take.
const encodedFrames = new WeakSet<Uint8Array>();

type SendData = Parameters<NodeWS.WebSocket["send"]>[0];
type SendCallback = (error?: Error) => void;
interface SendOptions {
  readonly mask?: boolean | undefined;
  readonly binary?: boolean | undefined;
  readonly compress?: boolean | undefined;
  readonly fin?: boolean | undefined;
}

/**
 * The server's WebSocket. A frame codec's frames go around permessage-deflate, so a socket with
 * both never compresses twice and keeps the extension for the frames its client sends.
 */
class FrameCodecWebSocket extends NodeWS.WebSocket {
  override send(data: SendData, cb?: SendCallback): void;
  override send(data: SendData, options: SendOptions, cb?: SendCallback): void;
  override send(
    data: SendData,
    optionsOrCallback?: SendOptions | SendCallback,
    cb?: SendCallback,
  ): void {
    const ofCodec =
      typeof data === "string"
        ? isSocketFrameCodecAccepted(data)
        : data instanceof Uint8Array && encodedFrames.has(data);
    if (!ofCodec) return super.send(data, optionsOrCallback as SendOptions, cb);
    const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
    super.send(
      data,
      { ...options, compress: false },
      typeof optionsOrCallback === "function" ? optionsOrCallback : cb,
    );
  }
}

// Context takeover stays enabled (ws default) so the compression window is shared across
// frames. That also makes small frames cheap to compress, so no size threshold is set (ws only
// honors `threshold` when context takeover is disabled).
export const SERVER_WEBSOCKET_OPTIONS = {
  perMessageDeflate: true,
  WebSocket: FrameCodecWebSocket,
} as const;

const makeStream = (codec: SocketFrameCodec) =>
  codec === "zstd"
    ? NodeZlib.createZstdCompress({
        flush: ZSTD_e_flush,
        chunkSize: OUTPUT_CHUNK_BYTES,
        params: ZSTD_PARAMS,
      })
    : NodeZlib.createDeflateRaw({ flush: Z_SYNC_FLUSH, chunkSize: OUTPUT_CHUNK_BYTES });

const writeFailure = (cause: unknown) =>
  new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) });

/**
 * One compression context for the socket's life. Each message goes in as its UTF-8 length and
 * bytes and is flushed, so its binary frame decodes on arrival. Compression runs on the thread
 * pool, as permessage-deflate does, and the context is freed with the writer's scope.
 */
export function encodeSocketFrames(socket: Socket.Socket, codec: SocketFrameCodec): Socket.Socket {
  return Socket.make({
    reader: socket.reader,
    writer: Effect.gen(function* () {
      const writer = yield* socket.writer;
      const stream = yield* Effect.acquireRelease(
        Effect.sync(() => makeStream(codec)),
        (stream) => Effect.sync(() => stream.destroy()),
      );
      let output: Array<Buffer> = [];
      let streamError: Error | undefined;
      stream.on("data", (chunk: Buffer) => output.push(chunk));
      stream.on("error", (error) => {
        streamError ??= error;
      });
      // Frames must reach the socket in the order the context saw them.
      const ordered = yield* Semaphore.make(1);
      let accepted = false;

      const encode = (frame: string | Uint8Array) =>
        Effect.callback<Buffer, Socket.SocketError>((resume) => {
          const byteLength =
            typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
          const message = Buffer.allocUnsafe(SOCKET_FRAME_LENGTH_BYTES + byteLength);
          message.writeUInt32LE(byteLength, 0);
          if (typeof frame === "string") message.write(frame, SOCKET_FRAME_LENGTH_BYTES);
          else message.set(frame, SOCKET_FRAME_LENGTH_BYTES);
          stream.write(message, (error) => {
            const failure = error ?? streamError;
            const bytes = output.length === 1 ? output[0]! : Buffer.concat(output);
            output = [];
            encodedFrames.add(bytes);
            resume(failure ? Effect.fail(writeFailure(failure)) : Effect.succeed(bytes));
          });
        });

      const send = (frame: string | Uint8Array) =>
        Effect.flatMap(encode(frame), (bytes) => {
          if (accepted) return writer.write(bytes);
          accepted = true;
          return writer.writeAll([socketFrameCodecAccepted(codec), bytes]);
        });

      // A caller interrupted after its frame entered the context must still send it: the frames
      // after it depend on it.
      const inOrder = <E>(effect: Effect.Effect<void, E>) =>
        Effect.uninterruptible(ordered.withPermits(1)(effect));

      return {
        write: (chunk) => inOrder(Socket.isCloseEvent(chunk) ? writer.write(chunk) : send(chunk)),
        writeAll: (chunks) => inOrder(Effect.forEach(chunks, send, { discard: true })),
      };
    }),
  });
}

/** One dictionary per authenticated socket. Inflate serially, with a hard output limit per frame. */
export function decodeSocketUploads(socket: Socket.Socket): Socket.Socket {
  const dictionary = makeUploadDictionary();
  const decode = (chunk: Uint8Array | string) => {
    if (typeof chunk === "string") return Effect.succeed(chunk);
    return Effect.callback<string, Socket.SocketError>((resume) => {
      const fail = (cause: unknown) =>
        resume(
          Effect.fail(new Socket.SocketError({ reason: new Socket.SocketReadError({ cause }) })),
        );
      if (chunk.byteLength > SOCKET_UPLOAD_MAX_BYTES) {
        fail(new Error("Compressed request is too large"));
        return;
      }
      NodeZlib.inflateRaw(
        chunk,
        { dictionary: dictionary.bytes, maxOutputLength: SOCKET_UPLOAD_MAX_BYTES },
        (error, bytes) => {
          if (error) return fail(error);
          dictionary.append(bytes);
          resume(Effect.succeed(bytes.toString("utf8")));
        },
      );
    });
  };
  return Socket.make({
    writer: socket.writer,
    reader: Effect.map(socket.reader, (reader) => ({
      upgrade: reader.upgrade,
      pull: Effect.flatMap(reader.pull, (chunks) => Effect.forEach(chunks, decode)),
    })),
  });
}
