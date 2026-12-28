import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { pageHeaders } from "./html.ts";
import * as Incidents from "./Incidents.ts";
import { renderStatus, renderUnknown, statusJson } from "./publicPage.ts";
import * as Uptime from "./Uptime.ts";

/** Browsers always revalidate, so a reload is never older than the shared copy. */
const CACHE_CONTROL = "public, max-age=0, s-maxage=15";

const jsonHeaders = {
  "content-type": "application/json; charset=utf-8",
  // The web app and the desktop app read this from other origins.
  "access-control-allow-origin": "*",
};

/** Serves the read-only site. It never writes, so nothing here needs a sign-in. */
export const handle = Effect.fn("StatusPage.handle")(function* (
  request: Request,
  { cache, adminUrl }: { readonly cache: Pick<Cache, "match" | "put">; readonly adminUrl: string },
) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const url = new URL(request.url);
  if (/^\/admin\/?$/.test(url.pathname)) return Response.redirect(adminUrl, 302);
  if (url.pathname !== "/" && url.pathname !== "/status.json") {
    return new Response("Not found", { status: 404 });
  }

  // One key per path: a query string must not reach the database.
  const key = url.origin + url.pathname;
  const cached = yield* Effect.promise(() => cache.match(key));
  if (cached) return cached;

  const now = yield* Clock.currentTimeMillis;
  const incidents = yield* Incidents.Incidents;
  const uptime = yield* Uptime.Uptime;
  const read = yield* Effect.all([incidents.list, uptime.list], { concurrency: 2 }).pipe(
    Effect.tapError((error) => Effect.logError(error.message, { cause: error.cause })),
    Effect.option,
  );
  const known = read._tag === "Some";
  const response =
    url.pathname === "/"
      ? new Response(known ? renderStatus(...read.value, now) : renderUnknown(now), {
          status: known ? 200 : 503,
          headers: { ...pageHeaders("'none'"), "cache-control": CACHE_CONTROL },
        })
      : Response.json(known ? statusJson(...read.value) : statusJson([], []), {
          status: known ? 200 : 503,
          headers: { ...jsonHeaders, "cache-control": CACHE_CONTROL },
        });
  yield* Effect.promise(() => cache.put(key, response.clone()));
  return response;
});
