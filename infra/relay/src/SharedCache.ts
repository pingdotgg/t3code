import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const CACHE_NAME = "t3code-relay";
// Postgres answers in about 15 ms, so waiting longer than this for the cache is never worth it.
const CACHE_TIMEOUT = "250 millis";

/**
 * Short-lived values shared by the Worker isolates in one data center. A client's requests rarely
 * reach the same isolate twice, so per-isolate memory almost never holds a per-client value.
 * Entries can vanish early, and a slow or failed read is a miss, so callers need a source of truth.
 */
export class SharedCache extends Context.Service<
  SharedCache,
  {
    readonly get: (key: string) => Effect.Effect<string | undefined>;
    readonly put: (key: string, value: string, ttlSeconds: number) => Effect.Effect<void>;
  }
>()("t3code-relay/SharedCache") {}

class SharedCacheError extends Schema.TaggedError<SharedCacheError>()("SharedCacheError", {
  operation: Schema.Literals(["read", "write"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Shared cache ${this.operation} failed`;
  }
}

/** Cloudflare's Cache API. `origin` only namespaces the keys; nothing is served from these URLs. */
export const layerCloudflare = (origin: string) => {
  const urlFor = (key: string) => new URL(`/.shared-cache/${encodeURIComponent(key)}`, origin).href;
  return Layer.succeed(SharedCache, {
    get: Effect.fnUntraced(function* (key) {
      return yield* Effect.tryPromise({
        try: async () => {
          const cache = await caches.open(CACHE_NAME);
          return await (await cache.match(urlFor(key)))?.text();
        },
        catch: (cause) => new SharedCacheError({ operation: "read", cause }),
      }).pipe(
        Effect.timeout(CACHE_TIMEOUT),
        Effect.catch((error) => Effect.logWarning(error.message, error).pipe(Effect.as(undefined))),
      );
    }),
    put: Effect.fnUntraced(function* (key, value, ttlSeconds) {
      yield* Effect.tryPromise({
        try: async () => {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(
            urlFor(key),
            new Response(value, { headers: { "cache-control": `max-age=${ttlSeconds}` } }),
          );
        },
        catch: (cause) => new SharedCacheError({ operation: "write", cause }),
      }).pipe(
        Effect.timeout(CACHE_TIMEOUT),
        Effect.catch((error) => Effect.logWarning(error.message, error)),
      );
    }),
  });
};
