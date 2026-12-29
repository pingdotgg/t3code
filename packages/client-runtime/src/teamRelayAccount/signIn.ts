import { nostrPublicKey, teamRelayBindNonce } from "@t3tools/shared/nip98";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";

import type { TeamRelayAccount, TeamRelayAccountConfig } from "./account.ts";
import { signedJsonRequest } from "./request.ts";

/** What the phone remembers between opening the browser and the link back. Never persisted. */
export interface PendingTruSphereSignIn {
  readonly config: TeamRelayAccountConfig;
  readonly secretKey: string;
  readonly state: string;
  readonly clientSessionId: string;
  readonly codeVerifier: string;
  readonly returnUrl: string;
}

export class TruSphereSignInError extends Schema.TaggedError<TruSphereSignInError>()(
  "TruSphereSignInError",
  { reason: Schema.Literals(["cancelled", "refused", "wrong-link"]) },
) {}

/** Starts a sign-in with a new key: a revoked key is never accepted again, so none is reused. */
export const startTruSphereSignIn = Effect.fn("teamRelayAccount.startSignIn")(function* (input: {
  readonly config: TeamRelayAccountConfig;
  readonly returnUrl: string;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const token = random.randomBytes(32).pipe(Effect.map(Base64Url.encode));
  const secretKeyBytes = yield* random.randomBytes(32);
  const pending: PendingTruSphereSignIn = {
    config: input.config,
    secretKey: Hex.encode(secretKeyBytes),
    state: yield* token,
    clientSessionId: yield* token,
    codeVerifier: yield* token,
    returnUrl: input.returnUrl,
  };
  const pubkey = nostrPublicKey(secretKeyBytes);
  const challenge = yield* digest.digest(
    Digest.sha256,
    new TextEncoder().encode(pending.codeVerifier),
  );
  const url = new URL("/api/v1/auth/relay/start", input.config.truSphereUrl);
  url.search = new URLSearchParams({
    purpose: "bind",
    transport: "mobile_scheme",
    envId: "phone",
    pubkey,
    clientSessionId: pending.clientSessionId,
    state: pending.state,
    nonce: teamRelayBindNonce(pubkey),
    return: input.returnUrl,
    code_challenge: Base64Url.encode(challenge),
    code_challenge_method: "S256",
  }).toString();
  return { pending, authorizeUrl: url.toString() };
});

const ExchangeResponse = Schema.Struct({
  data: Schema.Struct({
    idToken: Schema.String,
    claims: Schema.Struct({ displayName: Schema.String }),
  }),
});
const BindResponse = Schema.Struct({ personId: Schema.String });

/** Finishes from the link TruSphere returned to. The Google token lives only in this function. */
export const finishTruSphereSignIn = Effect.fn("teamRelayAccount.finishSignIn")(function* (input: {
  readonly pending: PendingTruSphereSignIn;
  readonly link: string;
}) {
  const { pending } = input;
  const query = yield* Effect.try({
    try: () => {
      const [target, search] = [input.link.split("?")[0], new URL(input.link).searchParams];
      return target === pending.returnUrl && search.get("state") === pending.state ? search : null;
    },
    catch: () => new TruSphereSignInError({ reason: "wrong-link" }),
  });
  if (query === null) return yield* new TruSphereSignInError({ reason: "wrong-link" });
  const code = query.get("code");
  if (!code) {
    const cancelled = ["access_denied", "cancelled"].includes(query.get("error") ?? "");
    return yield* new TruSphereSignInError({ reason: cancelled ? "cancelled" : "refused" });
  }
  const exchanged = yield* signedJsonRequest({
    secretKey: pending.secretKey,
    method: "POST",
    url: new URL("/api/v1/auth/relay/exchange", pending.config.truSphereUrl).toString(),
    payload: {
      code,
      state: pending.state,
      clientSessionId: pending.clientSessionId,
      code_verifier: pending.codeVerifier,
    },
    response: ExchangeResponse,
  });
  const bound = yield* signedJsonRequest({
    secretKey: pending.secretKey,
    method: "POST",
    url: new URL("/auth/google", pending.config.relayUrl).toString(),
    // Only a key bound as a phone's gets into this person's servers.
    payload: { idToken: exchanged.data.idToken, client: "phone" },
    response: BindResponse,
  });
  return {
    secretKey: pending.secretKey,
    personId: bound.personId,
    displayName: exchanged.data.claims.displayName,
    relayUrl: pending.config.relayUrl,
  } satisfies TeamRelayAccount;
});

/** Revokes this phone's key at the relay, which also cuts its open tunnel connections. */
export const revokeTeamRelayKey = Effect.fn("teamRelayAccount.revokeKey")(function* (
  account: TeamRelayAccount,
) {
  yield* signedJsonRequest({
    secretKey: account.secretKey,
    method: "POST",
    url: `${account.relayUrl}/`,
    payload: { method: "teamrelay.revokemykey", params: [] },
    contentType: "application/nostr+json+rpc",
    response: Schema.Unknown,
  });
});
