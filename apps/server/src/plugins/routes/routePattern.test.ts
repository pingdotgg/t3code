import { describe, expect, it } from "vite-plus/test";
import { compileRoute, matchRoute } from "./routePattern.ts";

describe("matchRoute", () => {
  const routes = ["items/*", "items", "items/:id", "items/special", "files/*", "files/docs/*"].map(
    compileRoute,
  );

  it.each([
    { path: "items", pattern: "items", match: { params: {} } },
    { path: "items/42", pattern: "items/:id", match: { params: { id: "42" } } },
    { path: "items/special", pattern: "items/special", match: { params: {} } },
    { path: "items/42/x", pattern: "items/*", match: { params: {}, rest: "42/x" } },
    { path: "files/docs/a.txt", pattern: "files/docs/*", match: { params: {}, rest: "a.txt" } },
  ])("matches $path with $pattern", ({ path, pattern, match }) => {
    expect(matchRoute(routes, path)).toEqual({
      route: routes.find((route) => route.path === pattern),
      ...match,
    });
  });

  it("requires one nonempty segment per parameter", () => {
    const route = compileRoute("items/:id");
    expect(matchRoute([route], "items/")).toBeUndefined();
    expect(matchRoute([route], "items/42/x")).toBeUndefined();
  });

  it("captures named parameters before a wildcard", () => {
    const route = compileRoute("items/:id/files/*");
    expect(matchRoute([route], "items/42/files/a/b.txt")).toEqual({
      route,
      params: { id: "42" },
      rest: "a/b.txt",
    });
  });
});

describe("compileRoute", () => {
  it.each(["files/*/a.txt", "items/:"])("rejects invalid pattern %s", (pattern) => {
    expect(() => compileRoute(pattern)).toThrow("Invalid plugin HTTP route path.");
  });
});
