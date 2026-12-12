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

import { readAppsWebIndexedDbValue } from "../../lib/appsWebIndexedDb.ts";
import { desktopBridge } from "../../lib/desktop.ts";

// Its own key: apps/web keeps its catalog in IndexedDB, and each app writes only its own. In
// Electron both keep it in the desktop's secure store, as only one of them runs in a profile.
const CATALOG_KEY = "t3code:web-effect:connection-catalog";
// apps/web's connection/storage.ts catalog, read once to carry saved machines over.
const APPS_WEB_DATABASE = "t3code:connection-runtime";
const APPS_WEB_CATALOG_STORE = "catalog";
const APPS_WEB_CATALOG_KEY = "document";

const CatalogJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeCatalog = Schema.decodeUnknownEffect(CatalogJson);
const encodeCatalog = Schema.encodeEffect(CatalogJson);
const decodeCatalogOption = Schema.decodeUnknownOption(CatalogJson);
const encodeCatalogOption = Schema.encodeOption(CatalogJson);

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

/**
 * apps/web's stored catalog as this app stores it: the same document, re-encoded so only what
 * decodes is kept. None when it is missing or doesn't decode.
 */
export const catalogFromAppsWeb = (stored: unknown): Option.Option<string> =>
  typeof stored === "string" && stored.trim() !== ""
    ? decodeCatalogOption(stored).pipe(Option.flatMap(encodeCatalogOption))
    : Option.none();

/**
 * This browser's catalog. Before this app saved one, the machines saved and paired in apps/web on
 * this origin carry over once, credentials included; apps/web's own copy is left as it was.
 */
export const browserCatalogBackend: CatalogBackend = {
  read: Effect.gen(function* () {
    const own = yield* Effect.try({
      try: () => window.localStorage.getItem(CATALOG_KEY),
      catch: storageError,
    });
    if (own !== null) return own;
    const carried = catalogFromAppsWeb(
      yield* readAppsWebIndexedDbValue(
        APPS_WEB_DATABASE,
        APPS_WEB_CATALOG_STORE,
        APPS_WEB_CATALOG_KEY,
      ),
    );
    if (Option.isNone(carried)) return null;
    yield* Effect.try({
      try: () => window.localStorage.setItem(CATALOG_KEY, carried.value),
      catch: storageError,
    }).pipe(Effect.ignore);
    return carried.value;
  }),
  write: (raw) =>
    Effect.try({
      try: () => window.localStorage.setItem(CATALOG_KEY, raw),
      catch: storageError,
    }),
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
