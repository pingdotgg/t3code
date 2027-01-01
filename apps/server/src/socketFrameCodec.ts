import * as NodeZlib from "node:zlib";

import { SOCKET_ZSTD_ACCEPTED } from "@t3tools/shared/socketFrameCodec";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

const { ZSTD_c_compressionLevel, ZSTD_c_windowLog, ZSTD_e_flush } = NodeZlib.constants;

// Level 3 costs under a third of permessage-deflate's CPU. Level 5 saves about 2 more points of
// size for twice the CPU. Both ends keep the window for the socket's life, so it is 512 KiB rather
// than the level's 2 MiB: that costs a few percent more data and saves over 1 MiB a socket at each.
const ZSTD_PARAMS = { [ZSTD_c_compressionLevel]: 3, [ZSTD_c_windowLog]: 19 };

// A frame part compresses to at most its own size plus a few bytes, so one chunk holds any part.
const OUTPUT_CHUNK_BYTES = 64 * 1024;

// File system calls can occupy every libuv thread, and a pong must not wait for them (the ws patch
// does the same for permessage-deflate). Compressing this much takes about 20 microseconds.
const SYNC_MAX_BYTES = 4 * 1024;

// Marks codec output, so the socket can tell it from a frame permessage-deflate should take.
const zstdFrames = new WeakSet<Uint8Array>();

export const isZstdFrame = (data: object): boolean => zstdFrames.has(data as Uint8Array);

interface ZlibInternals {
  readonly _handle: {
    writeSync(
      flush: number,
      input: Uint8Array,
      inputOffset: number,
      inputLength: number,
      output: Uint8Array,
      outputOffset: number,
      outputLength: number,
    ): void;
  };
  /** Output space left, then input left, after a write. */
  readonly _writeState: Uint32Array;
}

/** Node has no public way to flush a zlib stream synchronously and keep its context. */
function compressSync(stream: NodeZlib.ZstdCompress & ZlibInternals, input: Buffer): Buffer {
  const chunks: Array<Buffer> = [];
  let inputLeft = input.length;
  let outputLeft: number;
  do {
    const chunk = Buffer.allocUnsafe(SYNC_MAX_BYTES + 512);
    stream._handle.writeSync(
      ZSTD_e_flush,
      input,
      input.length - inputLeft,
      inputLeft,
      chunk,
      0,
      chunk.length,
    );
    if (stream.destroyed) throw stream.errored ?? new Error("zstd stream failed");
    outputLeft = stream._writeState[0]!;
    inputLeft = stream._writeState[1]!;
    chunks.push(chunk.subarray(0, chunk.length - outputLeft));
  } while (outputLeft === 0);
  // Copied so that a queued small frame does not retain a whole chunk.
  return Buffer.concat(chunks);
}

const writeFailure = (cause: unknown) =>
  new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) });

/**
 * Server side: compresses every frame with one zstd context for the socket's life. Each frame is
 * flushed, so its binary frame decodes on arrival.
 */
export function encodeSocketFrames(socket: Socket.Socket): Socket.Socket {
  return Socket.make({
    reader: socket.reader,
    writer: Effect.gen(function* () {
      const writer = yield* socket.writer;
      const stream = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            NodeZlib.createZstdCompress({
              flush: ZSTD_e_flush,
              chunkSize: OUTPUT_CHUNK_BYTES,
              params: ZSTD_PARAMS,
            }) as NodeZlib.ZstdCompress & ZlibInternals,
        ),
        (stream) => Effect.sync(() => stream.destroy()),
      );
      let output: Array<Buffer> = [];
      let streamError: Error | undefined;
      stream.on("data", (chunk: Buffer) => output.push(chunk));
      stream.on("error", (error) => {
        streamError ??= error;
      });

      const compress = (frame: string | Uint8Array) =>
        Effect.callback<Buffer, Socket.SocketError>((resume) => {
          const input = Buffer.from(frame as string);
          const done = (error: unknown, bytes?: Buffer) =>
            resume(bytes ? Effect.succeed(bytes) : Effect.fail(writeFailure(error)));
          if (input.length <= SYNC_MAX_BYTES && !stream.destroyed) {
            try {
              done(undefined, compressSync(stream, input));
            } catch (error) {
              done(error);
            }
            return;
          }
          stream.write(input, (error) => {
            const chunks = output;
            output = [];
            const failure = error ?? streamError;
            if (failure) done(failure);
            else done(undefined, chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks));
          });
        });

      let accepted = false;
      const writeCompressed = (bytes: Buffer) => {
        zstdFrames.add(bytes);
        if (accepted) return writer.write(bytes);
        accepted = true;
        return writer.writeAll([SOCKET_ZSTD_ACCEPTED, bytes]);
      };
      // Later frames depend on one that entered the context, so it is sent even if its caller is
      // interrupted. The writer sends at once and then waits for a slow client to drain: the fiber
      // keeps that wait interruptible, or a stalled client could hold a revoked session open.
      const scope = yield* Effect.scope;
      const send = (frame: string | Uint8Array) =>
        Effect.uninterruptibleMask((restore) =>
          compress(frame).pipe(
            Effect.flatMap((bytes) =>
              Effect.forkIn(writeCompressed(bytes), scope, { startImmediately: true }),
            ),
            Effect.flatMap((sent) => restore(Fiber.join(sent))),
          ),
        );

      // Frames must reach the socket in the order the context saw them.
      const inOrder = (yield* Semaphore.make(1)).withPermits(1);
      return {
        write: (chunk) => inOrder(Socket.isCloseEvent(chunk) ? writer.write(chunk) : send(chunk)),
        writeAll: (chunks) => inOrder(Effect.forEach(chunks, send, { discard: true })),
      };
    }),
  });
}
