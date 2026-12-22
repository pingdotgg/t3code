import { assert, describe, it } from "@effect/vitest";

import { recordVisit } from "./browserHistory.ts";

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
});
