import {
  createProjectFaviconCache as createSharedProjectFaviconCache,
  createProjectFaviconImageLoader,
  PROJECT_FAVICON_MAX_DATA_URL_LENGTH,
  PROJECT_FAVICON_THUMBNAIL_SIZE,
  type ProjectFaviconEntry,
  type ProjectFaviconTarget,
} from "@t3tools/client-runtime/project-favicon-cache";
import { getProjectFaviconResourceKey } from "@t3tools/shared/projectFavicon";
import type { SQLiteDatabase } from "expo-sqlite";
import * as Effect from "effect/Effect";

import type * as MobileDatabase from "../persistence/mobile-database-service";

const CACHE_KIND = "project-favicon";
const CACHE_SCHEMA_VERSION = 1;
const IMAGE_DATA_URL_PATTERN =
  /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/]+={0,2}$/;

type FaviconDatabaseProvider = () => SQLiteDatabase | null;

let database: MobileDatabase.MobileDatabase["Service"] | undefined;
let databaseProvider: FaviconDatabaseProvider | null = null;
const syncDataUrls = new Map<string, string>();
let syncHydrated = false;
let syncPayloadReader: (() => ReadonlyArray<string>) | null = null;

/** Registers the shared SQLite handle provider (called automatically by mobile-database.ts). */
export function setProjectFaviconDatabaseProvider(provider: FaviconDatabaseProvider | null): void {
  databaseProvider = provider;
}

function getSharedDatabaseSync(): SQLiteDatabase | null {
  if (databaseProvider !== null) return databaseProvider();
  const isVitest = typeof process !== "undefined" && Boolean(process.env?.VITEST);
  if (isVitest) return null;
  try {
    const mobileDb =
      require("../persistence/mobile-database") as typeof import("../persistence/mobile-database");
    return mobileDb.getSharedMobileDatabaseSync();
  } catch {
    return null;
  }
}

function readPayloadsFromSqliteSync(): ReadonlyArray<string> {
  try {
    // Reuse the shared WAL / busy_timeout SQLite handle rather than opening a competing connection.
    const db = getSharedDatabaseSync();
    if (db === null) return [];
    const rows = db.getAllSync<{ readonly payload: string }>(
      "SELECT payload FROM client_cache WHERE kind = ? ORDER BY updated_at",
      CACHE_KIND,
    );
    return rows.map((row) => row.payload);
  } catch {
    return [];
  }
}

function recordSyncEntry(raw: unknown): void {
  if (typeof raw !== "object" || raw === null) return;
  const record = raw as Record<string, unknown>;
  const environmentId = record.environmentId;
  const cwd = record.cwd;
  const faviconPath = record.faviconPath;
  const dataUrl = record.dataUrl;
  if (
    typeof environmentId !== "string" ||
    typeof cwd !== "string" ||
    (faviconPath !== null && faviconPath !== undefined && typeof faviconPath !== "string") ||
    typeof dataUrl !== "string" ||
    dataUrl.length > PROJECT_FAVICON_MAX_DATA_URL_LENGTH ||
    !IMAGE_DATA_URL_PATTERN.test(dataUrl)
  ) {
    return;
  }
  syncDataUrls.set(getProjectFaviconResourceKey(environmentId, cwd, faviconPath ?? null), dataUrl);
}

function hydrateSyncDataUrlsOnce(): void {
  if (syncHydrated) return;
  syncHydrated = true;
  const payloads = (syncPayloadReader ?? readPayloadsFromSqliteSync)();
  for (const payload of payloads) {
    try {
      recordSyncEntry(JSON.parse(payload));
    } catch {}
  }
}

/**
 * Synchronously reads a cached project favicon `data:` URI from the in-memory mirror,
 * hydrating once from the shared SQLite handle on first access so Home Frame 1 renders
 * cached icons without Effect Atom/Stream allocation.
 */
export function peekProjectFaviconDataUrlSync(target: ProjectFaviconTarget): string | null {
  hydrateSyncDataUrlsOnce();
  return (
    syncDataUrls.get(
      getProjectFaviconResourceKey(target.environmentId, target.cwd, target.faviconPath),
    ) ?? null
  );
}

export function setProjectFaviconSyncReaderForTests(
  reader: (() => ReadonlyArray<string>) | null,
): void {
  syncPayloadReader = reader;
  syncDataUrls.clear();
  syncHydrated = false;
}

export function resetProjectFaviconSyncCacheForTests(): void {
  syncPayloadReader = null;
  syncDataUrls.clear();
  syncHydrated = false;
}

export function attachProjectFaviconDatabase(service: MobileDatabase.MobileDatabase["Service"]) {
  database = service;
}

const runDatabase = <A, E>(
  use: (database: MobileDatabase.MobileDatabase["Service"]) => Effect.Effect<A, E>,
) =>
  database
    ? Effect.runPromise(use(database))
    : Promise.reject(new Error("Project icon storage is not attached."));

/** expo-image encodes only through disk cache; remove the temporary frame after reading bytes. */
export async function downscaleProjectFavicon(
  image: { readonly url: string },
  signal: AbortSignal,
) {
  const [{ Image }, { File }] = await Promise.all([
    import("expo-image"),
    import("expo-file-system"),
  ]);
  for (const size of [PROJECT_FAVICON_THUMBNAIL_SIZE, PROJECT_FAVICON_THUMBNAIL_SIZE / 2]) {
    signal.throwIfAborted();
    const decoded = await Image.loadAsync(image.url, { maxWidth: size, maxHeight: size });
    const cacheKey = `t3-favicon-thumbnail:${size}:${image.url}`;
    try {
      signal.throwIfAborted();
      if (decoded.width > size || decoded.height > size) {
        throw new Error("Project icon was not resized.");
      }
      await Image.writeToCacheAsync(decoded, cacheKey);
      const path = await Image.getCachePathAsync(cacheKey);
      if (!path) throw new Error("Project icon thumbnail was not written.");
      const file = new File(path.startsWith("file:") ? path : `file://${path}`);
      try {
        if (file.size > PROJECT_FAVICON_MAX_DATA_URL_LENGTH) continue;
        const base64 = await file.base64();
        // SDWebImage chooses JPEG for opaque images and PNG for transparency; Glide always writes PNG.
        const mimeType = base64.startsWith("/9j/")
          ? "image/jpeg"
          : base64.startsWith("iVBORw0KGgo")
            ? "image/png"
            : null;
        if (!mimeType) throw new Error("Unsupported project icon thumbnail encoding.");
        const dataUrl = `data:${mimeType};base64,${base64}`;
        if (dataUrl.length <= PROJECT_FAVICON_MAX_DATA_URL_LENGTH) return dataUrl;
      } finally {
        file.delete();
      }
    } finally {
      decoded.release();
    }
  }
  throw new Error("Project icon thumbnail exceeds the cache limit.");
}

export const projectFaviconDatabaseCache = createSharedProjectFaviconCache({
  storage: {
    list: () =>
      runDatabase((database) =>
        database.listCache(CACHE_KIND).pipe(
          Effect.map((payloads) =>
            payloads.flatMap((payload): Array<unknown> => {
              try {
                const parsed: unknown = JSON.parse(payload);
                recordSyncEntry(parsed);
                return [parsed];
              } catch {
                return [];
              }
            }),
          ),
        ),
      ),
    put: (key, entry: ProjectFaviconEntry) => {
      syncDataUrls.set(key, entry.dataUrl);
      return runDatabase((database) =>
        database.saveCache(
          entry.environmentId,
          CACHE_KIND,
          key,
          CACHE_SCHEMA_VERSION,
          JSON.stringify(entry),
        ),
      );
    },
    remove: (key, entry) => {
      syncDataUrls.delete(key);
      return runDatabase((database) => database.removeCache(entry.environmentId, CACHE_KIND, key));
    },
  },
  load: createProjectFaviconImageLoader({ downscale: downscaleProjectFavicon }),
});
