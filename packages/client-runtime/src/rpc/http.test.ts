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

  it.effect("reads a starting host's status from its 503", () =>
    Effect.gen(function* () {
      const answering = (body: string) =>
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 503 }))),
        );
      const descriptor = (body: string) =>
        metadataClient(answering(body), "https://a.test/").pipe(
          Effect.flatMap((client) =>
            executeEnvironmentHttpRequest("https://a.test/", 1_000, client.descriptor()),
          ),
          Effect.flip,
        );

      expect(
        yield* descriptor('{"status":"starting","migration":{"current":3,"total":5}}'),
      ).toMatchObject({
        _tag: "RemoteEnvironmentAuthUndeclaredStatusError",
        status: 503,
        startup: { status: "starting", migration: { current: 3, total: 5 } },
      });
      const proxy = yield* descriptor("<html>Service Unavailable</html>");
      expect(proxy).toMatchObject({ _tag: "RemoteEnvironmentAuthUndeclaredStatusError" });
      expect(proxy).not.toHaveProperty("startup");
    }),
  );
});
