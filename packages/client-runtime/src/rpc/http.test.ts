import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
} from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual(["https://b.test/.well-known/t3/environment"]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );

  it.effect("reads the startup status a starting host answers with", () =>
    Effect.gen(function* () {
      const starting = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              { status: "starting", migration: { current: 3, total: 5 } },
              { status: 503, headers: { "retry-after": "1" } },
            ),
          ),
        ),
      );
      const client = yield* metadataClient(starting, "https://a.test/");
      const error = yield* executeEnvironmentHttpRequest(
        "https://a.test/.well-known/t3/environment",
        1_000,
        client.descriptor(),
      ).pipe(Effect.flip);
      expect(error._tag).toBe("RemoteEnvironmentStartingError");
      expect(error.message).toBe("The environment is upgrading its database (3 of 5).");

      const unavailable = yield* metadataClient(recordingClient([]), "https://c.test/");
      const plain = yield* executeEnvironmentHttpRequest(
        "https://c.test/.well-known/t3/environment",
        1_000,
        unavailable.descriptor(),
      ).pipe(Effect.flip);
      expect(plain._tag).toBe("RemoteEnvironmentAuthUndeclaredStatusError");
    }),
  );

  it.live("bounds reading a 503 body by the request deadline", () =>
    Effect.gen(function* () {
      const stalled = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            // A body that never finishes: only the request deadline ends the read.
            new Response(new ReadableStream({ start: () => {} }), { status: 503 }),
          ),
        ),
      );
      const client = yield* metadataClient(stalled, "https://d.test/");
      const error = yield* executeEnvironmentHttpRequest(
        "https://d.test/.well-known/t3/environment",
        50,
        client.descriptor(),
      ).pipe(Effect.flip);
      expect(error._tag).toBe("RemoteEnvironmentAuthTimeoutError");
    }),
  );
});
