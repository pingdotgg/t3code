import { describe, expect, it } from "vite-plus/test";

import { isCurrentNavigationRoute } from "./navigationRouteIdentity.ts";

describe("isCurrentNavigationRoute", () => {
  it("accepts the route that is still focused", () => {
    expect(
      isCurrentNavigationRoute({ index: 1, routes: [{ key: "issue" }, { key: "edit" }] }, "edit"),
    ).toBe(true);
  });

  it("rejects a route after navigation has moved elsewhere", () => {
    expect(
      isCurrentNavigationRoute(
        { index: 1, routes: [{ key: "edit" }, { key: "next-screen" }] },
        "edit",
      ),
    ).toBe(false);
    expect(isCurrentNavigationRoute(undefined, "edit")).toBe(false);
  });
});
