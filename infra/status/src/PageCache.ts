import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** Cloudflare's shared cache. The page works without it, so a failure only costs a database read. */
export class PageCache extends Context.Service<
  PageCache,
  {
    readonly get: (
      url: string,
    ) => Effect.Effect<Option.Option<HttpServerResponse.HttpServerResponse>>;
    readonly set: (
      url: string,
      response: HttpServerResponse.HttpServerResponse,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/status/PageCache") {}

class PageCacheError extends Schema.TaggedError<PageCacheError>()("PageCacheError", {
  operation: Schema.Literals(["read", "write"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Page cache ${this.operation} failed.`;
  }
}

const make = Effect.sync(() => {
  const attempt = <A>(operation: PageCacheError["operation"], run: (cache: Cache) => Promise<A>) =>
    Effect.tryPromise({
      try: () => caches.open("status").then(run),
      catch: (cause) => new PageCacheError({ operation, cause }),
    }).pipe(
      Effect.tapError((error) => Effect.logWarning(error.message, { cause: error.cause })),
      Effect.option,
    );

  return PageCache.of({
    get: Effect.fn("PageCache.get")(function* (url) {
      const hit = yield* attempt("read", (cache) => cache.match(url));
      return hit.pipe(Option.flatMap(Option.fromNullishOr), Option.map(HttpServerResponse.fromWeb));
    }),
    set: Effect.fn("PageCache.set")(function* (url, response) {
      yield* attempt("write", (cache) => cache.put(url, HttpServerResponse.toWeb(response)));
    }),
  });
});

export const layer = Layer.effect(PageCache, make);
