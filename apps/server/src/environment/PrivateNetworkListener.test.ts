// oxlint-disable effecttsgo/node-builtin-import -- Drives the listener with real sockets.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as PrivateNetworkListener from "./PrivateNetworkListener.ts";

const listenOnIpv6Loopback = Effect.acquireRelease(
  Effect.callback<NodeHttp.Server>((resume) => {
    const server = NodeHttp.createServer((_request, response) => response.end("t3"));
    server.listen(0, "::1", () => resume(Effect.succeed(server)));
  }),
  (server) =>
    Effect.sync(() => {
      server.closeAllConnections();
      server.close();
    }),
);

const connect = (port: number) =>
  Effect.callback<NodeNet.Socket | "refused">((resume) => {
    const socket = NodeNet.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => resume(Effect.succeed(socket)));
    socket.once("error", () => resume(Effect.succeed("refused")));
  });

describe("PrivateNetworkListener", () => {
  it.live("hands connections to the server, and ends them once it stops listening", () =>
    Effect.gen(function* () {
      const server = yield* listenOnIpv6Loopback;
      const { port } = server.address() as NodeNet.AddressInfo;
      const listener = yield* PrivateNetworkListener.make(server);
      expect(yield* connect(port)).toBe("refused");

      // 192.0.2.1 is reserved for documentation, so this machine never holds it.
      expect(yield* listener.listen(["127.0.0.1", "192.0.2.1"])).toEqual(new Set(["127.0.0.1"]));
      const socket = yield* connect(port);
      if (socket === "refused") throw new Error("Expected the private address to accept");
      const response = yield* Effect.callback<string>((resume) => {
        socket.once("data", (chunk) => resume(Effect.succeed(chunk.toString())));
        socket.write("GET / HTTP/1.1\r\nHost: t3\r\n\r\n");
      });
      expect(response).toContain("200 OK");

      const closed = Effect.callback<void>((resume) => {
        socket.once("close", () => resume(Effect.void));
        socket.on("error", () => undefined);
      });
      yield* Effect.all([closed, listener.listen([])], { concurrency: 2 });
      expect(yield* connect(port)).toBe("refused");
    }),
  );
});
