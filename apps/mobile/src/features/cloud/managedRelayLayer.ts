import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Cache from "effect/Cache";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKeyWithMetadata } from "./dpop";
import { managedRelayAccessTokenStore } from "./managedRelayTokenStore";

/**
 * Mobile relay DPoP signer. Reuses the JWK thumbprint persisted alongside the verified P-256
 * key so cold starts skip redundant `ExpoCrypto.digest` thumbprint computation; a failed key
 * read is never cached and is retried on the next call.
 */
const layerRelayDpopSigner = Layer.effect(
  ManagedRelay.ManagedRelayDpopSigner,
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const keyCache = yield* Cache.makeWith(
      () =>
        loadOrCreateProofKeyWithMetadata().pipe(
          Effect.flatMap((loaded) =>
            loaded.cachedThumbprint !== undefined
              ? Effect.succeed({ key: loaded.key, thumbprint: loaded.cachedThumbprint })
              : DpopProof.thumbprint(loaded.key.publicJwk).pipe(
                  Effect.tap((thumbprint) => Effect.sync(() => loaded.persistMetadata(thumbprint))),
                  Effect.map((thumbprint) => ({ key: loaded.key, thumbprint })),
                ),
          ),
          Effect.provideService(Digest.Digest, digest),
        ),
      {
        capacity: 1,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    );
    const loadKey = Cache.get(keyCache, undefined);
    return ManagedRelay.ManagedRelayDpopSigner.of({
      thumbprint: loadKey.pipe(
        Effect.map((loaded) => loaded.thumbprint),
        Effect.mapError(
          (cause) =>
            new ManagedRelay.ManagedRelayDpopKeyLoadError({
              keyStore: "expo-secure-store",
              cause,
            }),
        ),
        Effect.withSpan("managedRelayDpopSigner.loadThumbprint"),
      ),
      createProof: Effect.fn("managedRelayDpopSigner.createProof")(function* (input) {
        const creationError = (cause: unknown) =>
          new ManagedRelay.ManagedRelayDpopProofCreationError({
            method: input.method,
            url: input.url,
            cause,
          });
        const loaded = yield* loadKey.pipe(Effect.mapError(creationError));
        return yield* DpopProof.createProof({ ...input, key: loaded.key }).pipe(
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.provideService(Digest.Digest, digest),
          Effect.mapError(creationError),
        );
      }),
    });
  }),
);

export const layer = (relayUrl: string) =>
  ManagedRelay.layer({
    relayUrl,
    clientId: RelayMobileClientId,
    accessTokenStore: managedRelayAccessTokenStore,
  }).pipe(Layer.provideMerge(layerRelayDpopSigner));
