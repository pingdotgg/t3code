import { ManagedPolicyDocument } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Aead from "effect/crypto/Aead";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export class SecretCryptoError extends Schema.TaggedError<SecretCryptoError>()(
  "SecretCryptoError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to encrypt secret payload.";
  }
}

export class PolicyCrypto extends Context.Service<
  PolicyCrypto,
  {
    /** AES-256-GCM under SHA-256 of the control-plane key, bound to `aad`; base64 `ciphertext‖tag` and IV. */
    readonly encryptSecret: (input: {
      readonly plaintext: Redacted.Redacted<string>;
      readonly aad: string;
    }) => Effect.Effect<{ readonly ciphertext: string; readonly iv: string }, SecretCryptoError>;
    /** A strong ETag over the policy's canonical JSON. */
    readonly policyEtag: (document: ManagedPolicyDocument) => Effect.Effect<string>;
    /** Compares SHA-256 digests, so the comparison reveals neither length nor prefix. */
    readonly tokensEqual: (left: string, right: string) => Effect.Effect<boolean>;
  }
>()("t3code-plana-policy/crypto/PolicyCrypto") {}

const encoder = new TextEncoder();
const encodePolicyJson = Schema.encodeEffect(Schema.fromJsonString(ManagedPolicyDocument));

const make = Effect.fn("PolicyCrypto.make")(function* (kek: Redacted.Redacted<string>) {
  const digest = yield* Digest.Digest;
  const aead = yield* Aead.Aead;
  const random = yield* SecureRandom.SecureRandom;
  const sha256 = (text: string) => digest.digest(Digest.sha256, encoder.encode(text));
  const secretKey = yield* Aead.key(Aead.aes256Gcm, yield* sha256(Redacted.value(kek))).pipe(
    Effect.orDie,
  );

  return PolicyCrypto.of({
    encryptSecret: Effect.fn("PolicyCrypto.encryptSecret")(
      function* ({ plaintext, aad }) {
        const iv = yield* random.randomBytes(Aead.aes256Gcm.nonceLength);
        const ciphertext = yield* aead.encrypt(
          secretKey,
          encoder.encode(Redacted.value(plaintext)),
          {
            nonce: iv,
            aad: encoder.encode(aad),
          },
        );
        return { ciphertext: Base64.encode(ciphertext), iv: Base64.encode(iv) };
      },
      Effect.mapError((cause) => new SecretCryptoError({ cause })),
    ),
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

export const layer = (kek: Redacted.Redacted<string>) =>
  Layer.effect(PolicyCrypto, make(kek)).pipe(
    Layer.provide(Layer.mergeAll(Digest.layerWebCrypto, Aead.layerWebCrypto)),
    Layer.provideMerge(SecureRandom.layerWebCrypto),
  );
