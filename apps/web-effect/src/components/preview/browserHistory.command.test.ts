import { assert, describe, it } from "@effect/vitest";

import { appsWebHistoryFor, recordVisit } from "./browserHistory.ts";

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

  it("keeps a page opened at [::] or 127.0.0.1 as the same visit as localhost, as apps/web (#51752)", () => {
    const first = recordVisit([], "http://localhost:5173/app", 100);
    const wildcard = recordVisit(first, "http://[::]:5173/app", 200);
    assert.deepStrictEqual(wildcard, [{ url: "http://localhost:5173/app", lastVisitedAt: 200 }]);
    const loopback = recordVisit(wildcard, "http://127.0.0.1:5173/app", 300);
    assert.deepStrictEqual(loopback, [{ url: "http://localhost:5173/app", lastVisitedAt: 300 }]);
    // A LAN address is another page.
    assert.lengthOf(recordVisit(loopback, "http://192.168.1.5:5173/app", 400), 2);
  });
});
