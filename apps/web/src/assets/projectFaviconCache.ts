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
const CLEAR_STATE_KEY = "meta:clear-state";

interface ClearState {
  readonly generation: number;
  readonly environments: Readonly<Record<string, number>>;
}

function decodeClearState(value: unknown): ClearState {
  if (typeof value !== "object" || value === null) {
    return { generation: 0, environments: {} };
  }
  const record = value as { readonly generation?: unknown; readonly environments?: unknown };
  const generation =
    typeof record.generation === "number" &&
    Number.isSafeInteger(record.generation) &&
    record.generation >= 0
      ? record.generation
      : 0;
  const environments: Record<string, number> = {};
  if (
    typeof record.environments === "object" &&
    record.environments !== null &&
    !Array.isArray(record.environments)
  ) {
    for (const [key, revision] of Object.entries(record.environments)) {
      if (typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0) {
        environments[key] = revision;
      }
    }
  }
  return { generation, environments };
}

function completed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
}

export function createIndexedDbProjectFaviconStorage(): ProjectFaviconStorage {
  let database: Promise<IDBDatabase> | undefined;
  let connection: IDBDatabase | undefined;
  let channel: BroadcastChannel | undefined;

  const forget = (db: IDBDatabase) => {
    if (connection !== db) return;
    connection = undefined;
    database = undefined;
  };

  const openDatabase = () =>
    (database ??= new Promise<IDBDatabase>((resolve, reject) => {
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
      // A blocked open stays pending until other tabs close their connections, and a new open
      // would queue behind it. Fail fast meanwhile; its eventual success replaces the rejection.
      request.addEventListener("blocked", () =>
        reject(new Error("Project icon cache is blocked.")),
      );
    }));

  const withStore = async <A>(
    mode: IDBTransactionMode,
    use: (store: IDBObjectStore) => IDBRequest<A> | void,
    retry = true,
  ): Promise<A | undefined> => {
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
  };

  const getChannel = () => {
    if (channel || typeof BroadcastChannel === "undefined") return channel;
    try {
      channel = new BroadcastChannel(DATABASE_NAME);
    } catch {
      return undefined;
    }
    return channel;
  };

  const postClear = (environmentId?: EnvironmentId) => {
    const broadcast = getChannel();
    if (!broadcast) return;
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
      broadcast.postMessage({ type: "clear", environmentId: environmentId ?? null });
    } catch {}
  };

  return {
    list: async () => (await withStore("readonly", (store) => store.getAll())) ?? [],
    readClearToken: async (environmentId): Promise<ProjectFaviconClearToken> => {
      const state = decodeClearState(
        await withStore("readonly", (store) => store.get(CLEAR_STATE_KEY)),
      );
      return {
        generation: state.generation,
        environmentRevision: state.environments[environmentId] ?? 0,
      };
    },
    put: async (key, entry, clearToken) => {
      let written = false;
      await withStore("readwrite", (store) => {
        if (clearToken === undefined) {
          written = true;
          store.put(entry, key);
          return;
        }
        const getState = store.get(CLEAR_STATE_KEY);
        getState.addEventListener("success", () => {
          const state = decodeClearState(getState.result);
          if (
            state.generation !== clearToken.generation ||
            (state.environments[entry.environmentId] ?? 0) !== clearToken.environmentRevision
          ) {
            return;
          }
          written = true;
          store.put(entry, key);
        });
      });
      return written;
    },
    remove: async (key) => {
      if (key === CLEAR_STATE_KEY) return;
      await withStore("readwrite", (store) => store.delete(key));
    },
    clear: async (environmentId) => {
      await withStore("readwrite", (store) => {
        const getState = store.get(CLEAR_STATE_KEY);
        getState.addEventListener("success", () => {
          const state = decodeClearState(getState.result);
          if (environmentId === undefined) {
            store.clear();
            store.put(
              { generation: state.generation + 1, environments: {} } satisfies ClearState,
              CLEAR_STATE_KEY,
            );
            return;
          }
          store.put(
            {
              generation: state.generation,
              environments: {
                ...state.environments,
                [environmentId]: (state.environments[environmentId] ?? 0) + 1,
              },
            } satisfies ClearState,
            CLEAR_STATE_KEY,
          );
          const cursorRequest = store.openCursor();
          cursorRequest.addEventListener("success", () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            if (
              cursor.key !== CLEAR_STATE_KEY &&
              typeof cursor.value === "object" &&
              cursor.value !== null &&
              "environmentId" in cursor.value &&
              cursor.value.environmentId === environmentId
            ) {
              cursor.delete();
            }
            cursor.continue();
          });
        });
      });
      postClear(environmentId);
    },
    subscribeClears: (listener) => {
      getChannel()?.addEventListener("message", (event: MessageEvent<unknown>) => {
        const data = event.data;
        if (typeof data !== "object" || data === null) return;
        const message = data as { readonly type?: unknown; readonly environmentId?: unknown };
        if (message.type !== "clear") return;
        if (message.environmentId === null || message.environmentId === undefined) {
          listener(undefined);
        } else if (typeof message.environmentId === "string" && message.environmentId.length > 0) {
          listener(EnvironmentId.make(message.environmentId));
        }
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
