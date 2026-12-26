import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";

import * as GitCafeCredentials from "./GitCafeCredentials.ts";

export const make = Effect.gen(function* () {
  const credentials = yield* GitCafeCredentials.GitCafeCredentials;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);

  return Effect.fn("GitCafeMediaFetch.fetchMedia")(function* (request: SourceControlMediaRequest) {
    const { host } = new URL(request.url);
    const credential = yield* credentials.get(host).pipe(Effect.orElseSucceed(() => null));
    if (credential === null) return null;
    const authorization = `Bearer ${Redacted.value(credential.token)}`;
    // `fetch` drops `authorization` when a redirect leaves the host.
    const response = yield* httpClient.get(request.url, {
      headers: { ...request.headers, "accept-encoding": "identity", authorization },
    });
    if (response.status !== 401) return response;
    // GitCafe refuses a stale token even for a public attachment, which loads without one.
    yield* credentials.invalidate(host);
    return null;
  });
});
