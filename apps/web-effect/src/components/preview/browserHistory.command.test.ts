import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { appsWebHistoryFor, ImportAppsWebHistory, withAppsWebHistory } from "./browserHistory.ts";

// As apps/web's browserHistoryStore keeps it (its IndexedDB record, or this localStorage file).
const history = {
  byProjectKey: {
    "github.com/acme/app": [
      { url: "http://localhost:5173/", lastVisitedAt: 100, title: "Dashboard" },
      { url: "http://user:secret@localhost:5173/settings", lastVisitedAt: 300 },
      { url: "not a url", lastVisitedAt: 50 },
      { url: "http://localhost:5173/", lastVisitedAt: 20 },
    ],
    "github.com/acme/other": [{ url: "http://localhost:3000/", lastVisitedAt: 900 }],
  },
  projectKeyByThreadKey: { "env-1:thread-1": "github.com/acme/app" },
};

describe("apps/web's browser history", () => {
  it("gives the thread's project's visits, newest first, one per page, without credentials", () => {
    assert.deepStrictEqual(appsWebHistoryFor([history], "thread-1"), [
      { url: "http://localhost:5173/settings", lastVisitedAt: 300 },
      { url: "http://localhost:5173/", lastVisitedAt: 100, title: "Dashboard" },
    ]);
    // A thread apps/web never registered has no project to read.
    assert.deepStrictEqual(appsWebHistoryFor([history], "thread-2"), []);
  });

  it("joins this app's own visits, the newest of each page kept", () => {
    assert.deepStrictEqual(
      withAppsWebHistory(
        [{ url: "http://localhost:5173/", lastVisitedAt: 500 }],
        appsWebHistoryFor([history], "thread-1"),
      ),
      [
        { url: "http://localhost:5173/", lastVisitedAt: 500 },
        { url: "http://localhost:5173/settings", lastVisitedAt: 300 },
      ],
    );
  });

  it.effect("is read on a history's first use here, and not once this app keeps its own", () =>
    Effect.gen(function* () {
      const values = new Map([
        ["t3code:browser-history:v1", JSON.stringify({ state: history, version: 1 })],
      ]);
      vi.stubGlobal("window", {
        localStorage: { getItem: (key: string) => values.get(key) ?? null },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const imported = yield* ImportAppsWebHistory.make({
        key: "project:project-1",
        threadId: "thread-1",
      }).effect;
      assert.lengthOf(imported, 2);
      values.set("t3code.effect.browserHistory:project:project-1", "[]");
      const again = yield* ImportAppsWebHistory.make({
        key: "project:project-1",
        threadId: "thread-1",
      }).effect;
      assert.deepStrictEqual(again, []);
    }).pipe(Effect.scoped),
  );
});
