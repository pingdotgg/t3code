import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Redacted from "effect/Redacted";
import { RpcClient } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import { WsRpcClientGroup } from "./clientGroup.ts";

export const makeWsRpcProtocolClient = RpcClient.make(WsRpcClientGroup);
type RpcClientFactory = typeof makeWsRpcProtocolClient;
export type WsRpcProtocolClient =
  RpcClientFactory extends Effect.Effect<infer Client, any, any> ? Client : never;

// A server busy for a few seconds stops answering pings. Allow 15 seconds
// without any frame before dropping the socket.
export const PING_TIMEOUT = "15 seconds";

/** Sends `initialFrame` as the first message after open before releasing pipelined writes. */
export function withInitialSocketFrame(
  socket: Socket.Socket,
  initialFrame: Redacted.Redacted<string>,
): Socket.Socket {
  const sent = Latch.makeUnsafe(false);
  return Socket.make({
    reader: Effect.gen(function* () {
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      yield* writer.write(Redacted.value(initialFrame));
      sent.openUnsafe();
      return reader;
    }),
    writer: Effect.map(socket.writer, (writer) => ({
      write: (chunk) =>
        Socket.isCloseEvent(chunk) ? writer.write(chunk) : sent.whenOpen(writer.write(chunk)),
      writeAll: (chunks) => sent.whenOpen(writer.writeAll(chunks)),
    })),
  });
}
