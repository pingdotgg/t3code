import { ManagedPolicyDocument } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class PolicyCrypto extends Context.Service<
  PolicyCrypto,
  {
    /** A strong ETag over the policy's canonical JSON. */
    readonly policyEtag: (document: ManagedPolicyDocument) => Effect.Effect<string>;
    /** Compares SHA-256 digests, so the comparison reveals neither length nor prefix. */
    readonly tokensEqual: (left: string, right: string) => Effect.Effect<boolean>;
  }
>()("t3code-plana-policy/crypto/PolicyCrypto") {}

const encoder = new TextEncoder();
const encodePolicyJson = Schema.encodeEffect(Schema.fromJsonString(ManagedPolicyDocument));

const make = Effect.fn("PolicyCrypto.make")(function* () {
  const digest = yield* Digest.Digest;
  const sha256 = (text: string) => digest.digest(Digest.sha256, encoder.encode(text));

  return PolicyCrypto.of({
    policyEtag: Effect.fn("PolicyCrypto.policyEtag")(function* (document) {
      // Every stored or overlaid document has passed the schema, so it encodes.
      const json = yield* encodePolicyJson(document).pipe(Effect.orDie);
      const hex = yield* digest.digestHex(Digest.sha256, encoder.encode(json));
      return `"${hex.slice(0, 24)}"`;
    }),
    tokensEqual: Effect.fn("PolicyCrypto.tokensEqual")(function* (left, right) {
      return Mac.timingSafeEqual(yield* sha256(left), yield* sha256(right));
    }),
  });
});

export const layer = () =>
  Layer.effect(PolicyCrypto, make()).pipe(
    Layer.provide(Digest.layerWebCrypto),
    Layer.provideMerge(SecureRandom.layerWebCrypto),
  );
