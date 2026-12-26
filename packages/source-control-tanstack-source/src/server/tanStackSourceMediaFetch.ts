import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Credentials from "./TanStackSourceCredentials.ts";
import * as Hosts from "./tanStackSourceHosts.ts";

const MAX_REDIRECTS = 3;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };

/** The token only goes to Source itself, never to a host a redirect names. */
const sourceHost = (url: URL) =>
  url.protocol === "https:" && url.port === "" ? Hosts.tanStackSourceHost(url.hostname) : null;

export const make = Effect.gen(function* () {
  const credentials = yield* Credentials.TanStackSourceCredentials;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);

  return Effect.fn("TanStackSourceMediaFetch.fetchMedia")(function* (
    request: SourceControlMediaRequest,
  ) {
    let target = URL.parse(request.url);
    for (let hop = 0; target !== null && !target.username && !target.password; hop += 1) {
      const host = sourceHost(target);
      // Signed out still loads public assets.
      const credential =
        host === null ? null : yield* credentials.get(host).pipe(Effect.orElseSucceed(() => null));
      const response: HttpClientResponse.HttpClientResponse = yield* httpClient
        .execute(
          HttpClientRequest.get(target.toString()).pipe(
            HttpClientRequest.setHeaders({
              ...request.headers,
              // The bytes are streamed straight through, so never let an encoding layer in.
              "accept-encoding": "identity",
              "user-agent": "t3code",
            }),
            credential === null
              ? (built) => built
              : HttpClientRequest.bearerToken(Redacted.value(credential.token)),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        );
      // The source may hold a newer token than the one that was refused.
      if (response.status === 401 && credential !== null) yield* credentials.invalidate(credential);
      if (response.status === 304 || response.status < 300 || response.status >= 400) {
        return response;
      }
      const location = response.headers.location;
      if (!location || hop >= MAX_REDIRECTS) return null;
      target = URL.parse(location, target.href);
      if (target?.protocol !== "https:") return null;
    }
    return null;
  });
});
