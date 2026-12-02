import * as NodeNet from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- pipeline is what flushes a socket's pending writes before ending it.
import * as NodeStream from "node:stream";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export class ReverseForwardGateError extends Schema.TaggedError<ReverseForwardGateError>()(
  "ReverseForwardGateError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface ReverseForwardGate {
  readonly port: number;
  readonly open: Effect.Effect<void>;
}

// pipeline ends each destination only after its pending writes flush, and destroys both on an
// error or premature close; destroying on either side's close would drop a backpressured reply.
export const relayBothWays = (client: NodeStream.Duplex, upstream: NodeStream.Duplex) => {
  const destroyBoth = () => {
    client.destroy();
    upstream.destroy();
  };
  for (const stream of [client, upstream]) stream.on("error", destroyBoth);
  NodeStream.pipeline(client, upstream, () => undefined);
  NodeStream.pipeline(upstream, client, () => undefined);
};

/**
 * A loopback listener for ssh's -R target that refuses every connection until opened, then
 * relays to the backend. Closing its scope stops listening and drops live connections.
 */
export const make = Effect.fn("ReverseForwardGate.make")(function* (backendPort: number) {
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let opened = false;
  const sockets = new Set<NodeNet.Socket>();
  const loggedCodes = new Set<string | null>();
  const track = (socket: NodeNet.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  const relay = (client: NodeNet.Socket) => {
    if (!opened) {
      client.destroy();
      return;
    }
    // Half-open both ways so a client that ends after its request still reads the reply.
    const upstream = NodeNet.connect({ host: "127.0.0.1", port: backendPort, allowHalfOpen: true });
    track(client);
    track(upstream);
    relayBothWays(client, upstream);
  };
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server, ReverseForwardGateError>((resume) => {
      const server = NodeNet.createServer({ allowHalfOpen: true }, relay);
      const failed = (cause: Error) =>
        resume(Effect.fail(new ReverseForwardGateError({ reason: cause.message })));
      server.once("error", failed);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", failed);
        // An unhandled server error, such as EMFILE on accept, would crash the main process.
        server.on("error", (error) => {
          const code = "code" in error && typeof error.code === "string" ? error.code : null;
          if (loggedCodes.has(code)) return;
          loggedCodes.add(code);
          const address = server.address();
          runFork(
            Effect.logWarning("ssh.linkRoute.gateError", {
              gatePort: typeof address === "object" && address !== null ? address.port : null,
              code,
            }),
          );
        });
        resume(Effect.succeed(server));
      });
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        for (const socket of sockets) socket.destroy();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* new ReverseForwardGateError({ reason: "gate listener has no TCP port" });
  }
  const gate: ReverseForwardGate = {
    port: address.port,
    open: Effect.sync(() => {
      opened = true;
    }),
  };
  return gate;
});

export const ReverseForwardGates = Context.Reference<{
  readonly make: (
    backendPort: number,
  ) => Effect.Effect<ReverseForwardGate, ReverseForwardGateError, Scope.Scope>;
}>("@t3tools/desktop/sshLinkRoutes/ReverseForwardGates", { defaultValue: () => ({ make }) });
