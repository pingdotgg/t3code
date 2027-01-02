import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
} from "@t3tools/client-runtime/platform";
import { ConnectionTransientError, Wakeups } from "@t3tools/client-runtime/connection";
import type { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { translatableDetail } from "@t3tools/client-runtime/errors";
import { CONNECTION_CATALOG_KEY } from "../lib/launchReads";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";
import { migrateLegacyConnectionCatalog } from "./migration";

export const LEGACY_CONNECTIONS_KEY = "t3code.connections";
// Each save writes the whole catalog, and a launch can renew every machine's credential at once.
const SAVE_DELAY = "1 second";
const SAVE_RETRY_DELAY = "30 seconds";

const CATALOG_ERROR_MESSAGES = {
  decode: ({ cause }: { cause: string }) =>
    msg`Could not decode the local connection catalog: ${{ cause }}`,
  encode: ({ cause }: { cause: string }) =>
    msg`Could not encode the local connection catalog: ${{ cause }}`,
  load: ({ cause }: { cause: string }) =>
    msg`Could not load the local connection catalog: ${{ cause }}`,
  save: ({ cause }: { cause: string }) =>
    msg`Could not save the local connection catalog: ${{ cause }}`,
  delete: ({ cause }: { cause: string }) =>
    msg`Could not delete the local connection catalog: ${{ cause }}`,
  migrate: ({ cause }: { cause: string }) =>
    msg`Could not migrate the local connection catalog: ${{ cause }}`,
};

function catalogError(operation: keyof typeof CATALOG_ERROR_MESSAGES, cause: unknown) {
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    ...translatableDetail(CATALOG_ERROR_MESSAGES[operation]({ cause: String(cause) })),
  });
}

const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeConnectionCatalogDocument = Schema.decodeEffect(ConnectionCatalogDocumentJson);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);

const decodeCatalog = Effect.fn("mobile.connectionStorage.decodeCatalog")(function* (raw: string) {
  return yield* decodeConnectionCatalogDocument(raw).pipe(
    Effect.mapError((cause) => catalogError("decode", cause)),
  );
});

const encodeCatalog = Effect.fn("mobile.connectionStorage.encodeCatalog")(function* (
  catalog: ConnectionCatalogDocumentType,
) {
  return yield* encodeConnectionCatalogDocument(catalog).pipe(
    Effect.mapError((cause) => catalogError("encode", cause)),
  );
});

/** Only this process writes the catalog, so its copy under the lock is what is stored. */
interface CatalogStore {
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  /** Ends once the change is saved. */
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
  ) => Effect.Effect<void, ConnectionTransientError>;
  /**
   * Ends once readers see the change, and saves it soon after together with others. Only for what
   * the app can get again, such as a renewed credential: a crash before the save loses it.
   */
  readonly updateSoon: CatalogStore["update"];
}

export const make = Effect.fn("mobile.connectionStorage.makeCatalogStore")(function* (
  appState?: BackgroundActivity.AppStateSource,
) {
  const storage = yield* MobileSecureStorage.MobileSecureStorage;
  const getItem = (key: string) =>
    storage.getItem(key).pipe(Effect.mapError((cause) => catalogError("load", cause)));
  const setItem = (key: string, value: string) =>
    storage.setItem(key, value).pipe(Effect.mapError((cause) => catalogError("save", cause)));
  const deleteItem = (key: string) =>
    storage.removeItem(key).pipe(Effect.mapError((cause) => catalogError("delete", cause)));
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());
  const lock = yield* Semaphore.make(1);
  // Taken after `lock`, never before it. Every save writes the newest catalog, so one that was
  // delayed cannot bring back a credential that was removed meanwhile.
  const saveLock = yield* Semaphore.make(1);
  let unsaved = false;
  const saveRequests = yield* Queue.sliding<void>(1);

  const loadLegacyCatalog = Effect.fn("mobile.connectionStorage.loadLegacyCatalog")(function* () {
    const legacyRaw = yield* getItem(LEGACY_CONNECTIONS_KEY);
    const catalog =
      legacyRaw === null || legacyRaw.trim() === ""
        ? EMPTY_CONNECTION_CATALOG_DOCUMENT
        : yield* migrateLegacyConnectionCatalog(legacyRaw).pipe(
            Effect.mapError((cause) => catalogError("migrate", cause)),
            Effect.catch((error) =>
              Effect.logWarning("Discarding corrupt legacy mobile connections", error).pipe(
                Effect.as(EMPTY_CONNECTION_CATALOG_DOCUMENT),
              ),
            ),
          );
    if (legacyRaw !== null && legacyRaw.trim() !== "") {
      const encoded = yield* encodeCatalog(catalog);
      yield* setItem(CONNECTION_CATALOG_KEY, encoded);
      yield* deleteItem(LEGACY_CONNECTIONS_KEY);
    }
    return catalog;
  });

  const loadUnlocked = Effect.fn("mobile.connectionStorage.loadCatalog")(function* () {
    const cached = yield* Ref.get(state);
    if (Option.isSome(cached)) {
      return cached.value;
    }
    const raw = yield* getItem(CONNECTION_CATALOG_KEY);
    let catalog: ConnectionCatalogDocumentType;
    if (raw !== null && raw.trim() !== "") {
      catalog = yield* decodeCatalog(raw).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Discarding corrupt mobile connection catalog", error).pipe(
            Effect.andThen(deleteItem(CONNECTION_CATALOG_KEY)),
            Effect.andThen(loadLegacyCatalog()),
          ),
        ),
      );
    } else {
      catalog = yield* loadLegacyCatalog();
    }
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });

  const read = lock.withPermits(1)(loadUnlocked());
  const save = Effect.fnUntraced(function* (catalog: ConnectionCatalogDocumentType) {
    yield* setItem(CONNECTION_CATALOG_KEY, yield* encodeCatalog(catalog));
    yield* Ref.set(state, Option.some(catalog));
    unsaved = false;
  }, Effect.uninterruptible);
  const update: CatalogStore["update"] = Effect.fn("mobile.connectionStorage.updateCatalog")(
    function* (transform) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* loadUnlocked();
          const next = transform(current);
          if (next === current) return;
          yield* saveLock.withPermits(1)(save(next));
        }),
      );
    },
  );

  const updateSoon: CatalogStore["updateSoon"] = Effect.fn(
    "mobile.connectionStorage.updateCatalogSoon",
  )(function* (transform) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* loadUnlocked();
        const next = transform(current);
        if (next === current) return;
        yield* Ref.set(state, Option.some(next));
        unsaved = true;
        Queue.offerUnsafe(saveRequests, undefined);
      }),
    );
  });

  // Whether the save worked. Readers go on meanwhile, as it holds only `saveLock`.
  const flush = saveLock
    .withPermits(1)(
      Effect.suspend(() => {
        // In one step, as this does not hold `lock`: a change in between would count as saved.
        const catalog = Ref.getUnsafe(state);
        if (!unsaved || Option.isNone(catalog)) return Effect.void;
        // A change during the save asks for the next one.
        unsaved = false;
        return encodeCatalog(catalog.value).pipe(
          Effect.flatMap((encoded) => setItem(CONNECTION_CATALOG_KEY, encoded)),
          Effect.tapError(() => Effect.sync(() => (unsaved = true))),
        );
      }),
    )
    .pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not save the connection catalog.", error).pipe(Effect.as(false)),
      ),
      Effect.uninterruptible,
      Effect.withSpan("mobile.connectionStorage.flushCatalog"),
    );
  const appMoves = Effect.callback<void>((resume) => {
    const stop = appState?.onChange(() => {
      stop?.();
      resume(Effect.void);
    });
    return Effect.sync(() => stop?.());
  });
  // A Keychain that was locked opens when the user comes back.
  const retryFlush = Effect.raceFirst(appMoves, Queue.take(saveRequests)).pipe(
    Effect.timeoutOption(SAVE_RETRY_DELAY),
    Effect.andThen(flush),
  );
  yield* Effect.addFinalizer(() => flush);
  yield* Queue.take(saveRequests).pipe(
    // A closed app may never come back, and Android stops its timers.
    Effect.andThen(Wakeups.awaitAppClosed(appState).pipe(Effect.timeoutOption(SAVE_DELAY))),
    Effect.andThen(flush),
    Effect.flatMap((saved) =>
      saved ? Effect.void : Effect.repeat(retryFlush, { until: (retried) => retried }),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  return { read, update, updateSoon } satisfies CatalogStore;
});
