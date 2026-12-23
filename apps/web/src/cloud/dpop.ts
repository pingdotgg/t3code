import { msg } from "gt-react";
import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { computeDpopJwkThumbprint, DpopPublicJwk } from "@t3tools/shared/dpop";
import type { DpopPrivateJwk } from "@t3tools/shared/dpopCommon";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { CATALOG_STORE_NAME, CONNECTION_DATABASE_NAME } from "../connection/databaseNames";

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

const DPOP_DATABASE_NAME = "t3code:cloud-auth";
const DPOP_DATABASE_VERSION = 1;
const DPOP_KEY_STORE_NAME = "keys";
const DPOP_KEY_ID = "relay-dpop-proof-key";
const DPOP_KEY_COPY_ID = "dpop-proof-key";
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

/** Stores `key` unless another tab stored one first, and returns the stored key. */
function storeBrowserDpopKeyIfAbsent(
  key: BrowserDpopKey,
): Effect.Effect<BrowserDpopKey, BrowserDpopError> {
  if (typeof indexedDB === "undefined") {
    return Effect.succeed(key);
  }
  return Effect.acquireUseRelease(
    openDpopDatabase(),
    (database) =>
      Effect.callback<BrowserDpopKey, BrowserDpopError>((resume) => {
        const transaction = database.transaction(DPOP_KEY_STORE_NAME, "readwrite");
        const store = transaction.objectStore(DPOP_KEY_STORE_NAME);
        let stored = key;
        transaction.addEventListener("abort", () =>
          resume(
            Effect.fail(
              dpopError(msg("Could not write DPoP key."), transaction.error ?? undefined),
            ),
          ),
        );
        transaction.addEventListener("complete", () => resume(Effect.succeed(stored)));
        const read = store.get(DPOP_KEY_ID);
        read.addEventListener("success", () => {
          if (read.result === undefined) store.put(key, DPOP_KEY_ID);
          else stored = read.result as BrowserDpopKey;
        });
      }),
    (database) => Effect.sync(() => database.close()),
  );
}

// Sign-ins bound to the key outlive a deletion of this origin's IndexedDB, so the first write on
// each connection to the connection database also saves the key in use. A deletion closes the
// connection, and a web catalog is saved in one transaction with its key.
let keyInUse: BrowserDpopKey | null = null;
const keyCopySavedOn = new WeakSet<IDBDatabase>();

/** Whether a write on this connection to the connection database should carry the key copy. */
export function proofKeyCopyPending(database: IDBDatabase): boolean {
  return keyInUse !== null && !keyCopySavedOn.has(database);
}

/** Adds the key copy to a write transaction on the catalog store. */
export function putProofKeyCopy(catalogStore: IDBObjectStore): void {
  if (keyInUse === null) return;
  const { transaction } = catalogStore;
  catalogStore.put(keyInUse, DPOP_KEY_COPY_ID);
  transaction.addEventListener("complete", () => keyCopySavedOn.add(transaction.db));
}

const isMissing = (error: DOMException | null) =>
  error?.name === "AbortError" || error?.name === "NotFoundError";

const readProofKeyCopy = Effect.callback<BrowserDpopKey | null, BrowserDpopError>((resume) => {
  if (typeof indexedDB === "undefined") {
    resume(Effect.succeed(null));
    return;
  }
  const failed = (error: DOMException | null) =>
    resume(
      isMissing(error)
        ? Effect.succeed(null)
        : Effect.fail(dpopError(msg("Could not read DPoP key."), error ?? undefined)),
    );
  const open = indexedDB.open(CONNECTION_DATABASE_NAME);
  // No version was asked for, so an upgrade means the database does not exist. Creating it here
  // would leave it without its stores.
  open.addEventListener("upgradeneeded", () => open.transaction?.abort());
  open.addEventListener("error", () => failed(open.error));
  open.addEventListener("success", () => {
    const database = open.result;
    try {
      const request = database
        .transaction(CATALOG_STORE_NAME, "readonly")
        .objectStore(CATALOG_STORE_NAME)
        .get(DPOP_KEY_COPY_ID);
      request.addEventListener("error", () => failed(request.error));
      request.addEventListener("success", () =>
        resume(Effect.succeed((request.result as BrowserDpopKey | undefined) ?? null)),
      );
    } catch (cause) {
      failed(cause instanceof DOMException ? cause : null);
    } finally {
      database.close();
    }
  });
});

const importBrowserDpopKey = Effect.fn("dpop.importBrowserDpopKey")(function* (
  privateJwk: JsonWebKey,
) {
  const publicJwk = yield* decodeDpopPublicJwk({
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  }).pipe(
    Effect.mapError((cause) => dpopError(msg("Generated DPoP public key is invalid."), cause)),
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
  } satisfies BrowserDpopKey;
});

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
  return yield* importBrowserDpopKey(privateJwk);
});

// The desktop app keeps the key in a file beside its connection catalog, so losing IndexedDB
// loses neither. Null in a browser, in an older desktop shell and where the OS cannot protect it.
const loadDesktopDpopKey = Effect.gen(function* () {
  const load =
    typeof window === "undefined" ? undefined : window.desktopBridge?.loadOrCreateDpopKey;
  if (load === undefined) return null;
  const privateJwk: DpopPrivateJwk | null = yield* Effect.tryPromise({
    try: () => load(),
    catch: (cause) => dpopError(msg("Could not load DPoP proof key."), cause),
  });
  return privateJwk === null ? null : yield* importBrowserDpopKey(privateJwk);
});

const restoreOrCreateBrowserDpopKey = Effect.gen(function* () {
  const key =
    (yield* readProofKeyCopy) ?? (yield* loadDesktopDpopKey) ?? (yield* generateBrowserDpopKey);
  return yield* storeBrowserDpopKeyIfAbsent(key);
});

/** The stored key, or a new one persisted on first use, as a DPoP proof key. */
export const loadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* () {
  const signature = yield* Signature.Signature;
  const browserKey = (yield* readStoredBrowserDpopKey()) ?? (yield* restoreOrCreateBrowserDpopKey);
  keyInUse = browserKey;
  const privateKey = yield* Signature.privateKeyFromCryptoKey(
    Signature.ecdsaP256,
    browserKey.privateKey,
  ).pipe(Effect.mapError((cause) => dpopError(msg("Could not load DPoP proof key."), cause)));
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
      ),
  } satisfies DpopProof.DpopProofKey;
});
