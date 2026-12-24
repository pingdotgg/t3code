import {
  createHtmlRenderCache,
  createHtmlRenderLoader,
  HTML_RENDER_CACHE_MAX_BYTES,
  HTML_RENDER_CACHE_MAX_ENTRIES,
  htmlRenderCacheKey,
} from "@t3tools/client-runtime/html-render-cache";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const DATABASE_NAME = "t3code:html-renders";
const DATABASE_VERSION = 1;
const STORE_NAME = "documents";
const ENVIRONMENT_INDEX = "environmentId";
const UPDATED_INDEX = "updatedAt-bytes";

interface StoredHtmlRenderRecord {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly html: string;
  readonly bytes: number;
  readonly updatedAt: number;
}

let database: Promise<IDBDatabase> | undefined;
let connection: IDBDatabase | undefined;

function forget(db: IDBDatabase) {
  if (connection !== db) return;
  connection = undefined;
  database = undefined;
}

function openDatabase() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("HTML render cache is unavailable."));
  }
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      const db = request.result;
      const store = db.objectStoreNames.contains(STORE_NAME)
        ? request.transaction?.objectStore(STORE_NAME)
        : db.createObjectStore(STORE_NAME);
      if (store && !store.indexNames.contains(ENVIRONMENT_INDEX)) {
        store.createIndex(ENVIRONMENT_INDEX, "environmentId");
      }
      if (store && !store.indexNames.contains(UPDATED_INDEX)) {
        store.createIndex(UPDATED_INDEX, ["updatedAt", "bytes"]);
      }
    });
    request.addEventListener("success", () => {
      const db = request.result;
      db.addEventListener("close", () => forget(db));
      // Another tab upgrading or deleting the cache waits on this connection.
      db.addEventListener("versionchange", () => {
        forget(db);
        db.close();
      });
      connection = db;
      database = Promise.resolve(db);
      resolve(db);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
    request.addEventListener("blocked", () => reject(new Error("HTML render cache is blocked.")));
  }));
}

function completed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
  retry = true,
): Promise<A | undefined> {
  const db = await openDatabase();
  let transaction: IDBTransaction;
  try {
    transaction = db.transaction(STORE_NAME, mode);
  } catch (error) {
    // Browsers can close a connection without a close event.
    if (error instanceof DOMException && error.name === "InvalidStateError") {
      forget(db);
      if (retry) return withStore(mode, use, false);
    }
    throw error;
  }
  const request = use(transaction.objectStore(STORE_NAME));
  await completed(transaction);
  return request?.result;
}

export const htmlRenderCache = createHtmlRenderCache({
  storage: {
    get: async ({ environmentId, attachmentId }) => {
      const record = (await withStore("readonly", (store) =>
        store.get(htmlRenderCacheKey(environmentId, attachmentId)),
      )) as StoredHtmlRenderRecord | undefined;
      return typeof record?.html === "string" ? record.html : null;
    },
    put: async ({ environmentId, attachmentId }, html, bytes, updatedAt) => {
      await withStore("readwrite", (store) => {
        store.put(
          {
            environmentId,
            attachmentId,
            html,
            bytes,
            updatedAt,
          } satisfies StoredHtmlRenderRecord,
          htmlRenderCacheKey(environmentId, attachmentId),
        );
        let kept = 0;
        let totalBytes = 0;
        const cursorRequest = store.index(UPDATED_INDEX).openKeyCursor(null, "prev");
        cursorRequest.addEventListener("success", () => {
          const cursor = cursorRequest.result;
          if (cursor === null) return;
          const [, rowBytes] = cursor.key as [number, number];
          kept += 1;
          totalBytes += rowBytes;
          if (kept > HTML_RENDER_CACHE_MAX_ENTRIES || totalBytes > HTML_RENDER_CACHE_MAX_BYTES) {
            store.delete(cursor.primaryKey);
          }
          cursor.continue();
        });
      });
    },
    clearEnvironment: async (environmentId) => {
      await withStore("readwrite", (store) => {
        const cursorRequest = store
          .index(ENVIRONMENT_INDEX)
          .openKeyCursor(IDBKeyRange.only(environmentId));
        cursorRequest.addEventListener("success", () => {
          const cursor = cursorRequest.result;
          if (cursor === null) return;
          store.delete(cursor.primaryKey);
          cursor.continue();
        });
      });
    },
    clearAll: async () => {
      await withStore("readwrite", (store) => {
        store.clear();
      });
    },
  },
  load: createHtmlRenderLoader(),
});
