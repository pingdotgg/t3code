import * as ConnectOidc from "@t3tools/shared/connectOidc";
import * as Clock from "effect/Clock";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Schema from "effect/Schema";

const KEY_SET_TTL_MS = 5 * 60_000;
const UNKNOWN_KEY_REFETCH_MS = 30_000;
const CLOCK_TOLERANCE_MS = 5_000;

export class TokenRejected extends Schema.TaggedError<TokenRejected>()("TokenRejected", {
  reason: Schema.Literals([
    "wrong_type",
    "unknown_key",
    "issued_in_future",
    "machine_token",
    "inactive",
    "unknown_client",
    "subject_mismatch",
  ]),
}) {}

// The Worker builds its layers for every request, so a cache inside the layer would never hit.
// Requests share only finished key sets: one waiting on another's fetch hangs if that one is dropped.
let isolateKeySet:
  | {
      readonly source: string;
      readonly url: string | undefined;
      readonly keySet: Jwks.KeySet;
      readonly fetchedAt: number;
    }
  | undefined;

export function __resetKeySetCacheForTest(): void {
  isolateKeySet = undefined;
}

export const make = Effect.fn("IdentityJwt.make")(function* (source: string, url?: string) {
  const signature = yield* Signature.Signature;
  const client = yield* HttpClient.HttpClient;
  const loadKeySet = Effect.fn("IdentityProvider.loadKeySet")(function* (kid: string) {
    const now = yield* Clock.currentTimeMillis;
    if (isolateKeySet?.source === source && isolateKeySet.url === url) {
      const age = now - isolateKeySet.fetchedAt;
      const known = isolateKeySet.keySet.keys.some((key) => key.kid === kid);
      if (age < (known ? KEY_SET_TTL_MS : UNKNOWN_KEY_REFETCH_MS)) return isolateKeySet.keySet;
    }
    const keysUrl =
      url ??
      (yield* ConnectOidc.discover(source).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      )).jwks_uri;
    const keySet = yield* client
      .get(keysUrl)
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Jwks.KeySet)),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout("10 seconds"),
      );
    isolateKeySet = { source, url, keySet, fetchedAt: now };
    return keySet;
  });

  return Effect.fnUntraced(function* <S extends Schema.Constraint>(
    schema: S,
    token: string,
    kid: string | undefined,
    policy: Jwt.VerifyWithKeySetOptions,
  ) {
    if (kid === undefined) return yield* new TokenRejected({ reason: "unknown_key" });
    const keySet = yield* loadKeySet(kid);
    const verified = yield* Jwt.verifyWithKeySet(schema, token, {
      ...policy,
      requiredClaims: ["sub", "exp"],
      clockTolerance: CLOCK_TOLERANCE_MS,
    }).pipe(
      Effect.provideServiceEffect(Jwks.Jwks, Jwks.makeLocal(keySet)),
      Effect.provideService(Signature.Signature, signature),
    );
    const latestIssue = (yield* Clock.currentTimeMillis) + CLOCK_TOLERANCE_MS;
    const { iat } = verified.registeredClaims;
    if (iat !== undefined && iat * 1000 > latestIssue) {
      return yield* new TokenRejected({ reason: "issued_in_future" });
    }
    return verified;
  });
});
