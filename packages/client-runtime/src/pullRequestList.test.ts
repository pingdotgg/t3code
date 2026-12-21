import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  pullRequestControlsProjectInput,
  pullRequestControlsServeEnvironment,
  pullRequestProjectPicker,
  pullRequestProjectPickerKey,
  pullRequestViewMatches,
  togglePullRequestProjectPicker,
  withoutScratchProjectScope,
  type PullRequestListControls,
} from "./pullRequestList.ts";

function entry(
  number: number,
  createdAt: string,
  updatedAt: string,
  labels: ReadonlyArray<string> = [],
): PullRequestListEntry {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: ProjectId.make("project"),
    projectTitle: "code",
    repository: "t3/code",
    number,
    title: `PR ${number}`,
    url: `https://github.com/t3/code/pull/${number}`,
    author: null,
    headBranch: "feature",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt,
    updatedAt,
    viewerReviewRequested: false,
    labels: labels.map((name) => ({ name, color: null })),
  };
}

const entries = [
  entry(1, "2026-01-03T00:00:00Z", "2026-02-01T00:00:00Z", ["Bug"]),
  entry(2, "2026-01-01T00:00:00Z", "2026-02-03T00:00:00Z"),
  entry(3, "2026-01-02T00:00:00Z", "not a date", ["docs"]),
];

const numbers = (controls: Partial<PullRequestListControls>, query = "") =>
  filterPullRequestList(
    entries,
    { ...DEFAULT_PR_LIST_CONTROLS, ...controls },
    {},
    query,
    new Set(),
  ).map((pullRequest) => pullRequest.number);

describe("filterPullRequestList", () => {
  it("orders by each sort mode, treating unparsable dates as oldest", () => {
    expect(numbers({ sort: "updated" })).toEqual([2, 1, 3]);
    expect(numbers({ sort: "oldest" })).toEqual([3, 1, 2]);
    expect(numbers({ sort: "created" })).toEqual([1, 3, 2]);
  });

  it("matches included and excluded labels case-insensitively", () => {
    expect(numbers({ filters: { labels: [["bug", "DOCS"]] } })).toEqual([1, 3]);
    expect(numbers({}, "-label:BUG")).toEqual([2, 3]);
  });
});

describe("project scopes on mobile list controls", () => {
  const app = { id: "app", title: "app", environmentId: "env-a" };
  const api = { id: "api", title: "api", environmentId: "env-b" };
  const scope = (environmentId: string, projectId: string) => ({
    environmentId: EnvironmentId.make(environmentId),
    projectId: ProjectId.make(projectId),
  });
  const pick = (controls: PullRequestListControls, project: typeof app) =>
    togglePullRequestProjectPicker(
      controls,
      [app, api],
      pullRequestProjectPickerKey(project.environmentId, project.id),
    );

  it("checks several projects, replacing a legacy single project", () => {
    const legacy = { ...DEFAULT_PR_LIST_CONTROLS, projectId: "app", projectEnvironmentId: "env-a" };
    const both = pick(legacy, api);

    expect(both).toMatchObject({ projectId: undefined, projectEnvironmentId: undefined });
    expect(both.projectScopes).toEqual([scope("env-a", "app"), scope("env-b", "api")]);
    expect(pullRequestProjectPicker([app, api], both)).toMatchObject({
      count: 2,
      title: undefined,
    });
    expect(pick(both, app).projectScopes).toEqual([scope("env-b", "api")]);
    expect(togglePullRequestProjectPicker(both, [app, api], "").projectScopes).toBeUndefined();
  });

  it("keeps a selected project that is no longer listed removable", () => {
    const controls = pick(pick(DEFAULT_PR_LIST_CONTROLS, app), api);
    const picker = pullRequestProjectPicker([app], controls);

    expect(picker.rows).toEqual([
      { key: pullRequestProjectPickerKey("env-a", "app"), title: "app", on: true },
      { key: pullRequestProjectPickerKey("env-b", "api"), title: "api", on: true },
    ]);
    expect(
      togglePullRequestProjectPicker(controls, [app], pullRequestProjectPickerKey("env-b", "api"))
        .projectScopes,
    ).toEqual([scope("env-a", "app")]);
  });

  it("asks only the servers holding a selected project, each for its own projects", () => {
    const controls = pick(DEFAULT_PR_LIST_CONTROLS, api);

    expect(pullRequestControlsServeEnvironment(controls, "env-a")).toBe(false);
    expect(pullRequestControlsServeEnvironment(controls, "env-b")).toBe(true);
    expect(pullRequestControlsProjectInput(controls, "env-b")).toEqual({ projectIds: ["api"] });
    expect(pullRequestControlsProjectInput(DEFAULT_PR_LIST_CONTROLS, "env-b")).toEqual({});
  });

  it("drops a scratch project from the scopes", () => {
    const controls = pick(pick(DEFAULT_PR_LIST_CONTROLS, app), api);

    expect(
      withoutScratchProjectScope(controls, [{ ...api, isScratch: true }]).projectScopes,
    ).toEqual([scope("env-a", "app")]);
  });

  it("shows only rows from the selected projects", () => {
    const controls: PullRequestListControls = {
      ...DEFAULT_PR_LIST_CONTROLS,
      projectScopes: [scope("env-a", "project")],
    };
    const rows = (environmentId: string) =>
      filterPullRequestList(
        entries.map((row) => ({ ...row, environmentId })),
        controls,
        {},
        "",
        new Set(),
      ).length;

    expect(rows("env-a")).toBe(entries.length);
    expect(rows("env-b")).toBe(0);
  });

  it("matches a saved view whatever order its projects were picked in", () => {
    const view = (controls: PullRequestListControls) => ({
      environmentId: null,
      controls,
      query: "",
    });
    const appThenApi = pick(pick(DEFAULT_PR_LIST_CONTROLS, app), api);
    const apiThenApp = pick(pick(DEFAULT_PR_LIST_CONTROLS, api), app);

    expect(pullRequestViewMatches(view(appThenApi), view(apiThenApp))).toBe(true);
    expect(pullRequestViewMatches(view(appThenApi), view(pick(appThenApi, app)))).toBe(false);
  });
});
