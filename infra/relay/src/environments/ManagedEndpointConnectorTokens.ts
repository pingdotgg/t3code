import * as Aead from "effect/crypto/Aead";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

// A connector token lets anyone serve the user's hostname, so the database holds it
// sealed, bound to its tunnel id. Every failure here is a cache miss: the caller
// fetches the token from Cloudflare instead.
const algorithm = Aead.xchacha20Poly1305;

export interface ConnectorTokenCache {
  /** None when caching is off or sealing failed. */
  readonly seal: (tunnelId: string, connectorToken: string) => Effect.Effect<Option.Option<string>>;
  /** None when nothing is cached, or the value is malformed or sealed under another key. */
  readonly open: (tunnelId: string, sealed: string | null) => Effect.Effect<Option.Option<string>>;
}

const disabled: ConnectorTokenCache = {
  seal: () => Effect.succeedNone,
  open: () => Effect.succeedNone,
};

const makeEnabled = Effect.fnUntraced(function* (secret: Redacted.Redacted<string>) {
  const aead = yield* Aead.Aead;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const keyBytes = yield* digest.digest(Digest.sha256, encoder.encode(Redacted.value(secret)));
  const key = yield* Aead.key(algorithm, keyBytes);

  return {
    seal: Effect.fn("ManagedEndpointConnectorTokens.seal")(
      function* (tunnelId: string, connectorToken: string) {
        const nonce = yield* random.randomBytes(algorithm.nonceLength);
        const ciphertext = yield* aead.encrypt(key, encoder.encode(connectorToken), {
          nonce,
          aad: encoder.encode(tunnelId),
        });
        const sealed = new Uint8Array(nonce.length + ciphertext.length);
        sealed.set(nonce);
        sealed.set(ciphertext, nonce.length);
        return Option.some(Base64.encode(sealed));
      },
      Effect.catchTags({
        CryptoError: (error) =>
          Effect.as(Effect.logWarning("Could not seal connector token", error), Option.none()),
      }),
    ),
    open: Effect.fn("ManagedEndpointConnectorTokens.open")(function* (
      tunnelId: string,
      sealed: string | null,
    ) {
      const bytes = sealed === null ? null : Base64.decode(sealed);
      if (
        bytes === null ||
        Result.isFailure(bytes) ||
        bytes.success.length <= algorithm.nonceLength
      ) {
        return Option.none<string>();
      }
      return yield* aead
        .decrypt(key, bytes.success.subarray(algorithm.nonceLength), {
          nonce: bytes.success.subarray(0, algorithm.nonceLength),
          aad: encoder.encode(tunnelId),
        })
        .pipe(
          Effect.map((plaintext) => Option.some(decoder.decode(plaintext))),
          Effect.orElseSucceed(() => Option.none<string>()),
        );
    }),
  } satisfies ConnectorTokenCache;
});

export const make = (secret: Redacted.Redacted<string> | undefined) =>
  secret === undefined
    ? Effect.succeed(disabled)
    : makeEnabled(secret).pipe(
        Effect.catchTags({
          CryptoError: (error) =>
            Effect.as(Effect.logWarning("Connector token caching disabled", error), disabled),
        }),
      );
