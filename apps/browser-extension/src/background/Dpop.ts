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
import * as KeyValueStore from "effect/persistence/KeyValueStore";

// Every paired session is bound to this key, so it is kept in extension storage, which only
// this extension can read, and loaded again each time the worker wakes.

const KEY = "dpop-key";
const ES256 = { name: "ECDSA", namedCurve: "P-256" } as const;

const StoredKey = Schema.Struct({
  publicJwk: DpopPublicJwk,
  privateJwk: Schema.Struct({ ...DpopPublicJwk.fields, d: Schema.String }),
});

const decodeStoredKey = Schema.decodeUnknownEffect(StoredKey);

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

const generate = Effect.gen(function* () {
  const pair = yield* subtle("Could not create this browser's key.", () =>
    crypto.subtle.generateKey(ES256, true, ["sign", "verify"]),
  );
  const exported = yield* subtle("Could not export this browser's key.", () =>
    Promise.all([
      crypto.subtle.exportKey("jwk", pair.publicKey),
      crypto.subtle.exportKey("jwk", pair.privateKey),
    ]),
  );
  return yield* decodeStoredKey({
    publicJwk: exported[0],
    privateJwk: exported[1],
  }).pipe(
    Effect.mapError(
      (cause) => new DpopKeyError({ message: "This browser's key is not a P-256 key.", cause }),
    ),
  );
});

export const layer = Layer.effect(
  Dpop,
  Effect.gen(function* () {
    const store = KeyValueStore.toSchemaStore(yield* KeyValueStore.KeyValueStore, StoredKey);
    const signature = yield* Signature.Signature;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;

    const stored = yield* store.get(KEY).pipe(Effect.orElseSucceed(Option.none));
    const key = Option.isSome(stored) ? stored.value : yield* generate;
    if (Option.isNone(stored)) {
      yield* store
        .set(KEY, key)
        .pipe(
          Effect.mapError(
            (cause) => new DpopKeyError({ message: "Could not save this browser's key.", cause }),
          ),
        );
    }
    const cryptoKey = yield* subtle("Could not load this browser's key.", () =>
      crypto.subtle.importKey("jwk", key.privateJwk, ES256, false, ["sign"]),
    );
    const privateKey = yield* Signature.privateKeyFromCryptoKey(
      Signature.ecdsaP256,
      cryptoKey,
    ).pipe(
      Effect.mapError(
        (cause) => new DpopKeyError({ message: "Could not load this browser's key.", cause }),
      ),
    );
    const proofKey: DpopProof.DpopProofKey = {
      publicJwk: key.publicJwk,
      sign: (signingInput) =>
        signature
          .sign(privateKey, signingInput)
          .pipe(
            Effect.mapError(
              (cause) => new DpopProof.DpopProofError({ message: "Could not sign.", cause }),
            ),
          ),
    };

    return Dpop.of({
      createProof: Effect.fn("Dpop.createProof")(
        function* (input) {
          return yield* DpopProof.createProof({ ...input, key: proofKey });
        },
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError(
          (cause) => new DpopKeyError({ message: "Could not prove this browser's key.", cause }),
        ),
      ),
    });
  }),
);
