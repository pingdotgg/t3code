import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { makeEnvironmentHttpApiGroupClient, makeEnvironmentHttpApiUrlBuilder } from "./http.ts";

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

      const bridgedClient = yield* metadataClient(
        first,
        "https://a.test/api/ssh-bridge/bridge_1234/",
      );
      expect(bridgedClient).not.toBe(client);
      expect(yield* metadataClient(first, "https://a.test/api/ssh-bridge/bridge_1234")).toBe(
        bridgedClient,
      );
      expect(
        makeEnvironmentHttpApiUrlBuilder(
          "https://a.test/api/ssh-bridge/bridge_1234",
        ).metadata.descriptor(),
      ).toBe("https://a.test/api/ssh-bridge/bridge_1234/.well-known/t3/environment");

      const loopbackNoiseBridge =
        "http://127.0.0.1:45678/11111111-2222-3333-4444-555555555555/api/ssh-bridge/bridge_1234";
      expect(makeEnvironmentHttpApiUrlBuilder(loopbackNoiseBridge).metadata.descriptor()).toBe(
        `${loopbackNoiseBridge}/.well-known/t3/environment`,
      );
    }),
  );
});
