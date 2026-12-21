import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PULL_REQUEST_LIST_PROJECT_LIMIT } from "@t3tools/contracts/pullRequest";
import { describe, expect, it } from "vite-plus/test";

import {
  missingPullRequestProjectScopes,
  normalizePullRequestProjectScopes,
  pullRequestEntriesInScopes,
  pullRequestScopeEnvironmentIds,
  pullRequestScopeQueries,
  selectedPullRequestProjectScopes,
  sortedPullRequestProjectScopes,
  togglePullRequestProjectScope,
} from "./pullRequestProjectScopes.ts";

const serverA = EnvironmentId.make("env-a");
const serverB = EnvironmentId.make("env-b");
const serverC = EnvironmentId.make("env-c");
const scope = (environmentId: EnvironmentId, projectId: string) => ({
  environmentId,
  projectId: ProjectId.make(projectId),
});

describe("pull request project scopes", () => {
  it("reads only the servers that hold a selected project", () => {
    const scopes = [scope(serverC, "api"), scope(serverA, "app")];

    expect(pullRequestScopeEnvironmentIds([serverA, serverB, serverC], scopes)).toEqual([
      serverA,
      serverC,
    ]);
  });

  it("asks each server for its own selected projects once", () => {
    const scopes = [scope(serverA, "app"), scope(serverB, "app"), scope(serverA, "api")];

    expect(pullRequestScopeQueries([serverA, serverB, serverC], scopes)).toEqual([
      { environmentId: serverA, projectIds: ["app", "api"] },
      { environmentId: serverB, projectIds: ["app"] },
    ]);
  });

  it("drops duplicates and treats an empty selection as none", () => {
    expect(
      normalizePullRequestProjectScopes([scope(serverA, "app"), scope(serverA, "app")]),
    ).toEqual([scope(serverA, "app")]);
    expect(normalizePullRequestProjectScopes([])).toBeUndefined();
  });

  it("compares selections picked in a different order as equal", () => {
    expect(sortedPullRequestProjectScopes([scope(serverB, "x"), scope(serverA, "y")])).toEqual(
      sortedPullRequestProjectScopes([scope(serverA, "y"), scope(serverB, "x")]),
    );
  });

  it("falls back to a legacy single project", () => {
    expect(
      selectedPullRequestProjectScopes({
        projectId: ProjectId.make("app"),
        projectEnvironmentId: serverA,
      }),
    ).toEqual([scope(serverA, "app")]);
    expect(selectedPullRequestProjectScopes({ projectId: ProjectId.make("app") })).toEqual([]);
  });

  it("checks and unchecks projects, clearing to All projects", () => {
    const one = togglePullRequestProjectScope([], scope(serverA, "app"), true);
    const two = togglePullRequestProjectScope(one ?? [], scope(serverB, "app"), true);

    expect(two).toEqual([scope(serverA, "app"), scope(serverB, "app")]);
    expect(togglePullRequestProjectScope(two ?? [], scope(serverA, "app"), false)).toEqual([
      scope(serverB, "app"),
    ]);
    expect(togglePullRequestProjectScope(one ?? [], scope(serverA, "app"), false)).toBeUndefined();
  });

  it("adds nothing past the list API's project limit", () => {
    const full = Array.from({ length: PULL_REQUEST_LIST_PROJECT_LIMIT }, (_, index) =>
      scope(serverA, `p${index}`),
    );

    expect(togglePullRequestProjectScope(full, scope(serverB, "extra"), true)).toEqual(full);
  });

  it("lists selections whose project is gone so they can be removed", () => {
    const projects = [{ id: ProjectId.make("app"), environmentId: serverA }];

    expect(
      missingPullRequestProjectScopes([scope(serverA, "app"), scope(serverB, "app")], projects),
    ).toEqual([scope(serverB, "app")]);
  });

  it("keeps only the selected projects' rows from a list that holds others", () => {
    const row = (environmentId: EnvironmentId, projectId: string, number: number) => ({
      environmentId,
      projectId: ProjectId.make(projectId),
      number,
    });
    const kept = [row(serverA, "app", 1), row(serverA, "docs", 2), row(serverB, "app", 3)];

    expect(pullRequestEntriesInScopes(kept, [scope(serverA, "app")])).toEqual([
      row(serverA, "app", 1),
    ]);
  });
});
