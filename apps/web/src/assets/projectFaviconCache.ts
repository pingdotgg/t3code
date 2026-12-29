import {
  createProjectFaviconCache,
  createProjectFaviconImageLoader,
  PROJECT_FAVICON_MAX_DATA_URL_LENGTH,
  PROJECT_FAVICON_THUMBNAIL_SIZE,
  type ProjectFaviconClearToken,
  type ProjectFaviconStorage,
} from "@t3tools/client-runtime/project-favicon-cache";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const DATABASE_NAME = "t3code:project-favicons";
const DATABASE_VERSION = 2;
const STORE_NAME = "images";
const CLEAR_GEN_KEY = "meta:clear-generation";
const CLEAR_ENV_PREFIX = "meta:clear-env:";

interface DbState {
  database?: Promise<IDBDatabase> | undefined;
  connection?: IDBDatabase | undefined;
}

const asCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

function forget(state: DbState, db: IDBDatabase) {
  if (state.connection !== db) return;
  state.connection = undefined;
  state.database = undefined;
}

function openDatabase(state: DbState) {
  return (state.database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      for (const name of request.result.objectStoreNames) {
        if (name !== STORE_NAME) request.result.deleteObjectStore(name);
      }
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    });
    request.addEventListener("success", () => {
      const db = request.result;
      db.addEventListener("close", () => forget(state, db));
      // Another tab upgrading or deleting the cache waits on this connection.
      db.addEventListener("versionchange", () => {
        forget(state, db);
        db.close();
      });
      state.connection = db;
      state.database = Promise.resolve(db);
      resolve(db);
    });
    request.addEventListener("error", () => {
      state.database = undefined;
      reject(request.error);
    });
    // A blocked open stays pending until other tabs close their connections, and a new open
    // would queue behind it. Fail fast meanwhile; its eventual success replaces the rejection.
    request.addEventListener("blocked", () => reject(new Error("Project icon cache is blocked.")));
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
  state: DbState,
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
  retry = true,
): Promise<A | undefined> {
  const db = await openDatabase(state);
  let transaction: IDBTransaction;
  try {
    transaction = db.transaction(STORE_NAME, mode);
  } catch (error) {
    // Browsers can close a connection without a close event.
    if (error instanceof DOMException && error.name === "InvalidStateError") {
      forget(state, db);
      if (retry) return withStore(state, mode, use, false);
    }
    throw error;
  }
  const request = use(transaction.objectStore(STORE_NAME));
  await completed(transaction);
  return request?.result;
}

function readToken(
  store: IDBObjectStore,
  environmentId: EnvironmentId,
  onToken: (token: ProjectFaviconClearToken) => void,
) {
  const gen = store.get(CLEAR_GEN_KEY);
  const env = store.get(`${CLEAR_ENV_PREFIX}${environmentId}`);
  env.addEventListener("success", () =>
    onToken({ generation: asCount(gen.result), environmentRevision: asCount(env.result) }),
  );
}

export function createIndexedDbProjectFaviconStorage(): ProjectFaviconStorage {
  const db: DbState = {};
  let channel: BroadcastChannel | undefined;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(DATABASE_NAME);
    } catch {}
  }

  return {
    list: async () => (await withStore(db, "readonly", (store) => store.getAll())) ?? [],
    readClearToken: async (environmentId) => {
      let token: ProjectFaviconClearToken = { generation: 0, environmentRevision: 0 };
      await withStore(db, "readonly", (store) =>
        readToken(store, environmentId, (next) => (token = next)),
      );
      return token;
    },
    put: async (key, entry, clearToken) => {
      let written = false;
      await withStore(db, "readwrite", (store) => {
        const write = () => {
          written = true;
          store.put(entry, key);
        };
        if (!clearToken) return write();
        readToken(store, entry.environmentId, (token) => {
          if (
            token.generation === clearToken.generation &&
            token.environmentRevision === clearToken.environmentRevision
          ) {
            write();
          }
        });
      });
      return written;
    },
    remove: async (key) => {
      if (key !== CLEAR_GEN_KEY && !key.startsWith(CLEAR_ENV_PREFIX)) {
        await withStore(db, "readwrite", (store) => store.delete(key));
      }
    },
    clear: async (environmentId) => {
      await withStore(db, "readwrite", (store) => {
        if (environmentId === undefined) {
          const gen = store.get(CLEAR_GEN_KEY);
          gen.addEventListener("success", () => {
            store.clear();
            store.put(asCount(gen.result) + 1, CLEAR_GEN_KEY);
          });
          return;
        }
        const envKey = `${CLEAR_ENV_PREFIX}${environmentId}`;
        const env = store.get(envKey);
        env.addEventListener("success", () => store.put(asCount(env.result) + 1, envKey));
        const cursorRequest = store.openCursor();
        cursorRequest.addEventListener("success", () => {
          const cursor = cursorRequest.result;
          if (!cursor) return;
          if (cursor.value?.environmentId === environmentId) cursor.delete();
          cursor.continue();
        });
      });
      try {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
        channel?.postMessage(environmentId ?? null);
      } catch {}
    },
    subscribeClears: (listener) => {
      channel?.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
        if (data === null) listener(undefined);
        else if (typeof data === "string" && data.length > 0) listener(EnvironmentId.make(data));
      });
    },
  };
}

async function downscaleProjectFavicon(
  image: { readonly mimeType: string; readonly bytes: Uint8Array<ArrayBuffer> },
  signal: AbortSignal,
) {
  const bitmap = await createImageBitmap(new Blob([image.bytes], { type: image.mimeType }));
  try {
    signal.throwIfAborted();
    const canvas = document.createElement("canvas");
    for (const size of [PROJECT_FAVICON_THUMBNAIL_SIZE, PROJECT_FAVICON_THUMBNAIL_SIZE / 2]) {
      const scale = Math.min(1, size / bitmap.width, size / bitmap.height);
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas is unavailable.");
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/webp", 0.85);
      if (dataUrl.length <= PROJECT_FAVICON_MAX_DATA_URL_LENGTH) return dataUrl;
    }
    throw new Error("Project icon thumbnail exceeds the cache limit.");
  } finally {
    bitmap.close();
  }
}

export const projectFaviconCache = createProjectFaviconCache({
  storage: createIndexedDbProjectFaviconStorage(),
  load: createProjectFaviconImageLoader({ downscale: downscaleProjectFavicon }),
});
