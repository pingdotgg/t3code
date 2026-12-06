import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { bootstrapRemoteBearerSession, fetchRemoteSessionState } from "../authorization/remote.ts";
import {
  layerRemoteHttpClient,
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
  it.effect("are reused per HTTP client and route, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      const alpha = yield* metadataClient(first, "https://a.test/e/alpha");
      expect(yield* metadataClient(first, "https://a.test/e/alpha/")).toBe(alpha);
      expect(yield* metadataClient(first, "https://a.test/e/beta")).not.toBe(alpha);
      yield* Effect.ignore(alpha.descriptor());
      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual([
        "https://a.test/e/alpha/.well-known/t3/environment",
        "https://b.test/.well-known/t3/environment",
      ]);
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

const BASE_URL = "https://connect.example.test/e/alpha";

describe("environment HTTP routing", () => {
  it.effect("refuses redirects of both pairing code bodies and session credentials", () =>
    Effect.gen(function* () {
      const layer = layerRemoteHttpClient((input, init) => {
        expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
        expect(String(input)).toBe(
          init?.method === "POST" ? `${BASE_URL}/oauth/token` : `${BASE_URL}/api/auth/session`,
        );
        return Promise.resolve(
          new Response(null, {
            status: 307,
            headers: { Location: "https://connect.example.test/e/beta/oauth/token" },
          }),
        );
      });
      const bootstrapFailure = yield* bootstrapRemoteBearerSession({
        httpBaseUrl: BASE_URL,
        credential: "pairing-code",
      }).pipe(Effect.provide(layer), Effect.flip);
      expect(bootstrapFailure).toMatchObject({ status: 307 });
      const sessionFailure = yield* fetchRemoteSessionState({
        httpBaseUrl: BASE_URL,
        bearerToken: "alpha-session",
      }).pipe(Effect.provide(layer), Effect.flip);
      expect(sessionFailure).toMatchObject({ status: 307 });
      expect(makeEnvironmentHttpApiUrlBuilder(BASE_URL).auth.session()).toBe(
        `${BASE_URL}/api/auth/session`,
      );
    }),
  );
});
