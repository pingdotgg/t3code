import * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import { claimLoopback, LoopbackClaimError, needsLoopbackClaim } from "./loopbackClaim.ts";

const listenServer = (options: NodeNet.ListenOptions) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Server>((resume) => {
      const server = NodeNet.createServer();
      server.once("error", (cause) => resume(Effect.die(cause)));
      server.listen(options, () => resume(Effect.succeed(server)));
      return Effect.sync(() => server.close());
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );

const serverPort = (server: NodeNet.Server): number => {
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("Expected bound TCP address");
  }
  return address.port;
};

describe("loopbackClaim", () => {
  it("claims loopback only for Windows wildcard bind hosts", () => {
    assert.isTrue(needsLoopbackClaim("win32", ""));
    assert.isTrue(needsLoopbackClaim("win32", "0.0.0.0"));
    assert.isTrue(needsLoopbackClaim("win32", "::"));
    assert.isFalse(needsLoopbackClaim("win32", "127.0.0.1"));
    assert.isFalse(needsLoopbackClaim("linux", "0.0.0.0"));
    assert.isFalse(needsLoopbackClaim("darwin", "::"));
  });

  it.effect(
    "forwards 127.0.0.1 connections to the server and releases the port on scope close",
    () =>
      Effect.gen(function* () {
        const target = yield* listenServer({ port: 0, host: "::1", ipv6Only: true });
        const port = serverPort(target);
        target.on("connection", (socket) => {
          socket.end("claimed-ok");
        });

        const innerScope = yield* Scope.make();
        yield* claimLoopback(target).pipe(Scope.provide(innerScope));

        const reply = yield* Effect.callback<string>((resume) => {
          const client = NodeNet.connect({ host: "127.0.0.1", port });
          let text = "";
          client.setEncoding("utf8");
          client.on("data", (chunk) => {
            text += chunk;
          });
          client.once("error", (cause) => resume(Effect.die(cause)));
          client.once("end", () => resume(Effect.succeed(text)));
        });
        assert.equal(reply, "claimed-ok");

        yield* Scope.close(innerScope, Exit.void);

        const rebound = yield* listenServer({ port, host: "127.0.0.1" });
        assert.equal(serverPort(rebound), port);
      }).pipe(Effect.scoped),
  );

  it.effect("fails with LoopbackClaimError when 127.0.0.1 is already taken", () =>
    Effect.gen(function* () {
      const blocker = yield* listenServer({ port: 0, host: "127.0.0.1" });
      const port = serverPort(blocker);
      const target = yield* listenServer({ port, host: "::1", ipv6Only: true });

      const error = yield* claimLoopback(target).pipe(Effect.scoped, Effect.flip);
      assert.instanceOf(error, LoopbackClaimError);
      assert.equal(error.port, port);
      assert.include(error.message, `127.0.0.1:${port}`);
    }).pipe(Effect.scoped),
  );
});
