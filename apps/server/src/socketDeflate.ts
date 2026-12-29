import * as NodeZlib from "node:zlib";

import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

const WINDOW = 32 * 1024;

/** One raw deflate stream per socket, for proxies such as cloudflared that drop permessage-deflate. */
export function deflateSocketFrames(socket: Socket.Socket): Socket.Socket {
  return Socket.make({
    reader: socket.reader,
    writer: Effect.map(socket.writer, (writer) => {
      let sent = Buffer.alloc(0);
      const deflate = (frame: string | Uint8Array) => {
        const bytes = Buffer.from(frame);
        const deflated = NodeZlib.deflateRawSync(bytes, {
          dictionary: sent,
          finishFlush: NodeZlib.constants.Z_SYNC_FLUSH,
        });
        sent = (bytes.length >= WINDOW ? bytes : Buffer.concat([sent, bytes])).subarray(-WINDOW);
        return deflated;
      };
      // Later frames build on this one, so no other fiber and no interrupt may come between
      // deflating a frame and sending it.
      const lock = Semaphore.makeUnsafe(1);
      const inOrder = <A, E, R>(send: () => Effect.Effect<A, E, R>) =>
        lock.withPermits(1)(Effect.uninterruptible(Effect.suspend(send)));
      return {
        write: (chunk) =>
          inOrder(() => writer.write(Socket.isCloseEvent(chunk) ? chunk : deflate(chunk))),
        writeAll: (chunks) => inOrder(() => writer.writeAll(Arr.map(chunks, deflate))),
      };
    }),
  });
}
