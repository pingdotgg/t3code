import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

// Reverse proxies close a socket after 60 seconds without upstream bytes
// (nginx proxy_read_timeout, AWS ALB), and a suspended client stops pinging.
export const SOCKET_HEARTBEAT_INTERVAL = Duration.seconds(20);
// `t3-rpc-v2` connections behind Cloudflare Durable Objects stay hibernated between long turns.
export const SOCKET_HEARTBEAT_V2_INTERVAL = Duration.millis(300_000);

// RPC clients count any decoded frame as liveness and ignore unsolicited pongs.
export const SOCKET_HEARTBEAT_FRAME = '{"_tag":"Pong"}';

/** Server side: writes a heartbeat frame on an interval for as long as the writer is open. */
export function withSocketHeartbeat(
  socket: Socket.Socket,
  options?: { readonly interval?: Duration.Input },
): Socket.Socket {
  const interval = options?.interval ?? SOCKET_HEARTBEAT_INTERVAL;
  return Socket.make({
    reader: socket.reader,
    writer: Effect.tap(socket.writer, (writer) =>
      writer
        .write(SOCKET_HEARTBEAT_FRAME)
        .pipe(Effect.delay(interval), Effect.forever, Effect.ignore, Effect.forkScoped),
    ),
  });
}
