// oxlint-disable effecttsgo/node-builtin-import -- drives a real `ws` server and client
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { assert, it } from "@effect/vitest";
import {
  joinSocketFrameParts,
  SOCKET_FRAME_PART_BYTES,
  splitSocketFrame,
} from "@t3tools/shared/socketFrameParts";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { batchRpcFrames, RPC_WEBSOCKET_OPTIONS } from "./rpcFrameSocket.ts";

const LAST = "last";
const message = (id: number | string, text = "") => JSON.stringify({ _tag: "Chunk", id, text });
const decode = (frame: string) =>
  RpcSerialization.json.makeUnsafe().decode(frame) as ReadonlyArray<{
    readonly _tag: string;
    readonly id: number | string;
  }>;

/** Runs `write` on the server's socket; the frames a compressed client got once it saw `LAST` or the end. */
const framesReceived = Effect.fnUntraced(function* (
  write: (socket: NodeWS.WebSocket) => void,
  onConnection: (connection: NodeNet.Socket) => void = batchRpcFrames,
) {
  const http = yield* Effect.acquireRelease(
    Effect.sync(() => NodeHttp.createServer()),
    (server) => Effect.sync(() => server.close()),
  );
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocketServer({ server: http, ...RPC_WEBSOCKET_OPTIONS })),
    (server) =>
      Effect.sync(() => {
        for (const socket of server.clients) socket.terminate();
        server.close();
      }),
  );
  server.once("connection", (socket, request) => {
    onConnection(request.socket);
    write(socket);
  });
  yield* Effect.callback<void>((resume) => {
    http.listen(0, "127.0.0.1", () => resume(Effect.void));
  });
  const { port } = http.address() as NodeNet.AddressInfo;
  const client = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocket(`ws://127.0.0.1:${port}`)),
    (client) => Effect.sync(() => client.terminate()),
  );
  const frames = yield* Effect.callback<ReadonlyArray<string>>((resume) => {
    const frames: Array<string> = [];
    client.on("message", (data, isBinary) => {
      frames.push(isBinary ? "binary" : String(data));
      if (String(data).includes(`"${LAST}"`)) resume(Effect.succeed(frames));
    });
    client.once("close", () => resume(Effect.succeed(frames)));
  });
  assert.equal(client.extensions, "permessage-deflate");
  return frames;
});

it.live("sends RPC messages that wait for compression together, in order and before closing", () =>
  Effect.gen(function* () {
    const ids = Arr.range(0, 60);
    const frames = yield* framesReceived((socket) => {
      for (const id of ids) {
        // One message in the middle is long enough to be split into parts.
        const text = "long ".repeat(id === 30 ? SOCKET_FRAME_PART_BYTES : 400);
        for (const part of splitSocketFrame(message(id, text))) socket.send(part);
      }
      socket.close();
    });
    const reader = yield* joinSocketFrameParts(
      Socket.make({
        reader: Effect.succeed({
          pull: Effect.succeed(frames as Arr.NonEmptyReadonlyArray<string>),
          upgrade: Socket.SocketUpgradeError.unsupported,
        }),
        writer: Effect.never,
      }),
    ).reader;
    const received = (yield* reader.pull).flatMap((frame) => decode(frame as string));
    assert.deepEqual(
      // The client counts each held-back part as a pong.
      received.filter(({ _tag }) => _tag === "Chunk").map(({ id }) => id),
      ids,
    );
    assert.isBelow(frames.length, 20);
    assert.isAtMost(Math.max(...frames.map((frame) => frame.length)), SOCKET_FRAME_PART_BYTES);
  }).pipe(Effect.scoped),
);

// Longer frames compress on the libuv pool, where slow file reads would hold up pongs.
it.live("keeps frames of small messages small enough to skip the libuv pool", () =>
  Effect.gen(function* () {
    const sent = [
      ...Arr.range(0, 60).map((id) => message(id, "short ".repeat(20))),
      message(61, "x".repeat(1024 - message(61).length)),
      message(62, "長".repeat(430)),
      message(63),
      message("long", "long ".repeat(400)),
      message(LAST),
    ];
    const frames = yield* framesReceived((socket) => {
      for (const frame of sent) socket.send(frame);
    });
    assert.deepEqual(
      frames.flatMap((frame) => decode(frame)),
      sent.flatMap((frame) => decode(frame)),
    );
    assert.isBelow(frames.length, 20);
    // What follows a long message waits for it anyway.
    assert.equal(frames.at(-1), `[${sent.slice(-2).join(",")}]`);
    assert.isAtMost(Math.max(...frames.slice(0, -1).map((frame) => frame.length)), 1024);
  }).pipe(Effect.scoped),
);

// Effect's writer passes a callback, and waits for it, whenever more than 64 KiB is buffered.
it.live("shares a frame between messages whose writers wait for it", () =>
  Effect.gen(function* () {
    const sent: Array<number | string> = [];
    const frames = yield* framesReceived((socket) => {
      socket.send(message(0));
      for (const id of [1, 2, LAST])
        socket.send(message(id), (error) => {
          if (!error) sent.push(id);
        });
    });
    assert.deepEqual(frames, [message(0), `[${[1, 2, LAST].map((id) => message(id)).join(",")}]`]);
    assert.deepEqual(sent, [1, 2, LAST]);
  }).pipe(Effect.scoped),
);

it.live("fails the writers that wait when the connection ends", () =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    const frames = yield* framesReceived((socket) => {
      socket.send(message(0));
      socket.send(message(1), (error) => {
        if (error) Deferred.doneUnsafe(failed, Effect.void);
      });
      socket.terminate();
    });
    assert.deepEqual(frames, []);
    yield* Deferred.await(failed);
  }).pipe(Effect.scoped),
);

it.live("leaves the frames of other sockets as they are", () =>
  Effect.gen(function* () {
    const sent = [...Arr.range(0, 20), LAST].map((id) => message(id));
    const frames = yield* framesReceived(
      (socket) => {
        for (const frame of sent) socket.send(frame);
      },
      () => {},
    );
    assert.deepEqual(frames, sent);
  }).pipe(Effect.scoped),
);
