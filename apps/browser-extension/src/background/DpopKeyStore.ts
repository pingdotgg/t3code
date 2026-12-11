import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Where this browser's signing key lives. IndexedDB stores a `CryptoKey` as the browser's own
// object, so the private half is never readable by script: not by this extension, and not by
// anything that reads its storage.

const DATABASE = "t3-browser-host";
const OBJECT_STORE = "keys";
const KEY = "dpop";

export class DpopKeyStoreError extends Schema.TaggedError<DpopKeyStoreError>()(
  "DpopKeyStoreError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export class DpopKeyStore extends Context.Service<
  DpopKeyStore,
  {
    /** `None` only when no key was ever saved. A store that cannot be read fails instead. */
    readonly get: Effect.Effect<Option.Option<CryptoKeyPair>, DpopKeyStoreError>;
    /** Saves the first key. It fails rather than replace one that is there. */
    readonly set: (pair: CryptoKeyPair) => Effect.Effect<void, DpopKeyStoreError>;
  }
>()("@t3tools/browser-extension/background/DpopKeyStore") {}

const settled = <A>(request: IDBRequest<A>) =>
  new Promise<A>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const transact = async <A>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<A>,
) => {
  const opening = indexedDB.open(DATABASE, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore(OBJECT_STORE);
  const database = await settled(opening);
  try {
    const transaction = database.transaction(OBJECT_STORE, mode);
    const committed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    const result = await settled(run(transaction.objectStore(OBJECT_STORE)));
    await committed;
    return result;
  } finally {
    database.close();
  }
};

const isKeyPair = (value: unknown): value is CryptoKeyPair =>
  typeof value === "object" &&
  value !== null &&
  "privateKey" in value &&
  "publicKey" in value &&
  value.privateKey instanceof CryptoKey &&
  value.publicKey instanceof CryptoKey;

export const layerIndexedDb = Layer.succeed(DpopKeyStore)(
  DpopKeyStore.of({
    get: Effect.tryPromise({
      try: () => transact<unknown>("readonly", (store) => store.get(KEY)),
      catch: (cause) =>
        new DpopKeyStoreError({ message: "This browser's key could not be read.", cause }),
    }).pipe(
      Effect.flatMap((stored) => {
        if (stored === undefined) return Effect.succeedNone;
        return isKeyPair(stored)
          ? Effect.succeedSome(stored)
          : Effect.fail(new DpopKeyStoreError({ message: "This browser's key is damaged." }));
      }),
    ),
    set: Effect.fn("DpopKeyStore.set")(function* (pair) {
      yield* Effect.tryPromise({
        try: () => transact("readwrite", (store) => store.add(pair, KEY)),
        catch: (cause) =>
          new DpopKeyStoreError({ message: "This browser's key could not be saved.", cause }),
      });
    }),
  }),
);

/** Holds the key for as long as the process lives. */
export const layerMemory = Layer.sync(DpopKeyStore)(() => {
  let saved = Option.none<CryptoKeyPair>();
  return DpopKeyStore.of({
    get: Effect.sync(() => saved),
    set: Effect.fn("DpopKeyStore.set")(function* (pair) {
      yield* Effect.sync(() => void (saved = Option.some(pair)));
    }),
  });
});
