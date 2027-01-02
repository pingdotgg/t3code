import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

// apps/web's key and format (connection/threadTriageOutboxStore.ts), so settles and snoozes taken
// offline in either app still sync after the switch.
const KEY = "t3code:thread-triage-outbox";

async function withOutboxLock(signal: AbortSignal, modify: () => void) {
  if (navigator.locks) return navigator.locks.request(KEY, { signal }, modify);

  // Plain HTTP LAN tabs lack Web Locks. IndexedDB serializes readwrite transactions on one store.
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(KEY);
    open.onupgradeneeded = () => open.result.createObjectStore(KEY);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(KEY, "readwrite");
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore(KEY).get(KEY).onsuccess = () => {
        try {
          if (!signal.aborted) modify();
          // A later transaction abort cannot roll back the localStorage write.
          resolve();
        } catch (cause) {
          reject(cause);
        }
      };
    });
  } finally {
    database.close();
  }
}

/** In localStorage, so tabs share it and clearing the environment cache keeps unsynced changes. */
export const browserThreadTriageOutboxStore = makeThreadTriageOutboxStore(
  (next) =>
    // Tabs read, change and write the outbox one at a time, so one never drops another's entry.
    Effect.tryPromise({
      try: (signal) =>
        withOutboxLock(signal, () => {
          const value = next(window.localStorage.getItem(KEY));
          if (value !== null) window.localStorage.setItem(KEY, value);
        }),
      catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
    }),
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (event: StorageEvent) => {
          if (event.key === KEY || event.key === null) Queue.offerUnsafe(queue, undefined);
        };
        window.addEventListener("storage", listener);
        return listener;
      }),
      (listener) => Effect.sync(() => window.removeEventListener("storage", listener)),
    ).pipe(Effect.asVoid),
  ),
);
