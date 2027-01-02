import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Gunzip, Gzip, constants } from "minizlib";

import { loadUndici } from "./outboundHttp.ts";

// Cloudflare closes idle streams after about 100 seconds.
const HEARTBEAT_INTERVAL = Duration.seconds(20);

// Yield between blocks of a large snapshot so other requests can run.
const GZIP_CHUNK_BYTES = 64 * 1024;

// Async zlib shares the filesystem worker pool. Flush synchronously so events
// and heartbeats still reach the reader when file reads stall.
const gzipStream = <E>(events: Stream.Stream<Uint8Array, E>, mode: "encode" | "decode") =>
  Stream.suspend(() => {
    const gzip =
      mode === "encode" ? new Gzip({ level: 3, flush: constants.Z_SYNC_FLUSH }) : new Gunzip({});
    const write = (chunk: Uint8Array | null) =>
      Effect.try({
        try: () => (chunk === null ? gzip.end() : gzip.write(chunk)),
        catch: (cause) => new Cause.UnknownError(cause, `Failed to ${mode} gzip event stream`),
      });
    return events.pipe(
      Stream.concat(Stream.succeed(null)),
      Stream.mapEffect(
        Effect.fnUntraced(function* (bytes) {
          if (bytes === null) {
            yield* write(null);
          } else {
            for (let offset = 0; offset < bytes.length; offset += GZIP_CHUNK_BYTES) {
              if (offset > 0) yield* Effect.yieldNow;
              yield* write(bytes.subarray(offset, offset + GZIP_CHUNK_BYTES));
            }
          }
          return gzip.read();
        }),
      ),
      Stream.filter((bytes) => bytes !== null),
      Stream.ensuring(Effect.sync(() => gzip.close())),
    );
  });

/** Server-sent events with a heartbeat, never cached or buffered on the way. */
export const eventStreamResponse = Effect.fn("Http.eventStreamResponse")(function* <A>(
  events: Stream.Stream<A>,
  encode: (event: A) => Effect.Effect<string, Schema.SchemaError>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  // Browsers and peer fetch offer bare gzip. Keep the plain stream for other offers.
  const gzip = request.headers["accept-encoding"]
    ?.split(",")
    .some((coding) => coding.trim().toLowerCase() === "gzip");
  const data = events.pipe(
    Stream.mapEffect((event) =>
      encode(event).pipe(
        Effect.map((json) => [`data: ${json}\n\n`]),
        // The reader misses one update instead of the whole stream.
        Effect.catch(() =>
          Effect.logWarning("Dropped a stream event that failed to encode.").pipe(Effect.as([])),
        ),
      ),
    ),
    Stream.flattenIterable,
  );
  const heartbeat = Stream.tick(HEARTBEAT_INTERVAL).pipe(Stream.map(() => ": ping\n\n"));
  const body = data.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText);
  return HttpServerResponse.stream(gzip ? gzipStream(body, "encode") : body, {
    contentType: "text/event-stream",
    headers: {
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
      vary: "Accept-Encoding",
      ...(gzip ? { "content-encoding": "gzip" } : {}),
    },
  });
});

// Fetch would send gzip decoding back to the filesystem worker pool. Request
// the raw stream through the same global dispatcher and decode it here.
export const eventStreamClient = Effect.gen(function* () {
  const client = yield* NodeHttpClient.makeUndici.pipe(
    Effect.provideService(NodeHttpClient.Dispatcher, loadUndici().getGlobalDispatcher()),
  );
  return client.pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("accept-encoding", "gzip")),
    HttpClient.followRedirects(20),
  );
});

export const readEventStream = (response: HttpClientResponse.HttpClientResponse) =>
  response.headers["content-encoding"]?.toLowerCase() === "gzip"
    ? gzipStream(response.stream, "decode")
    : response.stream;
