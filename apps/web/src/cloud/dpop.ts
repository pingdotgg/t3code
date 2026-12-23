import { msg } from "gt-react";
import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { computeDpopJwkThumbprint, DpopPublicJwk } from "@t3tools/shared/dpop";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export interface BrowserDpopKey {
  readonly privateKey: CryptoKey;
  readonly publicJwk: DpopPublicJwk;
  readonly thumbprint: string;
}

export class BrowserDpopError extends Schema.TaggedError<BrowserDpopError>()("BrowserDpopError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  cause: Schema.optional(Schema.Defect()),
}) {}

const isBrowserDpopError = Schema.is(BrowserDpopError);

const DPOP_DATABASE_NAME = "t3code:cloud-auth";
const DPOP_DATABASE_VERSION = 1;
const DPOP_KEY_STORE_NAME = "keys";
const DPOP_KEY_ID = "relay-dpop-proof-key";
const decodeDpopPublicJwk = Schema.decodeUnknownEffect(DpopPublicJwk);

export const layer = Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);

function dpopError(message: string, cause?: unknown) {
  return new BrowserDpopError({
    ...translatableMessage(message),
    ...(cause === undefined ? {} : { cause }),
  });
}

function openDpopDatabase(): Effect.Effect<IDBDatabase, BrowserDpopError> {
  return Effect.callback<IDBDatabase, BrowserDpopError>((resume) => {
    const request = indexedDB.open(DPOP_DATABASE_NAME, DPOP_DATABASE_VERSION);
    request.addEventListener("error", () =>
      resume(
        Effect.fail(dpopError(msg("Could not open DPoP key storage."), request.error ?? undefined)),
      ),
    );
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(DPOP_KEY_STORE_NAME)) {
        request.result.createObjectStore(DPOP_KEY_STORE_NAME);
      }
    });
    request.addEventListener("success", () => resume(Effect.succeed(request.result)));
  });
}

function readStoredBrowserDpopKey(): Effect.Effect<BrowserDpopKey | null, BrowserDpopError> {
  if (typeof indexedDB === "undefined") {
    return Effect.succeed(null);
  }
  return Effect.acquireUseRelease(
    openDpopDatabase(),
    (database) =>
      Effect.callback<BrowserDpopKey | null, BrowserDpopError>((resume) => {
        const request = database
          .transaction(DPOP_KEY_STORE_NAME, "readonly")
          .objectStore(DPOP_KEY_STORE_NAME)
          .get(DPOP_KEY_ID);
        request.addEventListener("error", () =>
          resume(
            Effect.fail(dpopError(msg("Could not read DPoP key."), request.error ?? undefined)),
          ),
        );
        request.addEventListener("success", () =>
          resume(Effect.succeed((request.result as BrowserDpopKey | undefined) ?? null)),
        );
      }),
    (database) => Effect.sync(() => database.close()),
  );
}

/** Saves `key` unless another tab already saved one, and returns the key that is stored. */
function storeBrowserDpopKeyIfMissing(
  key: BrowserDpopKey,
): Effect.Effect<BrowserDpopKey, BrowserDpopError> {
  if (typeof indexedDB === "undefined") {
    return Effect.succeed(key);
  }
  return Effect.acquireUseRelease(
    openDpopDatabase(),
    (database) =>
      Effect.callback<BrowserDpopKey, BrowserDpopError>((resume) => {
        // One transaction, so no other tab can write between the read and the write.
        const transaction = database.transaction(DPOP_KEY_STORE_NAME, "readwrite");
        const store = transaction.objectStore(DPOP_KEY_STORE_NAME);
        let stored = key;
        const fail = () =>
          resume(
            Effect.fail(
              dpopError(msg("Could not write DPoP key."), transaction.error ?? undefined),
            ),
          );
        transaction.addEventListener("error", fail);
        transaction.addEventListener("abort", fail);
        transaction.addEventListener("complete", () => resume(Effect.succeed(stored)));
        const existing = store.get(DPOP_KEY_ID);
        existing.addEventListener("success", () => {
          if (existing.result === undefined) store.put(key, DPOP_KEY_ID);
          else stored = existing.result as BrowserDpopKey;
        });
      }),
    (database) => Effect.sync(() => database.close()),
  );
}

const generateBrowserDpopKey = Effect.gen(function* () {
  const generated = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ]) as Promise<CryptoKeyPair>,
    catch: (cause) => dpopError(msg("Could not generate DPoP proof key."), cause),
  });
  const privateJwk = yield* Effect.tryPromise({
    try: () => crypto.subtle.exportKey("jwk", generated.privateKey),
    catch: (cause) => dpopError(msg("Could not export DPoP private key."), cause),
  });
  const publicJwk = yield* Effect.tryPromise({
    try: () => crypto.subtle.exportKey("jwk", generated.publicKey),
    catch: (cause) => dpopError(msg("Could not export DPoP public key."), cause),
  }).pipe(
    Effect.flatMap((jwk) => decodeDpopPublicJwk(jwk)),
    Effect.mapError((cause) =>
      isBrowserDpopError(cause)
        ? cause
        : dpopError(msg("Generated DPoP public key is invalid."), cause),
    ),
  );
  const privateKey = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey("jwk", privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
      ]),
    catch: (cause) => dpopError(msg("Could not import DPoP private key."), cause),
  });
  return {
    privateKey,
    publicJwk,
    thumbprint: computeDpopJwkThumbprint(publicJwk),
  };
});

/** The key the desktop app keeps outside this origin's storage, or null where there is none. */
const loadDesktopProofKey = Effect.fn("dpop.loadDesktopProofKey")(function* (create: boolean) {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const { getDpopPublicKey, signWithDpopKey } = bridge ?? {};
  // An older desktop app can serve a newer web client.
  if (getDpopPublicKey === undefined || signWithDpopKey === undefined) return null;
  const publicJwk = yield* Effect.tryPromise({
    try: () => getDpopPublicKey(create),
    catch: (cause) => dpopError(msg("Could not load DPoP proof key."), cause),
  });
  if (publicJwk === null) return null;
  return {
    publicJwk,
    sign: (signingInput) =>
      Effect.tryPromise({
        try: () => signWithDpopKey(signingInput),
        catch: (cause) =>
          new DpopProof.DpopProofError({
            ...translatableMessage(msg("Could not sign DPoP proof.")),
            cause,
          }),
      }),
  } satisfies DpopProof.DpopProofKey;
});

const loadBrowserProofKey = Effect.fn("dpop.loadBrowserProofKey")(function* (
  browserKey: BrowserDpopKey,
) {
  const signature = yield* Signature.Signature;
  const privateKey = yield* Signature.privateKeyFromCryptoKey(
    Signature.ecdsaP256,
    browserKey.privateKey,
  ).pipe(Effect.mapError((cause) => dpopError(msg("Could not load DPoP proof key."), cause)));
  // The browser can delete this storage while the app runs. Saved sign-ins still need this key
  // after a restart, so put it back while it is still in memory. A burst of requests shares one check.
  const restoring = yield* Semaphore.make(1);
  const restoreStoredKey = storeBrowserDpopKeyIfMissing(browserKey).pipe(
    restoring.withPermitsIfAvailable(1),
    Effect.ignore({ log: true }),
  );
  return {
    publicJwk: browserKey.publicJwk,
    sign: (signingInput) =>
      signature.sign(privateKey, signingInput).pipe(
        Effect.mapError(
          (cause) =>
            new DpopProof.DpopProofError({
              ...translatableMessage(msg("Could not sign DPoP proof.")),
              cause,
            }),
        ),
        Effect.tap(() => Effect.forkDetach(restoreStoredKey)),
      ),
  } satisfies DpopProof.DpopProofKey;
});

/**
 * The device's DPoP proof key, created and persisted on first use. The desktop app keeps its own
 * key; a key this origin already stored stays in use there, because saved sign-ins are bound to it
 * and it cannot be exported.
 */
export const loadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* () {
  const savedDesktopKey = yield* loadDesktopProofKey(false);
  if (savedDesktopKey !== null) return savedDesktopKey;
  const stored = yield* readStoredBrowserDpopKey();
  if (stored !== null) return yield* loadBrowserProofKey(stored);
  const desktopKey = yield* loadDesktopProofKey(true);
  if (desktopKey !== null) return desktopKey;
  const generated = yield* generateBrowserDpopKey;
  return yield* loadBrowserProofKey(yield* storeBrowserDpopKeyIfMissing(generated));
});
