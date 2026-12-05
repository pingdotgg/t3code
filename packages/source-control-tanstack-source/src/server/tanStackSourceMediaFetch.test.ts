import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as Credentials from "./TanStackSourceCredentials.ts";
import * as TanStackSourceMediaFetch from "./tanStackSourceMediaFetch.ts";

const ASSET = "https://source.tanstack.com/acme/app.private/assets/shots/home.png";

const harness = (signedIn: boolean, respond: (url: string) => Response) => {
  const requests: Array<{ url: string; authorization?: string; range?: string }> = [];
  const layer = Layer.merge(
    Layer.mock(Credentials.TanStackSourceCredentials)({
      get: (host) =>
        signedIn
          ? Effect.succeed({ host, token: Redacted.make("reader"), source: "src" as const })
          : Effect.fail(new Credentials.TanStackSourceNotSignedInError({ host })),
      invalidate: () => Effect.void,
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push({
            url: request.url,
            ...(request.headers.authorization
              ? { authorization: request.headers.authorization }
              : {}),
            ...(request.headers.range ? { range: request.headers.range } : {}),
          });
          return HttpClientResponse.fromWeb(request, respond(request.url));
        }),
      ),
    ),
  );
  return { layer, requests };
};

const fetchOnce = (url: string) =>
  Effect.gen(function* () {
    const fetchMedia = yield* TanStackSourceMediaFetch.make;
    return (yield* fetchMedia({ url, headers: { range: "bytes=0-0" } }))?.status ?? null;
  }).pipe(Effect.scoped);

describe("TanStackSourceMediaFetch", () => {
  it.effect("reads a private repository's asset with the reader's Source token", () => {
    const { layer, requests } = harness(true, () => new Response(null, { status: 206 }));
    return Effect.gen(function* () {
      expect(yield* fetchOnce(ASSET)).toBe(206);
      expect(requests).toEqual([
        { url: ASSET, authorization: "Bearer reader", range: "bytes=0-0" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("loads public assets signed out", () => {
    const { layer, requests } = harness(false, () => new Response(null, { status: 200 }));
    return Effect.gen(function* () {
      expect(yield* fetchOnce(ASSET)).toBe(200);
      expect(requests).toEqual([{ url: ASSET, range: "bytes=0-0" }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the token off any host a redirect leads to", () => {
    const storage = "https://storage.example.test/object?sig=1";
    const { layer, requests } = harness(true, (url) =>
      url === ASSET
        ? new Response(null, { status: 302, headers: { location: storage } })
        : new Response(null, { status: 200 }),
    );
    return Effect.gen(function* () {
      expect(yield* fetchOnce(ASSET)).toBe(200);
      expect(requests.map(({ authorization }) => authorization)).toEqual([
        "Bearer reader",
        undefined,
      ]);
    }).pipe(Effect.provide(layer));
  });
});
