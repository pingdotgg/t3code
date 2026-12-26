import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  executeEnvironmentHttpRequest,
  LocalNetworkBlockProbe,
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
});

describe("executeEnvironmentHttpRequest", () => {
  const unreachable = (probe?: boolean) =>
    executeEnvironmentHttpRequest(
      "http://192.168.1.20:3773/api",
      1_000,
      Effect.fail("net::ERR_ADDRESS_UNREACHABLE"),
    ).pipe(
      Effect.flip,
      probe === undefined
        ? (effect) => effect
        : Effect.provideService(LocalNetworkBlockProbe, {
            mayBeBlocked: () => Effect.succeed(probe),
          }),
    );

  it.effect("points at Local Network privacy only when the probe says it may be blocked", () =>
    Effect.gen(function* () {
      expect((yield* unreachable(true)).message).toContain("Privacy & Security → Local Network");
      expect((yield* unreachable(false)).message).toMatch(/^Failed to fetch remote environment/);
      expect((yield* unreachable()).message).toMatch(/^Failed to fetch remote environment/);
    }),
  );
});
