import { assert, describe, it } from "@effect/vitest";
import * as NodeNet from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- In-memory Node streams hold the relay's writes to model a backpressured socket.
import * as NodeStream from "node:stream";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import * as ReverseForwardGate from "./reverseForwardGate.ts";

const listening = (server: NodeNet.Server) =>
  Effect.callback<number>((resume) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resume(Effect.succeed(typeof address === "object" && address !== null ? address.port : 0));
    });
  });

const fakeBackend = Effect.acquireRelease(
  Effect.gen(function* () {
    const received: Buffer[] = [];
    const connections: NodeNet.Socket[] = [];
    const server = NodeNet.createServer((socket) => {
      connections.push(socket);
      socket.on("error", () => undefined);
      socket.on("data", (chunk) => {
        received.push(chunk);
        socket.write(Buffer.concat([Buffer.from("echo:"), chunk]));
      });
    });
    const port = yield* listening(server);
    return { server, port, received, connections };
  }),
  ({ server, connections }) =>
    Effect.callback<void>((resume) => {
      for (const socket of connections) socket.destroy();
      server.close(() => resume(Effect.void));
    }),
);

const connect = (port: number) =>
  Effect.callback<NodeNet.Socket>((resume) => {
    const socket = NodeNet.connect({ host: "127.0.0.1", port }, () =>
      resume(Effect.succeed(socket)),
    );
    socket.on("error", () => undefined);
  });

const closed = (socket: NodeNet.Socket) =>
  Effect.callback<string>((resume) => {
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    if (socket.destroyed) return resume(Effect.succeed(data));
    socket.once("close", () => resume(Effect.succeed(data)));
  });

const firstReply = (socket: NodeNet.Socket) =>
  Effect.callback<string>((resume) => {
    socket.once("data", (chunk) => resume(Effect.succeed(chunk.toString())));
  });

const streamClosed = (stream: NodeStream.Duplex) =>
  Effect.callback<void>((resume) => {
    if (stream.closed) return resume(Effect.void);
    stream.once("close", () => resume(Effect.void));
  });

const refusesConnection = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resume(Effect.succeed(false));
    });
    socket.once("error", () => resume(Effect.succeed(true)));
  });

describe("ReverseForwardGate", () => {
  it.live("drops a connection before open without reaching the backend", () =>
    Effect.gen(function* () {
      const backend = yield* fakeBackend;
      const gate = yield* ReverseForwardGate.make(backend.port);
      const client = yield* connect(gate.port);
      client.write("secret");
      const received = yield* closed(client);
      assert.equal(received, "");
      assert.lengthOf(backend.connections, 0);
      assert.lengthOf(backend.received, 0);
    }).pipe(Effect.scoped),
  );

  it.live("relays both ways once opened", () =>
    Effect.gen(function* () {
      const backend = yield* fakeBackend;
      const gate = yield* ReverseForwardGate.make(backend.port);
      yield* gate.open;
      const client = yield* connect(gate.port);
      const reply = firstReply(client);
      client.write("ping");
      assert.equal(yield* reply, "echo:ping");
      assert.equal(Buffer.concat(backend.received).toString(), "ping");
    }).pipe(Effect.scoped),
  );

  it.live("delivers the whole reply to a client that half-closes after its request", () =>
    Effect.gen(function* () {
      const received: Buffer[] = [];
      const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
        socket.on("error", () => undefined);
        socket.on("data", (chunk) => received.push(chunk));
        socket.once("end", () => {
          socket.end(`reply:${Buffer.concat(received).toString()}`);
        });
      });
      yield* Effect.addFinalizer(() =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        }),
      );
      const backendPort = yield* listening(server);
      const gate = yield* ReverseForwardGate.make(backendPort);
      yield* gate.open;
      const client = yield* Effect.callback<NodeNet.Socket>((resume) => {
        const socket = NodeNet.connect({ host: "127.0.0.1", port: gate.port, allowHalfOpen: true });
        socket.once("connect", () => resume(Effect.succeed(socket)));
        socket.on("error", () => undefined);
      });
      const reply = closed(client);
      client.end("request");
      assert.equal(yield* reply, "reply:request");
    }).pipe(Effect.scoped),
  );

  it.effect("finishes the reply's pending writes before ending a backpressured client", () =>
    Effect.gen(function* () {
      const reply = [Buffer.alloc(64 * 1024, 1), Buffer.alloc(64 * 1024, 2)];
      const delivered: Buffer[] = [];
      const pendingCallbacks: Array<() => void> = [];
      let draining = false;
      const client = new NodeStream.Duplex({
        writableHighWaterMark: 1024 * 1024,
        read: () => undefined,
        write: (chunk: Buffer, _encoding, callback) => {
          delivered.push(chunk);
          if (draining) callback();
          else pendingCallbacks.push(callback);
        },
      });
      const upstream = new NodeStream.Duplex({
        read: () => undefined,
        write: (_chunk, _encoding, callback) => callback(),
      });
      ReverseForwardGate.relayBothWays(client, upstream);
      client.push("request");
      client.push(null);
      for (const chunk of reply) upstream.push(chunk);
      upstream.push(null);
      yield* streamClosed(upstream);

      draining = true;
      for (const callback of pendingCallbacks.splice(0)) callback();
      yield* streamClosed(client);
      assert.equal(Buffer.concat(delivered).length, Buffer.concat(reply).length);
      assert.isTrue(Buffer.concat(delivered).equals(Buffer.concat(reply)));
    }),
  );

  it.live("closing its scope drops open relays and stops listening", () =>
    Effect.gen(function* () {
      const backend = yield* fakeBackend;
      const gateScope = yield* Scope.make();
      const gate = yield* ReverseForwardGate.make(backend.port).pipe(Scope.provide(gateScope));
      yield* gate.open;
      const client = yield* connect(gate.port);
      const reply = firstReply(client);
      client.write("ping");
      assert.equal(yield* reply, "echo:ping");

      const clientClosed = closed(client);
      yield* Scope.close(gateScope, Exit.void);
      yield* clientClosed;
      assert.isTrue(client.destroyed);
      assert.isTrue(yield* refusesConnection(gate.port));
    }).pipe(Effect.scoped),
  );
});
