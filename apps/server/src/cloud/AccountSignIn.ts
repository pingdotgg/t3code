// While T3 Connect is out, a device that renews its login shows a token from T3's account service
// (Clerk) to prove it is still signed in. See docs/internals/06_t3-connect.md.
import { clerkFrontendApiUrlFromPublishableKey } from "@t3tools/shared/relayAuth";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { clerkPublishableKeyConfig } from "./publicConfig.ts";

const KEY_SET_TTL_MS = 60 * 60_000;
// A token can name any key, so an unknown one can't make this ask Clerk over and over.
const UNKNOWN_KEY_REFETCH_MS = 30_000;
const KEY_SET_TIMEOUT = "4 seconds";
const CLOCK_TOLERANCE_MS = 5_000;
// Clerk names a token's kind here. This one only says who is signed in. The relay refuses it, so a
// host that sees one can't act for the account. Never accept the relay's own kind instead.
const SESSION_TOKEN_CATEGORY = "cl_B7d4PD111AAA";

const SignInClaims = Schema.Struct({ sub: Schema.NonEmptyString, sid: Schema.NonEmptyString });

export interface LiveSignIn {
  readonly accountId: string;
  /** Names one sign-in on one device. */
  readonly signInId: string;
}

export class AccountSignIn extends Context.Service<
  AccountSignIn,
  {
    /** The sign-in this token proves is live. None if it doesn't, or can't be checked. */
    readonly verify: (token: string) => Effect.Effect<Option.Option<LiveSignIn>>;
  }
>()("t3/cloud/AccountSignIn") {}

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const signature = yield* Signature.Signature;
  const fetchLock = yield* Semaphore.make(1);
  let known: { readonly keySet: Jwks.KeySet; readonly fetchedAt: number } | undefined;

  const loadKeySet = Effect.fnUntraced(function* (issuer: string, kid: string | undefined) {
    const now = yield* Clock.currentTimeMillis;
    if (known !== undefined) {
      const hasKey = known.keySet.keys.some((key) => key.kid === kid);
      if (now - known.fetchedAt < (hasKey ? KEY_SET_TTL_MS : UNKNOWN_KEY_REFETCH_MS)) {
        return known.keySet;
      }
    }
    const keySet = yield* httpClient
      .get(`${issuer}/.well-known/jwks.json`)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Jwks.KeySet)),
        Effect.timeout(KEY_SET_TIMEOUT),
      );
    known = { keySet, fetchedAt: now };
    return keySet;
  });

  return AccountSignIn.of({
    verify: Effect.fn("AccountSignIn.verify")(
      function* (token) {
        const issuer = clerkFrontendApiUrlFromPublishableKey(yield* clerkPublishableKeyConfig);
        const { protectedHeader } = yield* Jwt.decodeUnverified(token);
        if (protectedHeader.cat !== SESSION_TOKEN_CATEGORY) return Option.none<LiveSignIn>();
        const keySet = yield* fetchLock.withPermits(1)(loadKeySet(issuer, protectedHeader.kid));
        const { claims } = yield* Jwt.verifyWithKeySet(SignInClaims, token, {
          issuer,
          algorithms: ["RS256"],
          requiredClaims: ["sub", "exp"],
          clockTolerance: CLOCK_TOLERANCE_MS,
        }).pipe(
          Effect.provideServiceEffect(Jwks.Jwks, Jwks.makeLocal(keySet)),
          Effect.provideService(Signature.Signature, signature),
        );
        return Option.some<LiveSignIn>({ accountId: claims.sub, signInId: claims.sid });
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not confirm a T3 account sign-in", { cause }).pipe(
          Effect.as(Option.none<LiveSignIn>()),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(AccountSignIn, make).pipe(
  Layer.provide(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
);
