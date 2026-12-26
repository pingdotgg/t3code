import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

import * as RelayConfiguration from "../Config.ts";

const CLERK_API_URL = "https://api.clerk.com";
const CLERK_API_VERSION = "2026-05-12";

/** Clerk's Backend API. The live test uses it too, so both talk to Clerk the same way. */
export class ClerkHttpClient extends Context.Service<ClerkHttpClient, HttpClient.HttpClient>()(
  "t3code-relay/auth/ClerkHttpClient",
) {}

export const make = Effect.fnUntraced(function* (secretKey: Redacted.Redacted<string>) {
  const client = yield* HttpClient.HttpClient;
  return ClerkHttpClient.of(
    client.pipe(
      HttpClient.mapRequest((request) =>
        request.pipe(
          HttpClientRequest.prependUrl(CLERK_API_URL),
          HttpClientRequest.bearerToken(secretKey),
          HttpClientRequest.setHeader("clerk-api-version", CLERK_API_VERSION),
          HttpClientRequest.acceptJson,
        ),
      ),
      HttpClient.filterStatusOk,
    ),
  );
});

export const layer = Layer.effect(
  ClerkHttpClient,
  Effect.flatMap(RelayConfiguration.RelayConfiguration, (config) => make(config.clerkSecretKey)),
);
