import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as Redacted from "effect/Redacted";

const CLERK_API_URL = "https://api.clerk.com";
const CLERK_API_VERSION = "2026-05-12";

/** A GET on Clerk's Backend API for the fork's account lookups; fails on any non-2xx. */
export const clerkBackendGet = Effect.fn("clerkBackendGet")(function* <A>(
  secretKey: Redacted.Redacted<string>,
  path: string,
) {
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  const response = yield* client.execute(
    HttpClientRequest.get(`${CLERK_API_URL}${path}`).pipe(
      HttpClientRequest.bearerToken(secretKey),
      HttpClientRequest.setHeader("clerk-api-version", CLERK_API_VERSION),
      HttpClientRequest.acceptJson,
    ),
  );
  return (yield* response.json) as A;
}, Effect.provide(FetchHttpClient.layer));
