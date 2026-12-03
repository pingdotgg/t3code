import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

// Reverse proxies close a socket after 60 seconds without upstream bytes
// (nginx proxy_read_timeout, AWS ALB), and a suspended client stops pinging.
export const SOCKET_HEARTBEAT_INTERVAL = Duration.seconds(20);

// RPC clients count any decoded frame as liveness and ignore unsolicited pongs.
export const SOCKET_HEARTBEAT_FRAME = '{"_tag":"Pong"}';

const SOCKET_HEARTBEAT_INTERVAL_NANOS = Duration.toNanosUnsafe(SOCKET_HEARTBEAT_INTERVAL);

export interface SocketHeartbeatOptions {
  readonly frame?: string | Uint8Array;
}

/** Server side: writes a heartbeat frame after an idle interval for as long as the writer is open. */
export function withSocketHeartbeat(
  socket: Socket.Socket,
  options?: SocketHeartbeatOptions,
): Socket.Socket {
  const frame = options?.frame ?? SOCKET_HEARTBEAT_FRAME;
  return Socket.make({
    reader: socket.reader,
    writer: Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const writer = yield* socket.writer;
      let lastWriteNanos = clock.monotonicTimeNanosUnsafe();

      const markWrite = () => {
        lastWriteNanos = clock.monotonicTimeNanosUnsafe();
      };

      const heartbeatLoop = Effect.gen(function* () {
        for (;;) {
          const remainingNanos =
            SOCKET_HEARTBEAT_INTERVAL_NANOS - (clock.monotonicTimeNanosUnsafe() - lastWriteNanos);
          if (remainingNanos > 0n) {
            yield* Effect.sleep(Duration.nanos(remainingNanos));
            continue;
          }
          // Stamp before writing so an ignored write failure still sleeps a full interval.
          markWrite();
          yield* writer.write(frame).pipe(Effect.ignore);
        }
      });

      yield* Effect.forkScoped(heartbeatLoop);

      return {
        write: (chunk) =>
          Effect.suspend(() => {
            markWrite();
            return writer.write(chunk).pipe(Effect.tap(() => Effect.sync(markWrite)));
          }),
        writeAll: (chunks) =>
          Effect.suspend(() => {
            if (chunks.length > 0) markWrite();
            return writer
              .writeAll(chunks)
              .pipe(Effect.tap(() => (chunks.length > 0 ? Effect.sync(markWrite) : Effect.void)));
          }),
      };
    }),
  });
}
