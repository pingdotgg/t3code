import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { browserHistoryKey, historyAtom } from "./browserHistory.ts";

const DATABASE = "t3code:browser-history:v1";

const request = <A>(make: () => IDBRequest<A>) =>
  Effect.promise(
    () =>
      new Promise<A>((resolve, reject) => {
        const pending = make();
        pending.addEventListener("success", () => resolve(pending.result));
        pending.addEventListener("error", () => reject(pending.error));
      }),
  );

const open = request(() => {
  const opening = indexedDB.open(DATABASE, 1);
  opening.addEventListener("upgradeneeded", () => opening.result.createObjectStore("history"));
  return opening;
});

// apps/web's record, as its browserHistoryStore puts it.
const seed = Effect.flatMap(open, (db) =>
  request(() =>
    db
      .transaction("history", "readwrite")
      .objectStore("history")
      .put(
        {
          byProjectKey: {
            "github.com/acme/app": [{ url: "http://localhost:5173/", lastVisitedAt: 100 }],
          },
          projectKeyByThreadKey: { "local:thread-1": "github.com/acme/app" },
        },
        DATABASE,
      ),
  ).pipe(Effect.ensuring(Effect.sync(() => db.close()))),
);

const saved = Effect.flatMap(open, (db) =>
  request(() => db.transaction("history").objectStore("history").get(DATABASE)).pipe(
    Effect.ensuring(Effect.sync(() => db.close())),
  ),
);

/** The next change another tab of either app would hear about. */
const nextChange = Effect.callback<void>((resume) => {
  const channel = new BroadcastChannel(DATABASE);
  channel.addEventListener("message", () => resume(Effect.void), { once: true });
  return Effect.sync(() => channel.close());
});

it.live("the history is apps/web's IndexedDB record, which a visit here updates", () =>
  Effect.gen(function* () {
    yield* request(() => indexedDB.deleteDatabase(DATABASE));
    yield* seed;
    const registry = AtomRegistry.make();
    const app = historyAtom(browserHistoryKey(null, "github.com/acme/app"));
    const loaded = Effect.callback<void>((resume) => {
      const check = () => {
        if (registry.get(app).length > 0) resume(Effect.void);
      };
      const stop = registry.subscribe(app, check);
      check();
      return Effect.sync(stop);
    });
    yield* loaded;
    assert.deepStrictEqual(registry.get(app), [
      { url: "http://localhost:5173/", lastVisitedAt: 100 },
    ]);

    const changed = yield* Effect.forkChild(nextChange);
    registry.set(app, { _tag: "Visited", url: "http://localhost:5173/settings", at: 200 });
    yield* Fiber.join(changed);
    assert.deepStrictEqual(yield* saved, {
      byProjectKey: {
        "github.com/acme/app": [
          { url: "http://localhost:5173/settings", lastVisitedAt: 200 },
          { url: "http://localhost:5173/", lastVisitedAt: 100 },
        ],
      },
      projectKeyByThreadKey: { "local:thread-1": "github.com/acme/app" },
    });
    registry.dispose();
    yield* request(() => indexedDB.deleteDatabase(DATABASE));
  }),
);
