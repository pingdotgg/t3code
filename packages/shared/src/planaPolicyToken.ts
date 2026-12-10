import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const TOKEN_DOMAIN = "plana-policy-read-v1:";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const layerMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

const PolicyReadTokenClaimsSchema = Schema.fromJsonString(
  Schema.Struct({
    orgId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
    userId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  }),
);
const decodeClaims = Schema.decodeUnknownOption(PolicyReadTokenClaimsSchema);
const encodeClaims = Schema.encodeSync(PolicyReadTokenClaimsSchema);

export interface PolicyReadTokenClaims {
  readonly orgId: string;
  readonly userId: string;
}

/**
 * Mints a read-only HMAC-SHA256 policy token scoped to `{ orgId, userId }`:
 * `<base64url(json)>.<hex-hmac>`. Derived deterministically from the shared signing key so
 * `SandboxWake` can mint per-sandbox policy credentials without storing per-org static tokens.
 */
export const signPolicyReadToken = Effect.fn("PlanaPolicyToken.sign")(
  function* (key: Redacted.Redacted<string>, claims: PolicyReadTokenClaims) {
    const payload = Base64Url.encode(
      encoder.encode(encodeClaims({ orgId: claims.orgId, userId: claims.userId })),
    );
    const mac = yield* Mac.Mac;
    const macKey = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(key)));
    const signature = yield* mac.sign(macKey, encoder.encode(`${TOKEN_DOMAIN}${payload}`));
    return `${payload}.${Hex.encode(signature)}`;
  },
  Effect.provide(layerMac),
  Effect.orDie,
);

/** Verifies an HMAC policy read token, returning `{ orgId, userId }` or `undefined` if invalid. */
export const verifyPolicyReadToken = Effect.fn("PlanaPolicyToken.verify")(
  function* (key: Redacted.Redacted<string>, token: string) {
    const dot = token.lastIndexOf(".");
    if (dot <= 0) return undefined;
    const payload = token.slice(0, dot);
    const tag = Hex.decode(token.slice(dot + 1));
    if (Result.isFailure(tag)) return undefined;
    const mac = yield* Mac.Mac;
    const macKey = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(key)));
    const valid = yield* mac.verify(
      macKey,
      tag.success,
      encoder.encode(`${TOKEN_DOMAIN}${payload}`),
    );
    if (!valid) return undefined;
    const decodedBytes = Base64Url.decode(payload);
    if (Result.isFailure(decodedBytes)) return undefined;
    const claims = decodeClaims(decoder.decode(decodedBytes.success));
    return Option.isSome(claims) ? claims.value : undefined;
  },
  Effect.provide(layerMac),
  Effect.orDie,
);
