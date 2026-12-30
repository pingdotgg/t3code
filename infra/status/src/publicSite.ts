import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { renderFeed } from "./feed.ts";
import { pageHeaders } from "./html.ts";
import * as Incidents from "./Incidents.ts";
import * as PageCache from "./PageCache.ts";
import { renderStatus, renderUnknown, statusJson } from "./publicPage.ts";
import * as Uptime from "./Uptime.ts";

/** Browsers always revalidate, so a reload is never older than the shared copy. */
const CACHE_CONTROL = "public, max-age=0, s-maxage=15";

const answer = Effect.fn("StatusPage.answer")(function* (path: "/" | "/status.json") {
  const now = yield* Clock.currentTimeMillis;
  const incidents = yield* Incidents.Incidents;
  const uptime = yield* Uptime.Uptime;
  const read = yield* Effect.all([incidents.list, uptime.list], { concurrency: 2 }).pipe(
    Effect.tapError((error) => Effect.logError(error.message, { cause: error.cause })),
    Effect.option,
  );
  const status = Option.isSome(read) ? 200 : 503;
  if (path === "/") {
    const markup = Option.match(read, {
      onNone: () => renderUnknown(now),
      onSome: ([open, services]) => renderStatus(open, services, now),
    });
    return HttpServerResponse.text(markup, {
      status,
      headers: { ...pageHeaders("'none'"), "cache-control": CACHE_CONTROL },
    });
  }
  const [open, services] = Option.getOrElse(read, () => [[], []] as const);
  return HttpServerResponse.jsonUnsafe(statusJson(open, services), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // The web app and the desktop app read this from other origins.
      "access-control-allow-origin": "*",
      "cache-control": CACHE_CONTROL,
    },
  });
});

const answerFeed = Effect.fn("StatusPage.answerFeed")(function* () {
  const now = yield* Clock.currentTimeMillis;
  const incidents = yield* Incidents.Incidents;
  return yield* incidents.posted.pipe(
    Effect.map((updates) =>
      HttpServerResponse.text(renderFeed(updates, now), {
        headers: {
          "content-type": "application/atom+xml; charset=utf-8",
          "cache-control": CACHE_CONTROL,
        },
      }),
    ),
    Effect.tapError((error) => Effect.logError(error.message, { cause: error.cause })),
    // Not an empty feed: a reader would drop the entries it has and announce them again later.
    Effect.orElseSucceed(() =>
      HttpServerResponse.text("The feed is unavailable right now.", {
        status: 503,
        headers: { "cache-control": CACHE_CONTROL },
      }),
    ),
  );
});

/** Serves the read-only site. It never writes, so nothing here needs a sign-in. */
export const handle = Effect.fn("StatusPage.handle")(function* (options: {
  readonly adminUrl: string;
}) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return HttpServerResponse.text("Method not allowed", {
      status: 405,
      headers: { allow: "GET, HEAD" },
    });
  }
  const { origin, pathname } = new URL(request.originalUrl);
  if (/^\/admin\/?$/.test(pathname)) return HttpServerResponse.redirect(options.adminUrl);
  if (pathname !== "/" && pathname !== "/status.json" && pathname !== "/feed.xml") {
    return HttpServerResponse.text("Not found", { status: 404 });
  }

  const cache = yield* PageCache.PageCache;
  // One key per path: a query string must not reach the database.
  const key = origin + pathname;
  const cached = yield* cache.get(key);
  if (Option.isSome(cached)) {
    // Cloudflare raises a stored `max-age` to the zone's browser TTL, which is four hours.
    return HttpServerResponse.setHeader(cached.value, "cache-control", CACHE_CONTROL);
  }
  const response = yield* pathname === "/feed.xml" ? answerFeed() : answer(pathname);
  yield* cache.set(key, response);
  return response;
});
