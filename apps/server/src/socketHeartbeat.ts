import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

// Reverse proxies close a socket after 60 seconds without upstream bytes
// (nginx proxy_read_timeout, AWS ALB), and a suspended client stops pinging.
export const SOCKET_HEARTBEAT_INTERVAL = Duration.seconds(20);

// RPC clients count any decoded frame as liveness and ignore unsolicited pongs.
export const SOCKET_HEARTBEAT_FRAME = '{"_tag":"Pong"}';

/** Server side: writes a heartbeat frame whenever the open writer sent nothing for an interval. */
export function withSocketHeartbeat(socket: Socket.Socket): Socket.Socket {
  return Socket.make({
    reader: socket.reader,
    writer: Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const writer = yield* socket.writer;
      let lastWriteAt = clock.currentTimeMillisUnsafe();
      const wrote = <A, E>(write: Effect.Effect<A, E>) =>
        Effect.suspend(() => {
          lastWriteAt = clock.currentTimeMillisUnsafe();
          return write;
        });
      yield* Effect.suspend(() => {
        const quietFor = clock.currentTimeMillisUnsafe() - lastWriteAt;
        const remaining = Duration.toMillis(SOCKET_HEARTBEAT_INTERVAL) - quietFor;
        return remaining > 0
          ? Effect.sleep(remaining)
          : wrote(writer.write(SOCKET_HEARTBEAT_FRAME));
      }).pipe(Effect.forever, Effect.ignore, Effect.forkScoped);
      return {
        write: (chunk) => wrote(writer.write(chunk)),
        writeAll: (chunks) => wrote(writer.writeAll(chunks)),
      };
    }),
  });
}
