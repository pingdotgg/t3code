import * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import { acceptsPrivateNetworkConnection } from "../startupAccess.ts";

/** Serves a loopback server on private addresses of this machine too. */
export class PrivateNetworkListener extends Context.Service<
  PrivateNetworkListener,
  {
    /** Listens on exactly these addresses from now on, and returns the ones that work. */
    readonly listen: (addresses: ReadonlyArray<string>) => Effect.Effect<ReadonlySet<string>>;
  }
>()("t3/environment/PrivateNetworkListener") {}

interface OpenListener {
  readonly listener: NodeNet.Server;
  readonly sockets: Set<NodeNet.Socket>;
}

/** @public */
export const make = Effect.fn("PrivateNetworkListener.make")(function* (server: NodeNet.Server) {
  const open = new Map<string, OpenListener>();
  const failed = new Set<string>();
  const lock = yield* Semaphore.make(1);

  const openOn = (address: string, port: number) =>
    Effect.callback<OpenListener, Error>((resume) => {
      const sockets = new Set<NodeNet.Socket>();
      const listener = NodeNet.createServer({ noDelay: true }, (socket) => {
        if (!acceptsPrivateNetworkConnection(socket)) {
          socket.destroy();
          return;
        }
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        server.emit("connection", socket);
      });
      // A failed accept, such as EMFILE, also lands here and leaves the listener working.
      listener.on("error", (cause) => resume(Effect.fail(cause)));
      listener.listen(port, address, () => resume(Effect.succeed({ listener, sockets })));
    });

  const listen: PrivateNetworkListener["Service"]["listen"] = Effect.fn(
    "PrivateNetworkListener.listen",
  )(
    function* (addresses) {
      const bound = server.address();
      if (typeof bound !== "object" || bound === null) return new Set<string>();
      for (const [address, { listener, sockets }] of open) {
        if (addresses.includes(address)) continue;
        open.delete(address);
        listener.close();
        for (const socket of sockets) socket.destroy();
      }
      for (const address of addresses) {
        if (open.has(address)) continue;
        yield* openOn(address, bound.port).pipe(
          Effect.tap((opened) =>
            Effect.sync(() => {
              open.set(address, opened);
              failed.delete(address);
            }),
          ),
          Effect.catch((cause) => {
            if (failed.has(address)) return Effect.void;
            failed.add(address);
            return Effect.logWarning("Could not listen for direct connections", { address, cause });
          }),
        );
      }
      return new Set(open.keys());
    },
    // Callers race this against other discovery, and a loser must not strand a bound listener.
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  // Handed-off sockets belong to `server`, which ends them in its own shutdown.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const { listener } of open.values()) listener.close();
    }),
  );
  return PrivateNetworkListener.of({ listen });
});

export const layer = (server: () => NodeNet.Server) =>
  Layer.effect(
    PrivateNetworkListener,
    Effect.suspend(() => make(server())),
  );
