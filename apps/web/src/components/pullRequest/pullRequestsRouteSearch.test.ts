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

  it("keeps a q that is text, including quoted digits", () => {
    expect(matchedSearch("/pull-requests?q=fix")?.q).toBe("fix");
    expect(matchedSearch("/pull-requests?q=%224089%22")?.q).toBe("4089");
    expect(matchedSearch("/pull-requests?q=")?.q).toBeUndefined();
    expect(matchedSearch("/pull-requests?q=null")?.q).toBeUndefined();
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
