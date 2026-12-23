import { msg } from "gt-react";
import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { computeDpopJwkThumbprint, DpopPublicJwk } from "@t3tools/shared/dpop";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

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
    const fail = (cause: unknown) =>
      resume(Effect.fail(dpopError(msg("Could not open DPoP key storage."), cause)));
    try {
      const request = indexedDB.open(DPOP_DATABASE_NAME, DPOP_DATABASE_VERSION);
      request.addEventListener("error", () => fail(request.error ?? undefined));
      request.addEventListener("upgradeneeded", () => {
        if (!request.result.objectStoreNames.contains(DPOP_KEY_STORE_NAME)) {
          request.result.createObjectStore(DPOP_KEY_STORE_NAME);
        }
      });
      request.addEventListener("success", () => resume(Effect.succeed(request.result)));
    } catch (cause) {
      fail(cause);
    }
  });
}

function readStoredBrowserDpopKey(
  database: IDBDatabase,
): Effect.Effect<BrowserDpopKey | null, BrowserDpopError> {
  return Effect.callback((resume) => {
    const request = database
      .transaction(DPOP_KEY_STORE_NAME, "readonly")
      .objectStore(DPOP_KEY_STORE_NAME)
      .get(DPOP_KEY_ID);
    request.addEventListener("error", () =>
      resume(Effect.fail(dpopError(msg("Could not read DPoP key."), request.error ?? undefined))),
    );
    request.addEventListener("success", () =>
      resume(Effect.succeed((request.result as BrowserDpopKey | undefined) ?? null)),
    );
  });
}

/** Saves `key` unless another tab already saved one, and returns the key that is stored. */
function storeBrowserDpopKeyIfMissing(
  database: IDBDatabase,
  key: BrowserDpopKey,
): Effect.Effect<BrowserDpopKey, BrowserDpopError> {
  return Effect.callback((resume) => {
    const fail = (cause: unknown) =>
      resume(Effect.fail(dpopError(msg("Could not write DPoP key."), cause)));
    try {
      // One transaction, so no other tab can write between the read and the write.
      const transaction = database.transaction(DPOP_KEY_STORE_NAME, "readwrite");
      const store = transaction.objectStore(DPOP_KEY_STORE_NAME);
      let stored = key;
      // Every failed write aborts its transaction.
      transaction.addEventListener("abort", () => fail(transaction.error ?? undefined));
      transaction.addEventListener("complete", () => resume(Effect.succeed(stored)));
      const existing = store.get(DPOP_KEY_ID);
      existing.addEventListener("success", () => {
        if (existing.result === undefined) store.put(key, DPOP_KEY_ID);
        else stored = existing.result as BrowserDpopKey;
      });
    } catch (cause) {
      // The browser can close the connection again before this runs.
      fail(cause);
    }
  });
}

/**
 * The stored key, over a connection that stays open. The browser closes it when it deletes this
 * storage, so the key is put back then, and a healthy signature has nothing to check or wait for.
 */
const makeBrowserKeyStorage = Effect.fn("dpop.makeBrowserKeyStorage")(function* () {
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let connection: IDBDatabase | null = null;
  let kept: BrowserDpopKey | null = null;
  let attempt: Fiber.Fiber<void> | null = null;
  let repairing = false;
  let failing = false;

  const isConnected = () => {
    try {
      // Browsers can omit the close event, but a closed connection always refuses a transaction.
      connection?.transaction(DPOP_KEY_STORE_NAME, "readonly");
      return connection !== null;
    } catch {
      return false;
    }
  };
  const lose = (database: IDBDatabase) => {
    // Another tab deleting the storage waits for this connection.
    database.close();
    if (connection === database) runFork(repair);
  };
  const withConnection = Effect.fn("dpop.withBrowserKeyConnection")(function* <A>(
    use: (database: IDBDatabase) => Effect.Effect<A, BrowserDpopError>,
  ) {
    if (connection !== null && isConnected()) return yield* use(connection);
    connection = null;
    const database = yield* openDpopDatabase();
    database.addEventListener("close", () => lose(database));
    database.addEventListener("versionchange", () => lose(database));
    const result = yield* use(database).pipe(
      Effect.onError(() => Effect.sync(() => database.close())),
    );
    connection = database;
    return result;
  });
  const needsRepair = () => kept !== null && !isConnected();
  const storeKept = Effect.suspend(() => {
    const key = kept;
    if (key === null || isConnected()) return Effect.void;
    return withConnection((database) => storeBrowserDpopKeyIfMissing(database, key)).pipe(
      // Chromium closes the connection before it is done deleting, and refuses to open until then.
      Effect.retry({ schedule: Schedule.spaced("100 millis"), times: failing ? 0 : 3 }),
      Effect.tap(() => Effect.sync(() => (failing = false))),
      Effect.tapError(() => Effect.sync(() => (failing = true))),
      Effect.ignore({ log: !failing }),
    );
  });
  // Requests that sign at the same time wait for one attempt together.
  const joinAttempt = Effect.suspend(() => {
    attempt ??= runFork(
      Effect.yieldNow.pipe(
        Effect.andThen(storeKept),
        Effect.ensuring(Effect.sync(() => (attempt = null))),
      ),
    );
    return Fiber.await(attempt);
  });
  /** Waits for one attempt. If it fails, as on a full disk, one background loop goes on until the key is stored. */
  const repair: Effect.Effect<void> = Effect.suspend(() => {
    if (!repairing) {
      repairing = true;
      runFork(
        joinAttempt.pipe(
          Effect.repeat({ schedule: Schedule.spaced("5 seconds"), while: needsRepair }),
          Effect.ensuring(Effect.sync(() => (repairing = false))),
        ),
      );
    }
    return Effect.asVoid(joinAttempt);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      kept = null;
      connection?.close();
    }),
  );

  return {
    read:
      typeof indexedDB === "undefined"
        ? Effect.succeed(null)
        : withConnection(readStoredBrowserDpopKey),
    storeIfMissing: (key: BrowserDpopKey) =>
      typeof indexedDB === "undefined"
        ? Effect.succeed(key)
        : withConnection((database) => storeBrowserDpopKeyIfMissing(database, key)),
    /** Puts `key` back whenever the browser deletes it, for as long as the app runs. */
    keep: (key: BrowserDpopKey) =>
      Effect.sync(() => {
        if (typeof indexedDB !== "undefined") kept = key;
      }),
    /** Waits only while the key is missing from storage. */
    ensureStored: Effect.suspend(() => (needsRepair() ? repair : Effect.void)),
  };
});
type BrowserKeyStorage = Effect.Success<ReturnType<typeof makeBrowserKeyStorage>>;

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
  storage: BrowserKeyStorage,
  browserKey: BrowserDpopKey,
) {
  const signature = yield* Signature.Signature;
  const privateKey = yield* Signature.privateKeyFromCryptoKey(
    Signature.ecdsaP256,
    browserKey.privateKey,
  ).pipe(Effect.mapError((cause) => dpopError(msg("Could not load DPoP proof key."), cause)));
  yield* storage.keep(browserKey);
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
        // A sign-in made or renewed with this proof must not outlive the key it is bound to.
        Effect.tap(() => storage.ensureStored),
      ),
  } satisfies DpopProof.DpopProofKey;
});

/**
 * The device's DPoP proof key, created and persisted on first use. The desktop app keeps its own
 * key; a key this origin already stored stays in use there, because saved sign-ins are bound to it
 * and it cannot be exported.
 */
export const loadOrCreateProofKey = Effect.fn("dpop.loadOrCreateProofKey")(function* () {
  const storage = yield* makeBrowserKeyStorage();
  // Read together, so an install that still uses its stored key does not wait for both in turn.
  const [savedDesktopKey, storedResult] = yield* Effect.all(
    [loadDesktopProofKey(false), Effect.result(storage.read)],
    { concurrency: "unbounded" },
  );
  if (savedDesktopKey !== null) return savedDesktopKey;
  const stored = yield* Effect.fromResult(storedResult);
  if (stored !== null) return yield* loadBrowserProofKey(storage, stored);
  const desktopKey = yield* loadDesktopProofKey(true);
  if (desktopKey !== null) return desktopKey;
  const generated = yield* generateBrowserDpopKey;
  return yield* loadBrowserProofKey(storage, yield* storage.storeIfMissing(generated));
});
