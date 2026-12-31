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
        const text = id === 30 ? "long ".repeat(SOCKET_FRAME_PART_BYTES) : "";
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
  }).pipe(Effect.scoped),
);

it.live("sends what waited once the frame before it is out, on a socket that stays open", () =>
  Effect.gen(function* () {
    const frames = yield* framesReceived((socket) => {
      for (const id of [0, 1, 2, LAST]) socket.send(message(id));
    });
    assert.deepEqual(frames, [message(0), `[${[1, 2, LAST].map((id) => message(id)).join(",")}]`]);
  }).pipe(Effect.scoped),
);

it.live.each([
  { over: 0, frames: 2 },
  { over: 1, frames: 3 },
])("keeps a shared frame within one part ($over byte over)", ({ over, frames }) =>
  Effect.gen(function* () {
    const last = message(LAST);
    // Two brackets, one comma and both messages.
    const room = SOCKET_FRAME_PART_BYTES - 3 - last.length - message(1).length;
    const received = yield* framesReceived((socket) => {
      socket.send(message(0));
      socket.send(message(1, "x".repeat(room + over)));
      socket.send(last);
    });
    assert.equal(received.length, frames);
    assert.isAtMost(Math.max(...received.map((frame) => frame.length)), SOCKET_FRAME_PART_BYTES);
  }).pipe(Effect.scoped),
);

it.live("keeps the order and the callback of a frame sent any other way", () =>
  Effect.gen(function* () {
    const called: Array<string> = [];
    const frames = yield* framesReceived((socket) => {
      socket.send(message(0));
      socket.send(message(1));
      socket.send(Buffer.from([1]), () => called.push("binary"));
      socket.send(message(2));
      socket.send(message(3), { compress: false }, () => called.push("options"));
      socket.send(message(LAST));
    });
    assert.deepEqual(frames, [
      message(0),
      message(1),
      "binary",
      message(2),
      message(3),
      message(LAST),
    ]);
    assert.deepEqual(called, ["binary", "options"]);
  }).pipe(Effect.scoped),
);

it.live("drops what waits when the connection ends", () =>
  Effect.gen(function* () {
    let server: NodeWS.WebSocket | undefined;
    const frames = yield* framesReceived((socket) => {
      server = socket;
      for (const id of [0, 1, 2]) socket.send(message(id));
      socket.terminate();
      socket.close();
    });
    assert.deepEqual(frames, []);
    // `ws` keeps counting the frame it was compressing, and any it is still given after the end.
    assert.equal(server?.bufferedAmount, message(0).length);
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
