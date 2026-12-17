#!/usr/bin/env node
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer requires a native server factory for socket limits.
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";

export const startRoomRelay = Effect.fn("RoomRelay.start")(function* (host: string, port: number) {
  const peers = new Map<string, Socket.Writer>();
  const server = yield* NodeHttpServer.make(
    () => {
      const listener = NodeHttp.createServer({
        headersTimeout: 10000,
        requestTimeout: 10000,
        keepAliveTimeout: 5000,
      });
      listener.maxConnections = 256;
      return listener;
    },
    {
      host,
      port,
      gracefulShutdownTimeout: "1 second",
      websocket: { maxPayload: 65536, perMessageDeflate: false },
    },
  );
  let start = yield* Clock.currentTimeMillis;
  let connections = 0;
  const relay = Effect.fn("RoomRelay.relay")(function* (
    channel: string,
    role: string,
    socket: Socket.Socket,
  ) {
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    const key = channel + role;
    const opposite = channel + (role === "host" ? "guest" : "host");
    const previous = peers.get(key);
    peers.set(key, writer);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (peers.get(key) === writer) peers.delete(key);
      }),
    );
    if (previous)
      yield* previous.write(new Socket.CloseEvent(4001, "Replaced")).pipe(Effect.ignore);
    let since = yield* Clock.currentTimeMillis;
    let messages = 0;
    while (peers.get(key) === writer) {
      const batch = yield* reader.pull;
      const now = yield* Clock.currentTimeMillis;
      if (now - since >= 10000) {
        messages = 0;
        since = now;
      }
      for (const frame of batch) {
        if (peers.get(key) !== writer) return;
        if (typeof frame !== "string" || ++messages > 60) {
          yield* writer.write(new Socket.CloseEvent(1008, "Invalid signaling traffic"));
          return;
        }
        const peer = peers.get(opposite);
        if (peer) yield* peer.write(frame);
      }
    }
  });
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const match = /^\/rooms\/([0-9a-f]{64})\/(host|guest)$/.exec(request.url);
      if (
        request.method !== "GET" ||
        request.headers.upgrade?.toLowerCase() !== "websocket" ||
        !match?.[1] ||
        !match[2]
      )
        return HttpServerResponse.empty({ status: 404 });
      const now = yield* Clock.currentTimeMillis;
      if (now - start >= 10000) {
        start = now;
        connections = 0;
      }
      if (++connections > 128) return HttpServerResponse.empty({ status: 429 });
      const socket = yield* request.upgrade;
      yield* relay(match[1], match[2], socket).pipe(
        Effect.scoped,
        Effect.interruptible,
        Effect.ignore,
      );
      return HttpServerResponse.empty();
    }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 400 }))),
  );
  return server.address;
});

const command = Command.make(
  "room-relay",
  {
    host: Flag.String("host").pipe(Flag.withDefault("127.0.0.1")),
    port: Flag.Int("port").pipe(
      Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
      Flag.withDefault(14567),
    ),
  },
  Effect.fn("RoomRelay.command")(function* ({ host, port }) {
    yield* startRoomRelay(host, port);
    yield* Console.log(
      `Private signaling relay listening on ${host} port ${port}. Use only on trusted networks.`,
    );
    return yield* Effect.never;
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
