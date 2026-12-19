// A held request is signed again on every delivery attempt, so it never carries a proof from a
// mint key that environments retired while it waited in the inbox.
import { EnvironmentId } from "@t3tools/contracts";
import { RelayHookDeliveryProofPayload } from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_HOOK_DELIVERY_HEADER,
  RELAY_HOOK_DELIVERY_TYP,
} from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Base64Url from "effect/encoding/Base64Url";

import type * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import type { HeldHook } from "./HookInboxStore.ts";

/**
 * The proof stored with a held request outlives the inbox, so it still verifies if re-signing
 * fails, and for requests held by a relay that signed only once.
 */
const STORED_PROOF_LIFETIME_SECONDS = 25 * 60 * 60;
/** Covers one delivery attempt, which times out after seconds. */
const SENT_PROOF_LIFETIME_SECONDS = 5 * 60;

const decodeStoredClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(RelayHookDeliveryProofPayload),
);

const sign = Effect.fn("relay.hooks.signDeliveryProof")(function* (
  mint: CloudMintSigner.CloudMintSigner["Service"],
  claims: Omit<RelayHookDeliveryProofPayload, "iat" | "exp">,
  lifetimeSeconds: number,
) {
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  return yield* mint.sign({
    typ: RELAY_HOOK_DELIVERY_TYP,
    payload: { ...claims, iat: now, exp: now + lifetimeSeconds },
  });
});

/** Signs the proof a webhook is first forwarded and held with. */
export const signDeliveryProof = (
  mint: CloudMintSigner.CloudMintSigner["Service"],
  input: {
    readonly issuer: string;
    readonly environmentId: string;
    readonly deliveryId: string;
    readonly receivedAt: string;
    readonly hookId: string;
    readonly jti: string;
  },
) =>
  sign(
    mint,
    {
      iss: normalizeRelayIssuer(input.issuer),
      aud: `t3-env:${input.environmentId}`,
      sub: input.environmentId,
      jti: input.jti,
      environmentId: EnvironmentId.make(input.environmentId),
      deliveryId: input.deliveryId,
      receivedAt: input.receivedAt,
      hookId: input.hookId,
    },
    STORED_PROOF_LIFETIME_SECONDS,
  );

/**
 * Replaces a held request's proof with one signed by the current mint key, keeping every claim but
 * the issue and expiry times. Falls back to the stored proof if it cannot be read or re-signed.
 */
export const refreshDeliveryProof = Effect.fn("relay.hooks.refreshDeliveryProof")(function* (
  mint: CloudMintSigner.CloudMintSigner["Service"],
  hook: HeldHook,
) {
  const stored = hook.headers[RELAY_HOOK_DELIVERY_HEADER];
  if (stored === undefined) return hook;
  // The relay wrote this token itself when holding the request; only its claims are reused.
  const payload = Base64Url.decodeString(stored.split(".")[1] ?? "");
  const claims = Result.isSuccess(payload) ? decodeStoredClaims(payload.success) : Option.none();
  if (Option.isNone(claims)) return hook;
  const { iat: _iat, exp: _exp, ...kept } = claims.value;
  const proof = yield* sign(mint, kept, SENT_PROOF_LIFETIME_SECONDS).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not re-sign a held delivery proof", { errorTag: error._tag }),
    ),
    Effect.option,
  );
  if (Option.isNone(proof)) return hook;
  return { ...hook, headers: { ...hook.headers, [RELAY_HOOK_DELIVERY_HEADER]: proof.value } };
});
