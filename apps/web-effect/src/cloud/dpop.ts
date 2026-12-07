import { DpopProof } from "@t3tools/client-runtime/relay";
import { computeDpopJwkThumbprint, DpopPublicJwk } from "@t3tools/shared/dpop";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readAppsWebIndexedDbValue } from "../lib/appsWebIndexedDb.ts";

// Port of apps/web/src/cloud/dpop.ts: the relay DPoP proof key, kept in IndexedDB so the
// relay binds tokens to this browser profile across reloads.

interface BrowserDpopKey {
  readonly privateKey: CryptoKey;
  readonly publicJwk: DpopPublicJwk;
  readonly thumbprint: string;
}

export class BrowserDpopError extends Schema.TaggedError<BrowserDpopError>()("BrowserDpopError", {
  stage: Schema.Literals(["open", "read", "write", "generate", "load", "sign"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not ${this.stage} the DPoP proof key.`;
  }
}

// Its own database, which only this app writes. apps/web keeps its key in "t3code:cloud-auth"
// (same store and id): relay tokens carried over with the connection catalog are bound to that
// key, so it is adopted before a new one is made.
const DPOP_DATABASE_NAME = "t3code:web-effect:cloud-auth";
const APPS_WEB_DPOP_DATABASE_NAME = "t3code:cloud-auth";
const DPOP_DATABASE_VERSION = 1;
const DPOP_KEY_STORE_NAME = "keys";
const DPOP_KEY_ID = "relay-dpop-proof-key";
const decodeDpopPublicJwk = Schema.decodeUnknownEffect(DpopPublicJwk);

const StoredDpopKey = Schema.Struct({
  privateKey: Schema.instanceOf(CryptoKey),
  publicJwk: DpopPublicJwk,
  thumbprint: Schema.String,
});
const decodeStoredDpopKey = Schema.decodeUnknownOption(StoredDpopKey);

/** apps/web's stored proof key as this app keeps it; null when it is missing or malformed. */
export const dpopKeyFromAppsWeb = (stored: unknown): BrowserDpopKey | null =>
  Option.getOrNull(decodeStoredDpopKey(stored));

const openDatabase = Effect.callback<IDBDatabase, BrowserDpopError>((resume) => {
  const request = indexedDB.open(DPOP_DATABASE_NAME, DPOP_DATABASE_VERSION);
  request.addEventListener("error", () =>
    resume(Effect.fail(new BrowserDpopError({ stage: "open", cause: request.error }))),
  );
  request.addEventListener("upgradeneeded", () => {
    if (!request.result.objectStoreNames.contains(DPOP_KEY_STORE_NAME)) {
      request.result.createObjectStore(DPOP_KEY_STORE_NAME);
    }
  });
  request.addEventListener("success", () => resume(Effect.succeed(request.result)));
});

const withDatabase = <A>(
  use: (database: IDBDatabase) => Effect.Effect<A, BrowserDpopError>,
): Effect.Effect<A | null, BrowserDpopError> =>
  typeof indexedDB === "undefined"
    ? Effect.succeed(null)
    : Effect.acquireUseRelease(openDatabase, use, (database) =>
        Effect.sync(() => database.close()),
      );

const readStoredKey = withDatabase((database) =>
  Effect.callback<BrowserDpopKey | null, BrowserDpopError>((resume) => {
    const request = database
      .transaction(DPOP_KEY_STORE_NAME, "readonly")
      .objectStore(DPOP_KEY_STORE_NAME)
      .get(DPOP_KEY_ID);
    request.addEventListener("error", () =>
      resume(Effect.fail(new BrowserDpopError({ stage: "read", cause: request.error }))),
    );
    request.addEventListener("success", () =>
      resume(Effect.succeed((request.result as BrowserDpopKey | undefined) ?? null)),
    );
  }),
);

const writeStoredKey = (key: BrowserDpopKey) =>
  withDatabase((database) =>
    Effect.callback<void, BrowserDpopError>((resume) => {
      const transaction = database.transaction(DPOP_KEY_STORE_NAME, "readwrite");
      transaction.addEventListener("error", () =>
        resume(Effect.fail(new BrowserDpopError({ stage: "write", cause: transaction.error }))),
      );
      transaction.addEventListener("complete", () => resume(Effect.void));
      transaction.objectStore(DPOP_KEY_STORE_NAME).put(key, DPOP_KEY_ID);
    }),
  ).pipe(Effect.asVoid);

const subtle = <A>(stage: BrowserDpopError["stage"], run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new BrowserDpopError({ stage, cause }) });

const generateKey = Effect.gen(function* () {
  const generated = yield* subtle(
    "generate",
    () =>
      crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ]) as Promise<CryptoKeyPair>,
  );
  const privateJwk = yield* subtle("generate", () =>
    crypto.subtle.exportKey("jwk", generated.privateKey),
  );
  const publicJwk = yield* subtle("generate", () =>
    crypto.subtle.exportKey("jwk", generated.publicKey),
  ).pipe(
    Effect.flatMap((jwk) =>
      decodeDpopPublicJwk(jwk).pipe(
        Effect.mapError((cause) => new BrowserDpopError({ stage: "generate", cause })),
      ),
    ),
  );
  const privateKey = yield* subtle("generate", () =>
    crypto.subtle.importKey("jwk", privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
    ]),
  );
  return { privateKey, publicJwk, thumbprint: computeDpopJwkThumbprint(publicJwk) };
});

/** The stored key, else apps/web's, else a new one, persisted on first use, as a DPoP proof key. */
export const loadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* () {
  const signature = yield* Signature.Signature;
  const own = yield* readStoredKey;
  const browserKey =
    own ??
    dpopKeyFromAppsWeb(
      yield* readAppsWebIndexedDbValue(
        APPS_WEB_DPOP_DATABASE_NAME,
        DPOP_KEY_STORE_NAME,
        DPOP_KEY_ID,
      ),
    ) ??
    (yield* generateKey);
  if (own === null) yield* writeStoredKey(browserKey);
  const privateKey = yield* Signature.privateKeyFromCryptoKey(
    Signature.ecdsaP256,
    browserKey.privateKey,
  ).pipe(Effect.mapError((cause) => new BrowserDpopError({ stage: "load", cause })));
  return {
    publicJwk: browserKey.publicJwk,
    sign: (signingInput) =>
      signature
        .sign(privateKey, signingInput)
        .pipe(
          Effect.mapError(
            (cause) =>
              new DpopProof.DpopProofError({ message: "Could not sign the DPoP proof.", cause }),
          ),
        ),
  } satisfies DpopProof.DpopProofKey;
});
