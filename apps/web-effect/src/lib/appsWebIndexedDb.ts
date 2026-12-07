import * as Effect from "effect/Effect";

/**
 * One value from a database apps/web keeps on this origin, or undefined when the database, its
 * store or the value is missing or can't be read. Never creates or upgrades the database: opening
 * it without a version takes whatever version apps/web left, and a database that does not exist
 * yet is abandoned before it is created, so apps/web later creates it as it always would.
 */
export const readAppsWebIndexedDbValue = (
  databaseName: string,
  storeName: string,
  key: IDBValidKey,
): Effect.Effect<unknown> =>
  Effect.callback<unknown>((resume) => {
    if (typeof indexedDB === "undefined") {
      resume(Effect.undefined);
      return;
    }
    try {
      const request = indexedDB.open(databaseName);
      // Fires only for a database that does not exist; aborting leaves nothing behind.
      request.addEventListener("upgradeneeded", () => request.transaction?.abort());
      request.addEventListener("error", (event) => {
        event.preventDefault();
        resume(Effect.undefined);
      });
      request.addEventListener("success", () => {
        const database = request.result;
        try {
          if (!database.objectStoreNames.contains(storeName)) {
            database.close();
            resume(Effect.undefined);
            return;
          }
          const read = database.transaction(storeName, "readonly").objectStore(storeName).get(key);
          read.addEventListener("success", () => {
            database.close();
            resume(Effect.succeed(read.result));
          });
          read.addEventListener("error", (event) => {
            event.preventDefault();
            database.close();
            resume(Effect.undefined);
          });
        } catch {
          database.close();
          resume(Effect.undefined);
        }
      });
    } catch {
      resume(Effect.undefined);
    }
  });
