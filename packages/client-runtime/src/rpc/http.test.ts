import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { bootstrapRemoteBearerSession, fetchRemoteSessionState } from "../authorization/remote.ts";
import { layerRemoteHttpClient, makeEnvironmentHttpApiUrlBuilder } from "./http.ts";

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
