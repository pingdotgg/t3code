import { describe, expect, it } from "vite-plus/test";

import {
  MAX_LOGGED_REQUESTS,
  addOverride,
  addRequest,
  clearRequests,
  createNetworkInspectionRegistry,
  createTabNetworkSession,
  emptyTabNetworkState,
  matchOverride,
  removeOverride,
  toggleOverride,
  updateRequest,
  urlMatchesPattern,
  type NetworkRequestRecord,
  type ResponseOverride,
} from "./networkState";

const request = (id: string): NetworkRequestRecord => ({
  id,
  url: `https://example.test/${id}`,
  method: "GET",
  status: null,
  startTimeMs: 1000,
  durationMs: null,
  resourceType: "xhr",
  error: undefined,
});

const override = (id: string, urlPattern: string, enabled = true): ResponseOverride => ({
  id,
  urlPattern,
  body: `body-${id}`,
  status: 200,
  contentType: "application/json",
  enabled,
});

describe("urlMatchesPattern", () => {
  it("matches an exact URL and rejects a near miss", () => {
    expect(urlMatchesPattern("https://example.test/api/user", "https://example.test/api/user")).toBe(
      true,
    );
    expect(urlMatchesPattern("https://example.test/api/user", "https://example.test/api/users")).toBe(
      false,
    );
  });

  it("supports wildcards, single-character wildcards and regex metacharacters", () => {
    expect(urlMatchesPattern("https://example.test/api/*", "https://example.test/api/user/1")).toBe(
      true,
    );
    expect(urlMatchesPattern("https://example.test/api/*", "https://example.test/other")).toBe(
      false,
    );
    expect(urlMatchesPattern("https://example.test/api/v?", "https://example.test/api/v1")).toBe(
      true,
    );
    expect(urlMatchesPattern("https://example.test/api/v?", "https://example.test/api/v12")).toBe(
      false,
    );
    expect(urlMatchesPattern("https://example.test/a+b/c", "https://example.test/a+b/c")).toBe(true);
    expect(urlMatchesPattern("https://example.test/a+b/c", "https://example.test/aaab/c")).toBe(
      false,
    );
  });

  it("does not match an empty or whitespace-only pattern", () => {
    expect(urlMatchesPattern("   ", "https://example.test/")).toBe(false);
  });
});

describe("pure override operations", () => {
  const url = "https://example.test/api/user";

  it("adds, removes and toggles overrides without mutating the input", () => {
    const withOne = addOverride(emptyTabNetworkState, override("a", url));
    const withTwo = addOverride(withOne, override("b", "https://example.test/api/*"));
    expect(withTwo.overrides.map((item) => item.id)).toEqual(["a", "b"]);
    expect(withOne.overrides).toHaveLength(1);

    const toggled = toggleOverride(withTwo, "a");
    expect(toggled.overrides[0]?.enabled).toBe(false);
    expect(withTwo.overrides[0]?.enabled).toBe(true);

    const removed = removeOverride(toggled, "b");
    expect(removed.overrides.map((item) => item.id)).toEqual(["a"]);
    expect(removeOverride(removed, "missing")).toBe(removed);
  });

  it("replaces an override with the same id instead of duplicating it", () => {
    const withOne = addOverride(emptyTabNetworkState, override("a", url));
    const replaced = addOverride(withOne, { ...override("a", url), body: "new-body" });
    expect(replaced.overrides).toHaveLength(1);
    expect(replaced.overrides[0]?.body).toBe("new-body");
  });

  it("ignores an override with a blank pattern", () => {
    expect(addOverride(emptyTabNetworkState, override("a", "  "))).toBe(emptyTabNetworkState);
  });

  it("matches only enabled overrides and prefers exact then longest patterns", () => {
    const url = "https://example.test/api/user";
    const state = [
      override("glob-short", "https://example.test/*"),
      override("disabled-exact", url, false),
      override("glob-long", "https://example.test/api/*"),
      override("exact", url),
    ].reduce(addOverride, emptyTabNetworkState);

    expect(matchOverride(state, url)?.id).toBe("exact");
    expect(matchOverride(removeOverride(state, "exact"), url)?.id).toBe("glob-long");
    expect(matchOverride(state, "https://example.test/other")?.id).toBe("glob-short");
    expect(matchOverride(emptyTabNetworkState, url)).toBeUndefined();
  });
});

describe("per-tab network session", () => {
  it("records, completes and clears requests while keeping overrides", () => {
    const tab = createTabNetworkSession("tab-1");
    const id = tab.recordRequest({
      url: "https://example.test/api",
      method: "POST",
      status: null,
      startTimeMs: 10,
      durationMs: null,
      resourceType: "fetch",
      error: undefined,
    });
    tab.updateRequest(id, { status: 503, durationMs: 42 });

    const overrideRecord = tab.addOverride({
      urlPattern: "https://example.test/api",
      body: "{}",
      status: 200,
      contentType: "application/json",
    });
    expect(tab.getState().requests[0]?.status).toBe(503);
    expect(tab.getState().requests[0]?.durationMs).toBe(42);
    expect(tab.matchOverride("https://example.test/api")?.id).toBe(overrideRecord.id);

    // A refresh clears the request log, not the override store.
    tab.clearRequests();
    expect(tab.getState().requests).toEqual([]);
    expect(tab.getState().overrides).toHaveLength(1);
    expect(tab.matchOverride("https://example.test/api")?.body).toBe("{}");
  });

  it("bounds the request log to the newest MAX_LOGGED_REQUESTS entries", () => {
    const tab = createTabNetworkSession("tab-2");
    for (let index = 0; index < MAX_LOGGED_REQUESTS + 10; index += 1) {
      tab.recordRequest(request(`req-${index}`));
    }
    const logged = tab.getState().requests;
    expect(logged).toHaveLength(MAX_LOGGED_REQUESTS);
    expect(logged[0]?.id).toBe("req-10");
    expect(logged.at(-1)?.id).toBe(`req-${MAX_LOGGED_REQUESTS + 9}`);
  });

  it("returns generated ids that are unique within a tab and stable after toggling", () => {
    const tab = createTabNetworkSession("tab-3");
    const first = tab.addOverride({
      urlPattern: "https://example.test/1",
      body: "one",
      status: 200,
      contentType: "text/plain",
    });
    const second = tab.addOverride({
      urlPattern: "https://example.test/2",
      body: "two",
      status: 201,
      contentType: "text/plain",
      enabled: false,
    });
    expect(first.id).not.toBe(second.id);
    expect(second.enabled).toBe(false);
    expect(tab.toggleOverride(first.id)).toBe(true);
    expect(tab.getState().overrides[0]).toEqual({ ...first, enabled: false });
    expect(tab.removeOverride(second.id)).toBe(true);
    expect(tab.removeOverride(second.id)).toBe(false);
  });
});

describe("network inspection registry", () => {
  it("returns the same session for a tab across refreshes and isolates tabs", () => {
    const registry = createNetworkInspectionRegistry();
    const first = registry.session("tab-a");
    const firstOverride = first.addOverride({
      urlPattern: "https://example.test/api/*",
      body: "tab-a-body",
      status: 200,
      contentType: "text/plain",
    });

    expect(registry.session("tab-a")).toBe(first);
    // A navigation only clears the log; the tab-scoped override survives.
    first.clearRequests();
    expect(registry.session("tab-a").matchOverride("https://example.test/api/x")?.id).toBe(
      firstOverride.id,
    );

    const other = registry.session("tab-b");
    expect(other).not.toBe(first);
    expect(other.getState().overrides).toEqual([]);
    expect(other.matchOverride("https://example.test/api/x")).toBeUndefined();
  });

  it("disposes only the requested tab", () => {
    const registry = createNetworkInspectionRegistry();
    const session = registry.session("tab-a");
    session.addOverride({
      urlPattern: "https://example.test/api/*",
      body: "tab-a-body",
      status: 200,
      contentType: "text/plain",
    });
    registry.session("tab-b");
    expect(registry.has("tab-a")).toBe(true);
    expect(registry.dispose("tab-a")).toBe(true);
    expect(registry.has("tab-a")).toBe(false);
    expect(registry.dispose("tab-a")).toBe(false);
    expect(registry.tabIds()).toEqual(["tab-b"]);
    expect(registry.session("tab-a")).not.toBe(session);
    expect(registry.session("tab-a").getState().overrides).toEqual([]);
  });
});
