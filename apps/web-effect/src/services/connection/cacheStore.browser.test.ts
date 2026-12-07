import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeQueryStore } from "./cacheStore.ts";

const OWN_DATABASE = "t3code:web-effect:connection-cache";
const APPS_WEB_DATABASE = "t3code:connection-runtime";
const BOX = EnvironmentId.make("build-box");
const KEY = JSON.stringify(["environment-data:pull-requests:list", { state: "open" }]);

const deleteDatabase = (name: string) =>
  Effect.callback<void>((resume) => {
    const request = indexedDB.deleteDatabase(name);
    request.addEventListener("success", () => resume(Effect.void));
    request.addEventListener("error", () => resume(Effect.void));
    request.addEventListener("blocked", () => resume(Effect.void));
  });

// apps/web's connection database with one per-query row, as its connection/storage.ts writes it
// (stamped at the epoch the test clock reads).
const seedAppsWebQuery = (payload: string) =>
  Effect.callback<void>((resume) => {
    const request = indexedDB.open(APPS_WEB_DATABASE, 5);
    request.addEventListener("upgradeneeded", () => {
      request.result
        .createObjectStore("query")
        .createIndex("environment-updated", ["environmentId", "updatedAt", "bytes"]);
    });
    request.addEventListener("success", () => {
      const database = request.result;
      const transaction = database.transaction("query", "readwrite");
      transaction
        .objectStore("query")
        .put(
          { environmentId: BOX, payload, updatedAt: 0, bytes: payload.length },
          `${BOX}:v1:${KEY}`,
        );
      transaction.addEventListener("complete", () => {
        database.close();
        resume(Effect.void);
      });
    });
  });

it.effect("a list read apps/web kept is read from its database and kept in this one", () =>
  Effect.gen(function* () {
    yield* deleteDatabase(OWN_DATABASE);
    yield* deleteDatabase(APPS_WEB_DATABASE);
    yield* seedAppsWebQuery('{"kept":true}');
    const store = yield* makeQueryStore;
    assert.deepStrictEqual(yield* store.load(BOX, KEY), Option.some('{"kept":true}'));
    // apps/web's row is left as it was; this app answers from its own copy from now on.
    yield* deleteDatabase(APPS_WEB_DATABASE);
    assert.deepStrictEqual(yield* store.load(BOX, KEY), Option.some('{"kept":true}'));
    yield* store.save(BOX, KEY, '{"fresh":true}');
    assert.deepStrictEqual(yield* store.load(BOX, KEY), Option.some('{"fresh":true}'));
  }).pipe(Effect.scoped),
);
