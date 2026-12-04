import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { Route as WorkflowsRoute } from "../../routes/_chat.workflows";

function matchedSearch(url: string) {
  const root = createRootRoute();
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const workflows = createRoute({
    getParentRoute: () => chat,
    path: "workflows",
    validateSearch: WorkflowsRoute.options.validateSearch,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([workflows])]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  return router.matchRoutes(router.latestLocation).at(-1)?.search as
    | Record<string, unknown>
    | undefined;
}

describe("workflows route search", () => {
  it("preserves the environment id from a workflow run URL", () => {
    const env = `${" ".repeat(200)}env-1`;
    const matchedEnv = matchedSearch(`/workflows?env=${encodeURIComponent(env)}&run=run-1`)?.env;
    expect(matchedEnv).toBe(env);
    expect(typeof matchedEnv === "string" && EnvironmentId.make(matchedEnv)).toBe(env);
  });

  it("keeps a valid env intact and cuts a long run before an emoji the limit would split", () => {
    const env = "a".repeat(199);
    const run = "b".repeat(199);
    expect(
      matchedSearch(`/workflows?${new URLSearchParams({ env: `${env}😀`, run: `${run}🐛` })}`),
    ).toMatchObject({ env: `${env}😀`, run });
  });

  it("drops blank or numeric values without truncating a valid nonblank env", () => {
    for (const url of [
      "/workflows?env=123&run=456&file=789",
      "/workflows?env=%20&run=%20&file=%20",
    ]) {
      const search = matchedSearch(url);
      expect(search?.env).toBeUndefined();
      expect(search?.run).toBeUndefined();
      expect(search?.file).toBeUndefined();
    }
    const paddedUntilTheLimit = `${"%20".repeat(200)}x`;
    const search = matchedSearch(
      `/workflows?env=${paddedUntilTheLimit}&run=${paddedUntilTheLimit}`,
    );
    expect(search?.env).toBe(`${" ".repeat(200)}x`);
    expect(search?.run).toBeUndefined();
  });

  it("keeps a long workflow file name whole instead of naming a shorter file", () => {
    const short = `${"a".repeat(197)}.ts`;
    const long = `${short}.ts`;
    expect(matchedSearch(`/workflows?${new URLSearchParams({ file: long })}`)?.file).toBe(long);
  });

  it("clears an unusable pane or tab instead of keeping the raw search value", () => {
    const pane = JSON.stringify([
      { kind: "issue", key: "i412" },
      { kind: "pullRequest", key: "p418" },
    ]);
    for (const tab of ["", "null", "true"]) {
      const search = matchedSearch(`/workflows?${new URLSearchParams({ pane, tab })}`);
      expect(search?.pane).toHaveLength(2);
      expect(search?.tab).toBeUndefined();
    }
    for (const params of [
      new URLSearchParams({ pane: "nope", tab: "0" }),
      new URLSearchParams({ pane: "[]", tab: "" }),
      new URLSearchParams({ tab: "null" }),
    ]) {
      const search = matchedSearch(`/workflows?${params}`);
      expect(search?.pane).toBeUndefined();
      expect(search?.tab).toBeUndefined();
    }
  });
});
