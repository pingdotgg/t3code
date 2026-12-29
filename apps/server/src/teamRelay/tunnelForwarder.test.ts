// oxlint-disable effecttsgo/node-builtin-import -- the forwarder speaks node http, so its peer does too.
import { describe, expect, it } from "@effect/vitest";
import {
  TUNNEL_FRAME,
  TUNNEL_INITIAL_WINDOW_BYTES,
  TUNNEL_MAX_DATA_BYTES,
} from "@t3tools/contracts/teamRelayTunnel";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { MAX_STREAMS, makeTunnelForwarder } from "./tunnelForwarder.ts";
import {
  decodeFrame,
  encodeFrame,
  encodeJsonFrame,
  encodeWindowFrame,
  type TunnelFrame,
} from "./tunnelFrames.ts";

const BODY = Buffer.alloc(TUNNEL_INITIAL_WINDOW_BYTES * 2, "x");

const setup = (listener: NodeHttp.RequestListener) =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeHttp.Server>((resolve) => {
            const created = NodeHttp.createServer(listener);
            created.listen(0, "127.0.0.1", () => resolve(created));
          }),
      ),
      (created) =>
        Effect.promise(() => {
          created.closeAllConnections();
          return new Promise((resolve) => created.close(resolve));
        }),
    );
    const frames = yield* Queue.unbounded<TunnelFrame>();
    const forwarder = yield* Effect.acquireRelease(
      Effect.sync(() =>
        makeTunnelForwarder({
          host: "127.0.0.1",
          port: (server.address() as NodeNet.AddressInfo).port,
          send: (frame) => Queue.offerUnsafe(frames, decodeFrame(frame)!),
        }),
      ),
      (created) => Effect.sync(() => created.close()),
    );
    const open = (
      streamId: number,
      path: string,
      headers: ReadonlyArray<readonly [string, string]> = [["host", "relay.example"]],
      method = "GET",
    ) =>
      forwarder.receive(
        encodeJsonFrame(TUNNEL_FRAME.open, streamId, {
          method,
          path,
          headers,
          upgrade: false,
          prefix: "/tunnel/e/phone-1",
          clientIp: "203.0.113.7",
        }),
      );
    /** The next frame of one stream; frames of others are kept in `seen`. */
    const seen: TunnelFrame[] = [];
    const take = Queue.take(frames).pipe(
      Effect.tap((frame) => Effect.sync(() => seen.push(frame))),
    );
    const dataBytes = (streamId: number) =>
      seen
        .filter((frame) => frame.streamId === streamId && frame.type === TUNNEL_FRAME.data)
        .reduce((sum, frame) => sum + frame.payload.byteLength, 0);
    const until = (done: () => boolean) =>
      Effect.gen(function* () {
        while (!done()) yield* take;
      });
    const has = (streamId: number, type: number) =>
      seen.some((frame) => frame.streamId === streamId && frame.type === type);
    return { forwarder, open, seen, until, dataBytes, has };
  });

describe("tunnel forwarder", () => {
  it.live("stops reading a stream without credit, and other streams still finish", () =>
    Effect.gen(function* () {
      const { forwarder, open, seen, until, dataBytes, has } = yield* setup((request, response) =>
        response.end(request.url === "/big" ? BODY : "small"),
      );
      open(1, "/big");
      forwarder.receive(encodeFrame(TUNNEL_FRAME.end, 1));
      yield* until(() => dataBytes(1) >= TUNNEL_INITIAL_WINDOW_BYTES);

      open(2, "/small");
      forwarder.receive(encodeFrame(TUNNEL_FRAME.end, 2));
      yield* until(() => has(2, TUNNEL_FRAME.end));
      expect(dataBytes(1)).toBe(TUNNEL_INITIAL_WINDOW_BYTES);

      forwarder.receive(encodeWindowFrame(1, 1000));
      open(3, "/small");
      forwarder.receive(encodeFrame(TUNNEL_FRAME.end, 3));
      yield* until(() => has(3, TUNNEL_FRAME.end));
      expect(dataBytes(1)).toBe(TUNNEL_INITIAL_WINDOW_BYTES + 1000);
      expect(has(1, TUNNEL_FRAME.end)).toBe(false);

      forwarder.receive(encodeWindowFrame(1, BODY.byteLength));
      yield* until(() => has(1, TUNNEL_FRAME.end));
      expect(dataBytes(1)).toBe(BODY.byteLength);
      expect(Math.max(...seen.map((frame) => frame.payload.byteLength))).toBeLessThanOrEqual(
        TUNNEL_MAX_DATA_BYTES,
      );
    }).pipe(Effect.scoped),
  );

  it.live("gives credit back for every body byte it passes on", () =>
    Effect.gen(function* () {
      const { forwarder, open, seen, until, has } = yield* setup((request, response) => {
        let received = 0;
        request.on("data", (chunk: Buffer) => (received += chunk.byteLength));
        request.on("end", () => response.end(String(received)));
      });
      open(1, "/upload", [["host", "relay.example"]], "POST");
      const granted = () =>
        seen
          .filter((frame) => frame.type === TUNNEL_FRAME.window)
          .reduce((sum, frame) => sum + frame.payload.readUInt32BE(0), 0);
      let sent = 0;
      while (sent < BODY.byteLength) {
        forwarder.receive(
          encodeFrame(TUNNEL_FRAME.data, 1, BODY.subarray(sent, sent + TUNNEL_MAX_DATA_BYTES)),
        );
        sent += TUNNEL_MAX_DATA_BYTES;
        yield* until(() => granted() === sent);
      }
      forwarder.receive(encodeFrame(TUNNEL_FRAME.end, 1));
      yield* until(() => has(1, TUNNEL_FRAME.end));
      const body = seen.filter((frame) => frame.type === TUNNEL_FRAME.data);
      expect(Buffer.concat(body.map((frame) => frame.payload)).toString()).toBe(
        String(BODY.byteLength),
      );
    }).pipe(Effect.scoped),
  );

  it.live("replaces forwarded headers a client sent, whatever their case", () =>
    Effect.gen(function* () {
      const { forwarder, open, seen, until, has } = yield* setup((request, response) =>
        response.end(JSON.stringify(request.headers)),
      );
      open(1, "/", [
        ["Host", "relay.example"],
        ["X-Forwarded-For", "127.0.0.1"],
        ["x-forwarded-proto", "http"],
        ["X-Forwarded-Prefix", ""],
        ["Transfer-Encoding", "chunked"],
      ]);
      forwarder.receive(encodeFrame(TUNNEL_FRAME.end, 1));
      yield* until(() => has(1, TUNNEL_FRAME.end));
      const body = seen.find((frame) => frame.type === TUNNEL_FRAME.data)!;
      expect(JSON.parse(body.payload.toString("utf8"))).toMatchObject({
        host: "relay.example",
        "x-forwarded-for": "203.0.113.7",
        "x-forwarded-proto": "https",
        "x-forwarded-prefix": "/tunnel/e/phone-1",
      });
    }).pipe(Effect.scoped),
  );

  it.live("keeps a GET's body from being read as another request", () =>
    Effect.gen(function* () {
      const asked: string[] = [];
      const { forwarder, open, until, has } = yield* setup((request, response) => {
        asked.push(request.url!);
        request.resume().on("end", () => response.end());
      });
      open(1, "/first");
      const smuggled = Buffer.from("GET /second HTTP/1.1\r\nhost: relay.example\r\n\r\n");
      forwarder.receive(encodeFrame(TUNNEL_FRAME.data, 1, smuggled));
      forwarder.receive(encodeFrame(TUNNEL_FRAME.end, 1));
      yield* until(() => has(1, TUNNEL_FRAME.end));
      expect(asked).toEqual(["/first"]);
    }).pipe(Effect.scoped),
  );

  it.live("refuses more open requests than its limit, and takes one again after", () =>
    Effect.gen(function* () {
      const { forwarder, open, until, has } = yield* setup(() => undefined);
      for (let id = 1; id <= MAX_STREAMS + 1; id++) open(id, "/held");
      yield* until(() => has(MAX_STREAMS + 1, TUNNEL_FRAME.reset));
      expect(has(MAX_STREAMS, TUNNEL_FRAME.reset)).toBe(false);
      forwarder.receive(encodeJsonFrame(TUNNEL_FRAME.reset, 1, { reason: "" }));
      open(MAX_STREAMS + 2, "/not valid");
      open(MAX_STREAMS + 3, "/held");
      forwarder.receive(encodeFrame(TUNNEL_FRAME.end, MAX_STREAMS + 3));
      yield* until(() => has(MAX_STREAMS + 2, TUNNEL_FRAME.reset));
      expect(has(MAX_STREAMS + 3, TUNNEL_FRAME.reset)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.live("resets a request the listener can't be asked, and one it drops", () =>
    Effect.gen(function* () {
      const { open, until, has } = yield* setup((_request, response) => {
        response.write("partial");
        response.destroy();
      });
      open(1, "/not valid");
      open(2, "/dropped");
      yield* until(() => has(1, TUNNEL_FRAME.reset) && has(2, TUNNEL_FRAME.reset));
    }).pipe(Effect.scoped),
  );
});
