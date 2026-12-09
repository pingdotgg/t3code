import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { postGrantLink } from "./connectGrant.ts";

const makeLinkResponse = () => ({
  ok: true,
  environmentId: EnvironmentId.make("env-1234567890abcdef12345678"),
  cloudUserId: "user_123",
  endpoint: {
    providerKind: "cloudflare_tunnel" as const,
    httpBaseUrl: "https://sandbox.example.com",
    wsBaseUrl: "wss://sandbox.example.com",
  },
  relayIssuer: "https://relay.example.com",
  environmentCredential: "cred-secret",
  cloudMintPublicKey: "pub-key",
  endpointRuntime: {
    providerKind: "cloudflare_tunnel" as const,
    connectorToken: "connector-token",
  },
});

describe("connectGrant.postGrantLink", () => {
  it.effect("posts the grant proof through RelayApi and returns the decoded link", () =>
    Effect.gen(function* () {
      const captured: Array<{ url: string; method: string; body: unknown }> = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          captured.push({
            url: request.url,
            method: request.method,
            body:
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : undefined,
          });
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(makeLinkResponse()), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      );

      const link = yield* postGrantLink("https://relay.example.com", "proof-jwt").pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );

      expect(link.environmentId).toBe("env-1234567890abcdef12345678");
      expect(link.cloudUserId).toBe("user_123");
      expect(captured).toEqual([
        {
          url: "https://relay.example.com/v1/host/environment-links",
          method: "POST",
          body: {
            proof: "proof-jwt",
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
          },
        },
      ]);
    }),
  );

  it.effect("surfaces typed relay rejections as user errors", () =>
    Effect.gen(function* () {
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                _tag: "RelayLinkChallengeExpiredError",
                code: "link_challenge_expired",
                message: "Grant expired",
              }),
              {
                status: 400,
                headers: { "content-type": "application/json" },
              },
            ),
          ),
        ),
      );

      const exit = yield* postGrantLink("https://relay.example.com", "expired-proof").pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.exit,
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain("T3 Connect refused the link");
      }
    }),
  );

  it.effect("maps transport errors to a network user error", () =>
    Effect.gen(function* () {
      const http = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error("ECONNREFUSED"),
            }),
          }),
        ),
      );

      const exit = yield* postGrantLink("https://relay.example.com", "proof-jwt").pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.exit,
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain("Could not reach T3 Connect");
      }
    }),
  );
});
