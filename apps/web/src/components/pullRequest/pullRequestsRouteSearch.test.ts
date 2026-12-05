import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

// Importing the route also imports the diff viewer; its browser worker is unused by search.
vi.mock("@pierre/diffs/worker/worker.js?worker", () => ({ default: vi.fn() }));

import { Route as PullRequestsRoute } from "../../routes/_chat.pull-requests";

function matchedSearch(url: string) {
  const root = createRootRoute();
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const pullRequests = createRoute({
    getParentRoute: () => chat,
    path: "pull-requests",
    validateSearch: PullRequestsRoute.options.validateSearch,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([pullRequests])]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  // useSearch reads matched-route search, which can differ from URL search.
  return router.matchRoutes(router.latestLocation).at(-1)?.search as
    | Record<string, unknown>
    | undefined;
}

describe("pull requests route search", () => {
  it("keeps a project member selection without narrowing to its server", () => {
    const search = matchedSearch("/pull-requests?projectId=main&projectEnvironmentId=env-cups");
    expect(search?.projectId).toBe("main");
    expect(search?.projectEnvironmentId).toBe("env-cups");
    expect(search?.environmentId).toBeUndefined();
  });
  it("keeps a q the URL parser turned into a number or boolean as text", () => {
    expect(matchedSearch("/pull-requests?q=4089")?.q).toBe("4089");
    expect(matchedSearch("/pull-requests?q=true")?.q).toBe("true");
  });

  it("keeps a q that is text, including quoted digits", () => {
    expect(matchedSearch("/pull-requests?q=fix")?.q).toBe("fix");
    expect(matchedSearch("/pull-requests?q=%224089%22")?.q).toBe("4089");
    expect(matchedSearch("/pull-requests?q=")?.q).toBeUndefined();
    expect(matchedSearch("/pull-requests?q=null")?.q).toBeUndefined();
  });

  it("drops an author or labels the URL parser turned into a number", () => {
    expect(matchedSearch("/pull-requests?author=4089")?.author).toBeUndefined();
    expect(matchedSearch("/pull-requests?labels=4089")?.labels).toBeUndefined();
  });

  it("drops a repository, host or selectedHost the URL parser turned into a non-string", () => {
    expect(matchedSearch("/pull-requests?repository=123")?.repository).toBeUndefined();
    expect(matchedSearch("/pull-requests?repository=null")?.repository).toBeUndefined();
    expect(matchedSearch("/pull-requests?repository=a%2Fb&host=8080&selectedHost=1")).toMatchObject(
      {
        repository: "a/b",
        host: undefined,
        selectedHost: undefined,
      },
    );
  });

  it.each([
    ["surrogate pair", 199, "😀"],
    ["flag", 198, "🇺🇸"],
    ["joined emoji", 198, "👨‍👩‍👧‍👦"],
  ])(
    "cuts a long search, host, author, and label before a %s crossing the limit",
    (_, prefixLength, cluster) => {
      const q = "a".repeat(prefixLength);
      const host = "h".repeat(prefixLength);
      const author = "b".repeat(prefixLength);
      const label = "c".repeat(prefixLength);
      expect(
        matchedSearch(
          `/pull-requests?${new URLSearchParams({
            q: `${q}${cluster} rest`,
            host: `${host}${cluster}`,
            author: `${author}${cluster}`,
            labels: `${label}${cluster}`,
          })}`,
        ),
      ).toMatchObject({ q, host, author, labels: [label] });
    },
  );

  it("drops invalid filter, sort, number, selectedUrl, and id params instead of leaking raw search values", () => {
    const matched = matchedSearch(
      "/pull-requests?draft=bogus&review=bogus&checks=bogus&sort=bogus&number=abc&selectedUrl=123&host=%20&projectId=123&environmentId=true&selectedProjectId=%20&selectedEnvironmentId=456",
    );
    expect(matched).toMatchObject({
      involvement: "all",
      state: "open",
      draft: undefined,
      review: undefined,
      checks: undefined,
      sort: undefined,
      number: undefined,
      selectedUrl: undefined,
      host: undefined,
      projectId: undefined,
      environmentId: undefined,
      selectedProjectId: undefined,
      selectedEnvironmentId: undefined,
    });
  });

  it("keeps valid filters, sort, number, and ids", () => {
    expect(
      matchedSearch(
        "/pull-requests?draft=only&review=approved&checks=passing&sort=newest&number=42&selectedUrl=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F42&projectId=proj-1&environmentId=env-1&selectedProjectId=proj-2&selectedEnvironmentId=env-2",
      ),
    ).toMatchObject({
      draft: "only",
      review: "approved",
      checks: "passing",
      sort: "newest",
      number: 42,
      selectedUrl: "https://github.com/o/r/pull/42",
      projectId: "proj-1",
      environmentId: "env-1",
      selectedProjectId: "proj-2",
      selectedEnvironmentId: "env-2",
    });
  });
});
