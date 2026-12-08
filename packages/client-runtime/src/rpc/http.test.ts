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
  it.effect("are reused per HTTP client and base URL, and keep each environment's mount", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/some/path")).toBe(client);
      const otherMount = yield* metadataClient(first, "https://a.test/other/");
      expect(otherMount).not.toBe(client);
      yield* Effect.ignore(client.descriptor());
      yield* Effect.ignore(otherMount.descriptor());

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual([
        "https://a.test/some/path/.well-known/t3/environment",
        "https://a.test/other/.well-known/t3/environment",
        "https://b.test/.well-known/t3/environment",
      ]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/some/path").metadata.descriptor(),
      ).toBe("https://a.test/some/path/.well-known/t3/environment");
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );
});
