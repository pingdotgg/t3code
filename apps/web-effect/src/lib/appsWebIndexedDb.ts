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

/**
 * Per-handle reader for an apps/web IndexedDB database that remembers once it is absent so cache
 * misses never keep creating and aborting a nonexistent database.
 */
export const makeAppsWebIndexedDbReader = (databaseName: string) => {
  let state: "unknown" | "present" | "missing" = "unknown";
  let probing: Promise<"present" | "missing" | "unknown"> | null = null;

  const probe = (): Promise<"present" | "missing" | "unknown"> => {
    if (state !== "unknown") return Promise.resolve(state);
    if (probing !== null) return probing;
    if (typeof indexedDB === "undefined") {
      state = "missing";
      return Promise.resolve(state);
    }
    if (typeof indexedDB.databases !== "function") {
      return Promise.resolve("unknown");
    }
    probing = indexedDB
      .databases()
      .then((list) => {
        if (state === "unknown") {
          state = list.some((entry) => entry.name === databaseName) ? "present" : "missing";
        }
        return state;
      })
      .catch(() => "unknown" as const)
      .finally(() => {
        probing = null;
      });
    return probing;
  };

  const read = (storeName: string, key: IDBValidKey): Effect.Effect<unknown> =>
    Effect.suspend(() => {
      if (state === "missing") return Effect.undefined;
      const openAndRead = Effect.callback<unknown>((resume) => {
        if (typeof indexedDB === "undefined") {
          state = "missing";
          resume(Effect.undefined);
          return;
        }
        try {
          const request = indexedDB.open(databaseName);
          request.addEventListener("upgradeneeded", () => {
            state = "missing";
            request.transaction?.abort();
          });
          request.addEventListener("error", (event) => {
            event.preventDefault();
            resume(Effect.undefined);
          });
          request.addEventListener("success", () => {
            state = "present";
            const database = request.result;
            try {
              if (!database.objectStoreNames.contains(storeName)) {
                database.close();
                resume(Effect.undefined);
                return;
              }
              const get = database
                .transaction(storeName, "readonly")
                .objectStore(storeName)
                .get(key);
              get.addEventListener("success", () => {
                database.close();
                resume(Effect.succeed(get.result));
              });
              get.addEventListener("error", (event) => {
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
      if (state === "present") return openAndRead;
      return Effect.flatMap(Effect.promise(probe), (probed) =>
        probed === "missing" ? Effect.undefined : openAndRead,
      );
    });

  return {
    isMissing: () => state === "missing",
    probe: () => Effect.promise(probe),
    read,
  };
};
