import { DpopProof } from "@t3tools/client-runtime/relay";
import { DpopPublicJwk } from "@t3tools/shared/dpopCommon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Semaphore from "effect/Semaphore";

import { DpopKeyStore } from "./DpopKeyStore.ts";

// Every paired session is bound to this key. Losing it ends them all, so it is made once and
// a store that cannot be read is an error to retry, never a reason to make another.

const ES256 = { name: "ECDSA", namedCurve: "P-256" } as const;

const decodePublicJwk = Schema.decodeUnknownEffect(DpopPublicJwk);

export class DpopKeyError extends Schema.TaggedError<DpopKeyError>()("DpopKeyError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class Dpop extends Context.Service<
  Dpop,
  {
    /** A proof that this browser holds the key, for one request. */
    readonly createProof: (input: {
      readonly method: "GET" | "POST";
      readonly url: string;
      readonly accessToken?: string;
    }) => Effect.Effect<string, DpopKeyError>;
  }
>()("@t3tools/browser-extension/background/Dpop") {}

const subtle = <A>(message: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new DpopKeyError({ message, cause }) });

export const layer = Layer.effect(
  Dpop,
  Effect.gen(function* () {
    const store = yield* DpopKeyStore;
    const signature = yield* Signature.Signature;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const loading = yield* Semaphore.make(1);
    let loaded: DpopProof.DpopProofKey | undefined;

    const fromStore = Effect.mapError(
      (cause: { readonly message: string }) => new DpopKeyError({ message: cause.message, cause }),
    );

    const load = Effect.gen(function* () {
      const stored = yield* store.get.pipe(fromStore);
      const pair = Option.isSome(stored)
        ? stored.value
        : // Not extractable: the private half can sign and nothing can read it out.
          yield* subtle("Could not create this browser's key.", () =>
            crypto.subtle.generateKey(ES256, false, ["sign", "verify"]),
          );
      if (Option.isNone(stored)) yield* store.set(pair).pipe(fromStore);
      const invalid = Effect.mapError(
        (cause) => new DpopKeyError({ message: "This browser's key is not a P-256 key.", cause }),
      );
      const publicJwk = yield* subtle("Could not read this browser's public key.", () =>
        crypto.subtle.exportKey("jwk", pair.publicKey),
      ).pipe(Effect.flatMap((jwk) => decodePublicJwk(jwk).pipe(invalid)));
      const privateKey = yield* Signature.privateKeyFromCryptoKey(
        Signature.ecdsaP256,
        pair.privateKey,
      ).pipe(invalid);
      return {
        publicJwk,
        sign: (signingInput) =>
          signature
            .sign(privateKey, signingInput)
            .pipe(
              Effect.mapError(
                (cause) => new DpopProof.DpopProofError({ message: "Could not sign.", cause }),
              ),
            ),
      } satisfies DpopProof.DpopProofKey;
    });

    // Read on first use, so a store that fails then is asked again by the next proof instead
    // of stopping the worker. One at a time: two readers finding no key would make two.
    const proofKey = loading.withPermits(1)(
      Effect.suspend(() =>
        loaded === undefined
          ? Effect.tap(load, (key) => Effect.sync(() => void (loaded = key)))
          : Effect.succeed(loaded),
      ),
    );

    return Dpop.of({
      createProof: Effect.fn("Dpop.createProof")(
        function* (input) {
          return yield* DpopProof.createProof({ ...input, key: yield* proofKey });
        },
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError((cause) =>
          cause._tag === "DpopKeyError"
            ? cause
            : new DpopKeyError({ message: "Could not prove this browser's key.", cause }),
        ),
      ),
    });
  }),
);
