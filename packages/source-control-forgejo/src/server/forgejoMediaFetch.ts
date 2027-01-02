import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { forgejoMediaUrl } from "../shared/forgejoMedia.ts";

import * as ForgejoCli from "./ForgejoCli.ts";

const MAX_REDIRECTS = 3;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
const TOKEN_TTL = Duration.minutes(5);
/** A missing login is asked again soon, so a fresh `gt auth login` applies. */
const MISSING_TTL = Duration.seconds(10);

export const make = Effect.gen(function* () {
  const cli = yield* ForgejoCli.ForgejoCli;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);

  // Keyed by the URL above `/attachments/`, so the images of one body share a lookup.
  const tokens = yield* Cache.makeWith(
    (base: string) => cli.getToken(base).pipe(Effect.map(Redacted.make), Effect.option),
    {
      capacity: 32,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && Option.isSome(exit.value) ? TOKEN_TTL : MISSING_TTL,
    },
  );

  /**
   * Follows redirects by hand so the token reaches only its server, not object storage.
   * Untraced because the `fetchMedia` span already covers it.
   */
  const fetchWithToken = Effect.fnUntraced(function* (
    request: SourceControlMediaRequest,
    token: Redacted.Redacted<string>,
  ) {
    const server = new URL(request.url);
    let target = server;
    for (let hop = 0; ; hop += 1) {
      const response: HttpClientResponse.HttpClientResponse = yield* httpClient
        .execute(
          HttpClientRequest.get(target.href).pipe(
            HttpClientRequest.setHeaders({
              ...request.headers,
              // The bytes are streamed straight through, so never let an encoding layer in.
              "accept-encoding": "identity",
              ...(target.origin === server.origin
                ? { authorization: `token ${Redacted.value(token)}` }
                : {}),
            }),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
          // A redirect's signed query grants access; keep it out of tracing spans.
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        );
      if (response.status === 304 || response.status < 300 || response.status >= 400) {
        return response;
      }
      const location = response.headers.location;
      if (!location || hop >= MAX_REDIRECTS) return null;
      const next = URL.parse(location, target);
      if (
        next === null ||
        (next.protocol !== "https:" && next.protocol !== target.protocol) ||
        next.username ||
        next.password
      ) {
        return null;
      }
      target = next;
    }
  });

  return Effect.fn("ForgejoMediaFetch.fetchMedia")(function* (request: SourceControlMediaRequest) {
    const media = forgejoMediaUrl(new URL(request.url));
    if (media === null) return null;
    const base = media.fetchUrl.slice(0, media.fetchUrl.lastIndexOf("/attachments/"));
    // Anyone can write a URL into a body, so only a server the user is signed in to is ever asked.
    const token = yield* Cache.get(tokens, base);
    if (Option.isNone(token)) return null;
    let response = yield* fetchWithToken(request, token.value);
    if (response?.status === 401) {
      // An OAuth token expires sooner than the cache; the CLI renews it when asked again.
      yield* Cache.invalidate(tokens, base);
      const renewed = yield* Cache.get(tokens, base);
      if (Option.isSome(renewed)) response = yield* fetchWithToken(request, renewed.value);
    }
    // A refused token must not hide a public image, which the client can load without one.
    return response?.status === 401 || response?.status === 403 ? null : response;
  });
});
