import { assert, describe, it, vi } from "@effect/vitest";
import { AtomRegistry } from "effect/reactivity";

import { memoryStorage } from "../../../testkit/fixtures/AppsWebDrafts.ts";
import { historyAtom, recordVisit } from "./browserHistory.ts";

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
      const app = historyAtom("project:github.com/acme/app");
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
      registry.set(historyAtom("thread:thread-2"), {
        _tag: "Visited",
        url: "http://localhost:4000/",
        at: 300,
      });
      assert.lengthOf(registry.get(historyAtom("thread:thread-2")), 1);
      assert.notInclude(values.get("t3code:browser-history:v1") ?? "", "4000");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
