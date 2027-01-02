import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Gzip, constants } from "minizlib";

// Cloudflare closes idle streams after about 100 seconds.
const HEARTBEAT_INTERVAL = Duration.seconds(20);

// Yield between blocks of a large snapshot so other requests can run.
const GZIP_CHUNK_BYTES = 64 * 1024;

// Async zlib shares the filesystem worker pool. Flush synchronously so events
// and heartbeats still reach the reader when file reads stall.
const gzipEvents = (events: Stream.Stream<Uint8Array>) =>
  Stream.suspend(() => {
    const gzip = new Gzip({ level: 3, flush: constants.Z_SYNC_FLUSH });
    return events.pipe(
      Stream.concat(Stream.succeed(null)),
      Stream.mapEffect(
        Effect.fnUntraced(function* (bytes) {
          if (bytes === null) return gzip.end().read();
          for (let offset = 0; offset < bytes.length; offset += GZIP_CHUNK_BYTES) {
            if (offset > 0) yield* Effect.yieldNow;
            gzip.write(bytes.subarray(offset, offset + GZIP_CHUNK_BYTES));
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
  return HttpServerResponse.stream(gzip ? gzipEvents(body) : body, {
    contentType: "text/event-stream",
    headers: {
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
      vary: "Accept-Encoding",
      ...(gzip ? { "content-encoding": "gzip" } : {}),
    },
  });
});
