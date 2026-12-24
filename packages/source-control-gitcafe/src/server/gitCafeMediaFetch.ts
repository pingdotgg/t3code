import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as GitCafeCredentials from "./GitCafeCredentials.ts";

/**
 * Loads an attachment `mediaUrl` claimed with the viewer's token. Null when signed out, so the
 * client loads the URL itself, which works for a public repository.
 */
export const make = Effect.gen(function* () {
  const credentials = yield* GitCafeCredentials.GitCafeCredentials;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);

  return Effect.fn("GitCafeMediaFetch.fetchMedia")(function* (request: SourceControlMediaRequest) {
    const { host } = new URL(request.url);
    const credential = yield* credentials.get(host).pipe(Effect.orElseSucceed(() => null));
    if (credential === null) return null;
    // `fetch` drops `authorization` when a redirect leaves the host.
    const response = yield* httpClient.execute(
      HttpClientRequest.get(request.url).pipe(
        HttpClientRequest.setHeaders({
          ...request.headers,
          // The bytes are streamed straight through, so never let an encoding layer in.
          "accept-encoding": "identity",
          "user-agent": "t3code",
        }),
        HttpClientRequest.bearerToken(Redacted.value(credential.token)),
      ),
    );
    if (response.status === 401) yield* credentials.invalidate(host);
    return response;
  });
});
