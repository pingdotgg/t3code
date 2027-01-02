import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as NodeNet from "node:net";

// The whole connection, including upgrades and subsequent keep-alive requests, is remote.
const forwarded = new WeakSet<NodeNet.Socket>();

export const isIrohRequest = (request: HttpServerRequest.HttpServerRequest) =>
  forwarded.has(NodeHttpServerRequest.toIncomingMessage(request)?.socket);

export const listen = Effect.fn("IrohHost.listen")(function* (server: NodeNet.Server) {
  const sockets = new Set<NodeNet.Socket>();
  const listener = NodeNet.createServer({ noDelay: true }, (socket) => {
    forwarded.add(socket);
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    server.emit("connection", socket);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      listener.close();
      for (const socket of sockets) socket.destroy();
    }),
  );
  const host = "127.0.0.1";
  return yield* Effect.callback<{ host: string; port: number }, Error>((resume) => {
    listener.on("error", (cause) => resume(Effect.fail(cause)));
    listener.listen(0, host, () => {
      const { port } = listener.address() as NodeNet.AddressInfo;
      resume(Effect.succeed({ host, port }));
    });
  }).pipe(Effect.uninterruptible);
});
