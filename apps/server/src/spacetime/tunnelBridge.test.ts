import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { type Frame, FrameKind, joinPieces, PIECE_BYTES } from "@t3tools/spacetime-tunnel/protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";

import { serveTunnelFrames } from "./tunnelBridge.ts";

const VIRTUAL_HOST = "t3-tunnel-test.tunnel.invalid";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const layerRoutes = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    "/echo",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      return yield* HttpServerResponse.json({
        host: request.headers.host,
        proto: request.headers["x-forwarded-proto"],
        forwardedFor: request.headers["x-forwarded-for"] ?? null,
        body: yield* request.text,
      });
    }),
  ),
  HttpRouter.add(
    "GET",
    "/ws",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const socket = yield* request.upgrade;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      while (true) {
        for (const message of yield* reader.pull) {
          yield* writer.write(message === "close" ? new Socket.CloseEvent(4001, "bye") : message);
        }
      }
    }).pipe(Effect.scoped, Effect.ignore, Effect.as(HttpServerResponse.empty())),
  ),
);

/** A bridge in front of a real listener, with the tunnel database replaced by two queues. */
const makeTunnel = Effect.gen(function* () {
  const services = yield* Layer.build(
    HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const address = Context.get(services, HttpServer.HttpServer).address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
  const toHost = yield* Queue.unbounded<Frame>();
  const toClient = yield* Queue.unbounded<Frame>();
  yield* serveTunnelFrames({
    frames: Stream.fromQueue(toHost),
    send: (frame) => Queue.offer(toClient, frame).pipe(Effect.asVoid),
    localOrigin: `http://127.0.0.1:${address.port}`,
    virtualHost: VIRTUAL_HOST,
  }).pipe(
    Effect.provide(Layer.merge(NodeHttpClient.layerNodeHttp, NodeWS.layerWebSocketConstructor)),
    Effect.forkScoped,
  );
  const frame = (stream: bigint, seq: number, kind: number, meta = "", data = new Uint8Array()) =>
    Queue.offer(toHost, { stream, seq, kind, meta, data });
  const received = Queue.take(toClient);
  const receiveUntil = Effect.fn(function* (lastKind: number) {
    const frames: Array<Frame> = [];
    let next = yield* received;
    for (; next.kind !== lastKind && next.kind !== FrameKind.reset; next = yield* received) {
      frames.push(next);
    }
    frames.push(next);
    return frames;
  });
  return { frame, received, receiveUntil };
});

it.effect("replays a request on loopback as the tunnel's host and streams the answer back", () =>
  Effect.gen(function* () {
    const tunnel = yield* makeTunnel;
    const head = JSON.stringify({
      method: "POST",
      path: "/echo",
      headers: { "content-type": "text/plain", "x-forwarded-for": "127.0.0.1" },
    });
    // Out of order, as the database may deliver them.
    yield* tunnel.frame(1n, 2, FrameKind.requestBody, "", encoder.encode(" world"));
    yield* tunnel.frame(1n, 0, FrameKind.requestHead, head);
    yield* tunnel.frame(1n, 3, FrameKind.requestEnd);
    yield* tunnel.frame(1n, 1, FrameKind.requestBody, "", encoder.encode("hello"));

    const [responseHead, ...rest] = yield* tunnel.receiveUntil(FrameKind.responseEnd);
    expect(responseHead?.kind).toBe(FrameKind.responseHead);
    expect(JSON.parse(responseHead?.meta ?? "").status).toBe(200);
    expect(rest.at(-1)?.kind).toBe(FrameKind.responseEnd);
    const body = rest.filter((frame) => frame.kind === FrameKind.responseBody);
    expect(JSON.parse(decoder.decode(joinPieces(body.map((frame) => frame.data))))).toEqual({
      host: VIRTUAL_HOST,
      proto: "https",
      forwardedFor: null,
      body: "hello world",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("carries a WebSocket's text, multi-piece binary messages and close code", () =>
  Effect.gen(function* () {
    const tunnel = yield* makeTunnel;
    const open = JSON.stringify({ path: "/ws", headers: {}, protocols: [] });
    yield* tunnel.frame(2n, 0, FrameKind.socketOpen, open);
    expect((yield* tunnel.received).kind).toBe(FrameKind.socketOpened);

    yield* tunnel.frame(2n, 1, FrameKind.socketMessage, "text", encoder.encode("hello"));
    const text = yield* tunnel.received;
    expect([text.meta, decoder.decode(text.data)]).toEqual(["text", "hello"]);

    const large = new Uint8Array(PIECE_BYTES * 2 + 5).map((_, index) => index % 251);
    yield* tunnel.frame(2n, 2, FrameKind.socketMessage, "more", large.subarray(0, PIECE_BYTES));
    yield* tunnel.frame(2n, 3, FrameKind.socketMessage, "binary", large.subarray(PIECE_BYTES));
    const echoed = [yield* tunnel.received];
    while (echoed.at(-1)?.meta === "more") echoed.push(yield* tunnel.received);
    expect(echoed.map((frame) => frame.meta)).toEqual(["more", "more", "binary"]);
    expect(joinPieces(echoed.map((frame) => frame.data))).toEqual(large);

    yield* tunnel.frame(2n, 4, FrameKind.socketMessage, "text", encoder.encode("close"));
    const close = yield* tunnel.received;
    expect(close.kind).toBe(FrameKind.socketClose);
    expect(JSON.parse(close.meta)).toEqual({ code: 4001, reason: "bye" });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
