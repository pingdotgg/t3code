import * as Context from "effect/Context";
import * as Aead from "effect/crypto/Aead";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import * as RelayConfiguration from "../Config.ts";

// A connector token lets anyone serve the user's hostname, so the database holds it
// sealed, bound to its tunnel id. Every failure here is a cache miss: the caller
// fetches the token from Cloudflare instead.
const algorithm = Aead.xchacha20Poly1305;

export class ManagedEndpointConnectorTokens extends Context.Service<
  ManagedEndpointConnectorTokens,
  {
    /** None when sealing failed. */
    readonly seal: (
      tunnelId: string,
      connectorToken: string,
    ) => Effect.Effect<Option.Option<string>>;
    /** None when nothing is cached, or the value is malformed or sealed under another key. */
    readonly open: (
      tunnelId: string,
      sealed: string | null,
    ) => Effect.Effect<Option.Option<string>>;
  }
>()("t3code-relay/environments/ManagedEndpointConnectorTokens") {}

// A cache that never hits, for a key that does not load; it cannot fail for a 32-byte key.
const disabled = ManagedEndpointConnectorTokens.of({
  seal: Effect.fn("ManagedEndpointConnectorTokens.seal")(() => Effect.succeedNone),
  open: Effect.fn("ManagedEndpointConnectorTokens.open")(() => Effect.succeedNone),
});

const make = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const aead = yield* Aead.Aead;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const keyBytes = yield* digest.digest(
    Digest.sha256,
    encoder.encode(Redacted.value(config.managedEndpointConnectorTokenKey)),
  );
  const key = yield* Aead.key(algorithm, keyBytes);

  return ManagedEndpointConnectorTokens.of({
    seal: Effect.fn("ManagedEndpointConnectorTokens.seal")(
      function* (tunnelId, connectorToken) {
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
    open: Effect.fn("ManagedEndpointConnectorTokens.open")(function* (tunnelId, sealed) {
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
  });
}).pipe(
  Effect.catchTags({
    CryptoError: (error) =>
      Effect.as(Effect.logWarning("Connector token caching disabled", error), disabled),
  }),
);

export const layer = Layer.effect(ManagedEndpointConnectorTokens, make);
