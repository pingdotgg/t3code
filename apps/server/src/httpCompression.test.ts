// oxlint-disable effecttsgo/node-builtin-import -- Inspects raw HTTP Content-Encoding bytes and incremental stream flush before stream close.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { eventStreamResponse } from "./eventStreamResponse.ts";
import * as ServerHttp from "./http.ts";

class HttpCompressionTestError extends Schema.TaggedError<HttpCompressionTestError>()(
  "HttpCompressionTestError",
  { cause: Schema.Defect() },
) {}

interface RawHttpResult {
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Buffer;
}

const rawGet = (url: string, headers: Record<string, string>) =>
  Effect.tryPromise({
    try: () =>
      new Promise<RawHttpResult>((resolve, reject) => {
        const request = NodeHttp.get(
          url,
          { agent: false, headers: { connection: "close", ...headers } },
          (response) => {
            const chunks: Array<Buffer> = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.once("error", reject);
            response.once("end", () => {
              resolve({
                status: response.statusCode ?? 0,
                headers: response.headers,
                body: Buffer.concat(chunks),
              });
            });
          },
        );
        request.once("error", reject);
      }),
    catch: (cause) => new HttpCompressionTestError({ cause }),
  });

const decompressStreamFor = (encoding: "zstd" | "br" | "gzip") => {
  switch (encoding) {
    case "zstd":
      return NodeZlib.createZstdDecompress();
    case "br":
      return NodeZlib.createBrotliDecompress();
    case "gzip":
      return NodeZlib.createGunzip();
  }
};

const decompressSyncFor = (encoding: "zstd" | "br" | "gzip", body: Buffer) => {
  switch (encoding) {
    case "zstd":
      return NodeZlib.zstdDecompressSync(body);
    case "br":
      return NodeZlib.brotliDecompressSync(body);
    case "gzip":
      return NodeZlib.gunzipSync(body);
  }
};

describe("HTTP compression and SSE stream delivery", () => {
  it.effect("negotiates br ahead of zstd and gzip and respects the 512 B minSize threshold", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const largeJson = JSON.stringify({
          entries: Array.from({ length: 40 }, (_, index) => ({
            id: `entry-${index}`,
            message: "Repeated diagnostic payload for HTTP compression verification.",
          })),
        });
        const smallJson = JSON.stringify({ ok: true });
        expect(Buffer.byteLength(largeJson)).toBeGreaterThan(2048);
        expect(Buffer.byteLength(smallJson)).toBeLessThan(512);

        const layerRoutes = Layer.mergeAll(
          HttpRouter.add(
            "GET",
            "/large",
            HttpServerResponse.text(largeJson, { contentType: "application/json" }),
          ),
          HttpRouter.add(
            "GET",
            "/small",
            HttpServerResponse.text(smallJson, { contentType: "application/json" }),
          ),
          ServerHttp.layerHttpCompression,
        ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));

        const services = yield* Layer.build(
          HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const address = Context.get(services, HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
        const baseUrl = `http://127.0.0.1:${address.port}`;

        for (const [acceptEncoding, expectedEncoding] of [
          ["zstd, br, gzip, deflate", "br"],
          ["zstd, gzip, deflate", "zstd"],
          ["gzip, deflate", "gzip"],
        ] as const) {
          const response = yield* rawGet(`${baseUrl}/large`, {
            "accept-encoding": acceptEncoding,
          });
          expect(response.status).toBe(200);
          expect(response.headers["content-encoding"]).toBe(expectedEncoding);
          expect(response.body.byteLength).toBeLessThan(Buffer.byteLength(largeJson));
          expect(decompressSyncFor(expectedEncoding, response.body).toString("utf8")).toBe(
            largeJson,
          );
        }

        const identity = yield* rawGet(`${baseUrl}/large`, { "accept-encoding": "identity" });
        expect(identity.status).toBe(200);
        expect(identity.headers["content-encoding"]).toBeUndefined();
        expect(identity.body.toString("utf8")).toBe(largeJson);

        const small = yield* rawGet(`${baseUrl}/small`, {
          "accept-encoding": "zstd, br, gzip",
        });
        expect(small.status).toBe(200);
        expect(small.headers["content-encoding"]).toBeUndefined();
        expect(small.body.toString("utf8")).toBe(smallJson);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps SSE no-transform so relays and proxies cannot buffer it and flushes events before EOF",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const EventPayload = Schema.Struct({ seq: Schema.Number, text: Schema.String });
          const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(EventPayload));
          const events = yield* Queue.unbounded<typeof EventPayload.Type, Cause.Done>();

          const layerRoutes = Layer.mergeAll(
            HttpRouter.add(
              "GET",
              "/events",
              Effect.sync(() => eventStreamResponse(Stream.fromQueue(events), encodeEvent)),
            ),
            ServerHttp.layerHttpCompression,
          ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));

          const services = yield* Layer.build(
            HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
              Layer.provideMerge(NodeHttpServer.layerTest),
            ),
          );
          const address = Context.get(services, HttpServer.HttpServer).address;
          if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
          const url = `http://127.0.0.1:${address.port}/events`;

          const receivedFrames = yield* Queue.unbounded<string, Cause.Done>();
          const first = { seq: 1, text: "incremental-sse-chunk ".repeat(24) };
          yield* Queue.offer(events, first);

          const request = NodeHttp.get(url, {
            agent: false,
            headers: { "accept-encoding": "identity" },
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => request.destroy()));

          const response = yield* Effect.tryPromise({
            try: () =>
              new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
                request.once("response", resolve);
                request.once("error", reject);
              }),
            catch: (cause) => new HttpCompressionTestError({ cause }),
          });
          expect(response.statusCode).toBe(200);
          expect(response.headers["content-encoding"]).toBeUndefined();
          expect(response.headers["cache-control"]).toBe("no-store, no-transform");
          expect(response.headers["x-accel-buffering"]).toBe("no");

          let buffer = "";
          response.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            for (;;) {
              const delimiter = buffer.indexOf("\n\n");
              if (delimiter === -1) break;
              const frame = buffer.slice(0, delimiter);
              buffer = buffer.slice(delimiter + 2);
              if (!frame.startsWith(":")) {
                Queue.offerUnsafe(receivedFrames, frame);
              }
            }
          });
          response.once("end", () => {
            Queue.endUnsafe(receivedFrames);
          });

          const firstFrame = yield* Queue.take(receivedFrames);
          expect(firstFrame).toBe(`data: ${JSON.stringify(first)}`);

          const second = { seq: 2, text: "still-open" };
          yield* Queue.offer(events, second);
          const secondFrame = yield* Queue.take(receivedFrames);
          expect(secondFrame).toBe(`data: ${JSON.stringify(second)}`);

          yield* Queue.end(events);
          const rest = yield* Stream.runCollect(Stream.fromQueue(receivedFrames));
          expect(rest).toEqual([]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["zstd", "br", "gzip"] as const)(
    "compresses SSE with %s while keeping no-transform and flushing each event before EOF",
    (encoding) =>
      Effect.scoped(
        Effect.gen(function* () {
          const EventPayload = Schema.Struct({ seq: Schema.Number, text: Schema.String });
          const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(EventPayload));
          const events = yield* Queue.unbounded<typeof EventPayload.Type, Cause.Done>();

          const layerRoutes = Layer.mergeAll(
            HttpRouter.add(
              "GET",
              "/events",
              Effect.sync(() => eventStreamResponse(Stream.fromQueue(events), encodeEvent)),
            ),
            ServerHttp.layerHttpCompression,
          ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));

          const services = yield* Layer.build(
            HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
              Layer.provideMerge(NodeHttpServer.layerTest),
            ),
          );
          const address = Context.get(services, HttpServer.HttpServer).address;
          if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
          const url = `http://127.0.0.1:${address.port}/events`;

          const receivedFrames = yield* Queue.unbounded<string, Cause.Done>();
          const first = { seq: 1, text: "incremental-sse-chunk ".repeat(24) };
          yield* Queue.offer(events, first);

          const request = NodeHttp.get(url, {
            agent: false,
            headers: { "accept-encoding": encoding },
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => request.destroy()));

          const response = yield* Effect.tryPromise({
            try: () =>
              new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
                request.once("response", resolve);
                request.once("error", reject);
              }),
            catch: (cause) => new HttpCompressionTestError({ cause }),
          });
          expect(response.statusCode).toBe(200);
          expect(response.headers["content-encoding"]).toBe(encoding);
          expect(response.headers["cache-control"]).toBe("no-store, no-transform");
          expect(response.headers["x-accel-buffering"]).toBe("no");
          expect(response.headers.vary?.toLowerCase()).toContain("accept-encoding");

          let compressedBytes = 0;
          response.on("data", (chunk: Buffer) => {
            compressedBytes += chunk.byteLength;
          });
          const decompressor = decompressStreamFor(encoding);
          let buffer = "";
          decompressor.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            for (;;) {
              const delimiter = buffer.indexOf("\n\n");
              if (delimiter === -1) break;
              const frame = buffer.slice(0, delimiter);
              buffer = buffer.slice(delimiter + 2);
              if (!frame.startsWith(":")) {
                Queue.offerUnsafe(receivedFrames, frame);
              }
            }
          });
          decompressor.once("end", () => {
            Queue.endUnsafe(receivedFrames);
          });
          response.pipe(decompressor);

          expect(yield* Queue.take(receivedFrames)).toBe(`data: ${JSON.stringify(first)}`);

          const second = { seq: 2, text: "still-open" };
          yield* Queue.offer(events, second);
          expect(yield* Queue.take(receivedFrames)).toBe(`data: ${JSON.stringify(second)}`);

          yield* Queue.end(events);
          const rest = yield* Stream.runCollect(Stream.fromQueue(receivedFrames));
          expect(rest).toEqual([]);
          const rawBytes =
            Buffer.byteLength(`data: ${JSON.stringify(first)}\n\n`) +
            Buffer.byteLength(`data: ${JSON.stringify(second)}\n\n`);
          expect(compressedBytes).toBeLessThan(rawBytes);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["zstd", "br", "gzip"] as const)(
    "compresses streamed responses with %s and flushes chunks incrementally before EOF",
    (encoding) =>
      Effect.scoped(
        Effect.gen(function* () {
          const chunks = yield* Queue.unbounded<string, Cause.Done>();

          const layerRoutes = Layer.mergeAll(
            HttpRouter.add(
              "GET",
              "/stream",
              Effect.sync(() =>
                HttpServerResponse.stream(Stream.fromQueue(chunks).pipe(Stream.encodeText), {
                  contentType: "text/plain",
                }),
              ),
            ),
            ServerHttp.layerHttpCompression,
          ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));

          const services = yield* Layer.build(
            HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
              Layer.provideMerge(NodeHttpServer.layerTest),
            ),
          );
          const address = Context.get(services, HttpServer.HttpServer).address;
          if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
          const url = `http://127.0.0.1:${address.port}/stream`;

          const receivedLines = yield* Queue.unbounded<string, Cause.Done>();
          const firstLine = JSON.stringify({ seq: 1, text: "streamed-chunk ".repeat(24) });
          yield* Queue.offer(chunks, `${firstLine}\n`);

          const request = NodeHttp.get(url, {
            agent: false,
            headers: { "accept-encoding": encoding },
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => request.destroy()));

          const response = yield* Effect.tryPromise({
            try: () =>
              new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
                request.once("response", resolve);
                request.once("error", reject);
              }),
            catch: (cause) => new HttpCompressionTestError({ cause }),
          });
          expect(response.statusCode).toBe(200);
          expect(response.headers["content-encoding"]).toBe(encoding);

          const decompressor = decompressStreamFor(encoding);
          let buffer = "";
          decompressor.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            for (;;) {
              const delimiter = buffer.indexOf("\n");
              if (delimiter === -1) break;
              const line = buffer.slice(0, delimiter);
              buffer = buffer.slice(delimiter + 1);
              Queue.offerUnsafe(receivedLines, line);
            }
          });
          decompressor.once("end", () => {
            Queue.endUnsafe(receivedLines);
          });
          response.pipe(decompressor);

          expect(yield* Queue.take(receivedLines)).toBe(firstLine);

          const secondLine = JSON.stringify({ seq: 2, text: "still-open" });
          yield* Queue.offer(chunks, `${secondLine}\n`);
          expect(yield* Queue.take(receivedLines)).toBe(secondLine);

          yield* Queue.end(chunks);
          const rest = yield* Stream.runCollect(Stream.fromQueue(receivedLines));
          expect(rest).toEqual([]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

// Blocks each of Node's 4 default libuv workers in open() on a FIFO, as a pending macOS privacy prompt does.
const wedgeLibuvPool = Effect.acquireRelease(
  Effect.sync(() => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-libuv-wedge-"));
    const fifos = Array.from({ length: 4 }, (_, index) => NodePath.join(dir, `fifo-${index}`));
    for (const fifo of fifos) NodeChildProcess.execFileSync("mkfifo", [fifo]);
    for (const fifo of fifos) NodeFS.open(fifo, "r", () => {});
    return { dir, fifos };
  }),
  ({ dir, fifos }) =>
    Effect.sync(() => {
      // Opening read-write never blocks on Linux and releases the parked reader.
      for (const fifo of fifos) NodeFS.closeSync(NodeFS.openSync(fifo, "r+"));
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }),
);

const status = (url: string, headers: Record<string, string>) =>
  Effect.callback<number>((resume) => {
    const request = NodeHttp.get(url, { agent: false, headers }, (response) => {
      response.resume();
      response.once("end", () => resume(Effect.succeed(response.statusCode ?? 0)));
    });
    request.once("error", () => {});
    return Effect.sync(() => request.destroy());
  });

describe("HTTP compression with a starved libuv pool", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "still answers /.well-known/t3/environment to clients that accept gzip",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const descriptor = JSON.stringify({
            capabilities: Array.from({ length: 40 }, (_, index) => `capability-${index}`),
            label: "Environment descriptor large enough to cross the 512 B minSize threshold",
          });
          expect(Buffer.byteLength(descriptor)).toBeGreaterThan(512);

          const layerRoutes = Layer.mergeAll(
            HttpRouter.add(
              "GET",
              "/.well-known/t3/environment",
              HttpServerResponse.text(descriptor, { contentType: "application/json" }),
            ),
            ServerHttp.layerHttpCompression,
          ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));
          const services = yield* Layer.build(
            HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
              Layer.provideMerge(NodeHttpServer.layerTest),
            ),
          );
          const address = Context.get(services, HttpServer.HttpServer).address;
          if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
          const url = `http://127.0.0.1:${address.port}/.well-known/t3/environment`;

          yield* wedgeLibuvPool;
          const plain = yield* status(url, {}).pipe(Effect.timeoutOption("2 seconds"));
          expect(Option.getOrUndefined(plain)).toBe(200);
          const gzip = yield* status(url, { "accept-encoding": "gzip" }).pipe(
            Effect.timeoutOption("2 seconds"),
          );
          expect(Option.getOrUndefined(gzip)).toBe(200);
        }),
      ),
  );
});
