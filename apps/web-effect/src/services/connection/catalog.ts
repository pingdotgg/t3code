import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
} from "@t3tools/client-runtime/platform";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { msg } from "gt-i18n";

import { desktopBridge } from "../../lib/desktop.ts";
import { CATALOG_STORE_NAME, openDatabase, read, write } from "./cacheStore.ts";

// In a browser, apps/web's catalog in its connection database, which both apps read and write. In
// Electron both keep it in the desktop's secure store.
const CATALOG_KEY = "document";

const CatalogJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeCatalog = Schema.decodeUnknownEffect(CatalogJson);
const encodeCatalog = Schema.encodeEffect(CatalogJson);

export const storageError = (cause: unknown) =>
  new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: `Could not use saved connections: ${String(cause)}`,
  });

export interface CatalogBackend {
  readonly read: Effect.Effect<string | null, ConnectionTransientError>;
  readonly write: (
    raw: string,
    sshTunnelClaim?: string,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

/** One use of the connection database, closed after. */
const withCatalogStore = <A, E>(use: (database: IDBDatabase) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(openDatabase, use, (database) => Effect.sync(() => database.close()));

export const browserCatalogBackend: CatalogBackend = {
  read: withCatalogStore((database) => read(database, CATALOG_STORE_NAME, CATALOG_KEY)).pipe(
    Effect.map((raw) => (typeof raw === "string" ? raw : null)),
    Effect.mapError(storageError),
  ),
  write: (raw) =>
    withCatalogStore((database) => write(database, CATALOG_STORE_NAME, CATALOG_KEY, raw)).pipe(
      Effect.mapError(storageError),
    ),
};

// The desktop keeps saved connections (and their credentials) encrypted, and settles an SSH add's
// tunnel claim with the save that records it.
const desktopCatalogBackend = (bridge: NonNullable<typeof desktopBridge>): CatalogBackend => ({
  read: Effect.tryPromise({ try: () => bridge.getConnectionCatalog(), catch: storageError }),
  write: (raw, sshTunnelClaim) =>
    Effect.tryPromise({
      try: () => bridge.setConnectionCatalog(raw, sshTunnelClaim),
      catch: storageError,
    }).pipe(
      Effect.flatMap((stored) =>
        stored
          ? Effect.void
          : Effect.fail(
              storageError(msg("Desktop secure storage is unavailable in this system context.")),
            ),
      ),
    ),
});

export const platformCatalogBackend = (): CatalogBackend =>
  desktopBridge === undefined ? browserCatalogBackend : desktopCatalogBackend(desktopBridge);

/** The connection catalog, cached in memory and written behind a lock. */
export const makeCatalog = Effect.fn("makeCatalog")(function* (backend: CatalogBackend) {
  const state = yield* Ref.make(Option.none<ConnectionCatalogDocument>());
  const lock = yield* Semaphore.make(1);
  // Other tabs and windows write this document too. `stored` skips the cached copy, so a write
  // here starts from their changes and does not undo them, such as a removal record.
  const load = Effect.fnUntraced(function* (stored: boolean) {
    const cached = yield* Ref.get(state);
    if (!stored && Option.isSome(cached)) return cached.value;
    const raw = yield* backend.read.pipe(Effect.orElseSucceed(() => null));
    const catalog =
      raw === null || raw.trim() === ""
        ? EMPTY_CONNECTION_CATALOG_DOCUMENT
        : yield* decodeCatalog(raw).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Discarding a corrupt connection catalog.", { error }),
            ),
            Effect.orElseSucceed(() => EMPTY_CONNECTION_CATALOG_DOCUMENT),
          );
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });
  const read = lock.withPermits(1)(load(false));
  const readStored = lock.withPermits(1)(load(true));
  const update = (
    transform: (catalog: ConnectionCatalogDocument) => ConnectionCatalogDocument,
    sshTunnelClaim?: string,
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const next = transform(yield* load(true));
        const raw = yield* encodeCatalog(next).pipe(Effect.mapError(storageError));
        yield* backend.write(raw, sshTunnelClaim);
        yield* Ref.set(state, Option.some(next));
      }),
    );
  return { read, readStored, update };
});
