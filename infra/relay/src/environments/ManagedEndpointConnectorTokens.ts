import * as Aead from "effect/crypto/Aead";
import type * as CryptoError from "effect/crypto/CryptoError";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

// A connector token lets anyone serve the user's hostname, so the database only
// holds it sealed. The tunnel id is the additional data: a sealed token copied
// onto another allocation row does not open.
const algorithm = Aead.xchacha20Poly1305;

export interface ConnectorTokenSealer {
  readonly seal: (
    tunnelId: string,
    connectorToken: string,
  ) => Effect.Effect<string, CryptoError.CryptoError>;
  /** None when the value is malformed or was sealed under another key. */
  readonly open: (tunnelId: string, sealed: string) => Effect.Effect<Option.Option<string>>;
}

export const make = Effect.fnUntraced(function* (secret: Redacted.Redacted<string>) {
  const aead = yield* Aead.Aead;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const encoder = new TextEncoder();
  const keyBytes = yield* digest.digest(Digest.sha256, encoder.encode(Redacted.value(secret)));
  const key = yield* Aead.key(algorithm, keyBytes);

  return {
    seal: Effect.fn("ManagedEndpointConnectorTokens.seal")(function* (
      tunnelId: string,
      connectorToken: string,
    ) {
      const nonce = yield* random.randomBytes(algorithm.nonceLength);
      const ciphertext = yield* aead.encrypt(key, encoder.encode(connectorToken), {
        nonce,
        aad: encoder.encode(tunnelId),
      });
      const sealed = new Uint8Array(nonce.length + ciphertext.length);
      sealed.set(nonce);
      sealed.set(ciphertext, nonce.length);
      return Base64.encode(sealed);
    }),
    open: Effect.fn("ManagedEndpointConnectorTokens.open")(function* (
      tunnelId: string,
      sealed: string,
    ) {
      const bytes = Base64.decode(sealed);
      if (Result.isFailure(bytes) || bytes.success.length <= algorithm.nonceLength) {
        return Option.none<string>();
      }
      return yield* aead
        .decrypt(key, bytes.success.subarray(algorithm.nonceLength), {
          nonce: bytes.success.subarray(0, algorithm.nonceLength),
          aad: encoder.encode(tunnelId),
        })
        .pipe(
          Effect.map((plaintext) => Option.some(new TextDecoder().decode(plaintext))),
          Effect.orElseSucceed(() => Option.none<string>()),
        );
    }),
  } satisfies ConnectorTokenSealer;
});
