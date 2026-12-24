import { assert, describe, it, vi } from "@effect/vitest";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { memoryStorage } from "../../../testkit/fixtures/AppsWebDrafts.ts";
import { browserHistoryKey, historyAtom, recordVisit } from "./browserHistory.ts";

describe("browser history", () => {
  it("keeps a page opened at [::] or 127.0.0.1 as the same visit as localhost, as apps/web (#51752)", () => {
    const first = recordVisit([], "http://localhost:5173/app", 100);
    const wildcard = recordVisit(first, "http://[::]:5173/app", 200);
    assert.deepStrictEqual(wildcard, [{ url: "http://localhost:5173/app", lastVisitedAt: 200 }]);
    const loopback = recordVisit(wildcard, "http://127.0.0.1:5173/app", 300);
    assert.deepStrictEqual(loopback, [{ url: "http://localhost:5173/app", lastVisitedAt: 300 }]);
    // A LAN address is another page.
    assert.lengthOf(recordVisit(loopback, "http://192.168.1.5:5173/app", 400), 2);
  });

  it("a visit is saved in apps/web's history record, keeping the other projects and thread mappings", () => {
    // apps/web's file where IndexedDB is unavailable, as here.
    const { storage, values } = memoryStorage({
      "t3code:browser-history:v1": JSON.stringify({
        state: {
          byProjectKey: {
            "github.com/acme/app": [
              { url: "http://localhost:5173/", lastVisitedAt: 100, title: "Dashboard" },
            ],
            "github.com/acme/other": [{ url: "http://localhost:3000/", lastVisitedAt: 50 }],
          },
          projectKeyByThreadKey: { "local:thread-1": "github.com/acme/app" },
        },
        version: 1,
      }),
    });
    vi.stubGlobal("window", { localStorage: storage });
    try {
      const registry = AtomRegistry.make();
      const app = historyAtom(browserHistoryKey(null, "github.com/acme/app"));
      assert.deepStrictEqual(registry.get(app), [
        { url: "http://localhost:5173/", lastVisitedAt: 100, title: "Dashboard" },
      ]);
      registry.set(app, { _tag: "Visited", url: "http://localhost:5173/settings", at: 200 });
      registry.set(app, { _tag: "Removed", url: "http://localhost:5173/" });
      assert.deepStrictEqual(JSON.parse(values.get("t3code:browser-history:v1") ?? "null"), {
        state: {
          byProjectKey: {
            "github.com/acme/other": [{ url: "http://localhost:3000/", lastVisitedAt: 50 }],
            "github.com/acme/app": [{ url: "http://localhost:5173/settings", lastVisitedAt: 200 }],
          },
          projectKeyByThreadKey: { "local:thread-1": "github.com/acme/app" },
        },
        version: 1,
      });
      // A thread with no project keeps its visits for the page's life only.
      registry.set(historyAtom(browserHistoryKey("local:thread-2", undefined)), {
        _tag: "Visited",
        url: "http://localhost:4000/",
        at: 300,
      });
      assert.lengthOf(registry.get(historyAtom(browserHistoryKey("local:thread-2", undefined))), 1);
      assert.notInclude(values.get("t3code:browser-history:v1") ?? "", "4000");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a thread's pages are filed under its project, which it keeps before the project loads, as apps/web", () => {
    const { storage, values } = memoryStorage({});
    vi.stubGlobal("window", { localStorage: storage });
    const saved = () => JSON.parse(values.get("t3code:browser-history:v1") ?? "null")?.state;
    const thread = "local:thread-3";
    const unloaded = browserHistoryKey(thread, undefined);
    const loaded = browserHistoryKey(thread, "github.com/acme/app");
    try {
      const first = AtomRegistry.make();
      // Visited before the thread's project loaded: kept in memory until it does.
      first.set(historyAtom(unloaded), { _tag: "Visited", url: "http://localhost:3000/", at: 100 });
      assert.isUndefined(saved());
      // Once it loads, the thread is filed under it and the early visit joins it by its time.
      first.set(historyAtom(loaded), { _tag: "Visited", url: "http://localhost:5173/", at: 300 });
      assert.deepStrictEqual(saved(), {
        byProjectKey: {
          "github.com/acme/app": [
            { url: "http://localhost:5173/", lastVisitedAt: 300 },
            { url: "http://localhost:3000/", lastVisitedAt: 100 },
          ],
        },
        projectKeyByThreadKey: { [thread]: "github.com/acme/app" },
      });
      assert.deepStrictEqual(first.get(historyAtom(unloaded)), first.get(historyAtom(loaded)));

      // After a reload, before the project loads again, the thread still lists and records there.
      const reloaded = AtomRegistry.make();
      assert.lengthOf(reloaded.get(historyAtom(unloaded)), 2);
      reloaded.set(historyAtom(unloaded), {
        _tag: "Visited",
        url: "http://localhost:5173/settings",
        at: 400,
      });
      assert.deepStrictEqual(
        saved().byProjectKey["github.com/acme/app"].map((entry: { url: string }) => entry.url),
        ["http://localhost:5173/settings", "http://localhost:5173/", "http://localhost:3000/"],
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
