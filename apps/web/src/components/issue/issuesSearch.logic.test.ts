import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import {
  clearedIssueFilters,
  issueFilterProjects,
  issueListTargets,
  issuesSearchFromUrl,
  BOARD_DEFAULT_TYPES,
  boardTypeFilters,
  upgradeAzureDevOpsFilters,
} from "./issuesSearch.logic";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";

describe("issuesSearchFromUrl", () => {
  it("replaces a malformed filter instead of letting the raw value through", () => {
    // The router lays the validated keys over the raw search, so a key left out keeps its raw value.
    const raw = { label: true, order: "oldest", assignee: "   ", host: true };
    const search = { ...raw, ...issuesSearchFromUrl(raw) };
    expect(search.host).toBeUndefined();
    expect(search.label).toBeUndefined();
    expect(search.assignee).toBeUndefined();
    expect(search.order).toBeUndefined();
    expect(issuesSearchFromUrl({ label: "bug" }).label).toEqual(["bug"]);
    expect(issuesSearchFromUrl({ label: ["bug", " ui "], order: "created" })).toMatchObject({
      label: ["bug", "ui"],
      order: "created",
    });
    expect(
      issuesSearchFromUrl({ hideProjects: [["env", "web"], ["env"], "api", ["env", 3]] })
        .hideProjects,
    ).toEqual([
      ["env", "web"],
      ["env", "3"],
    ]);
  });

  it("cuts a long search before an emoji the limit would split", () => {
    expect(issuesSearchFromUrl({ q: `${"a".repeat(199)}😀 rest` }).q).toBe("a".repeat(199));
  });
});

describe("issueListTargets", () => {
  it("leaves hidden projects out and skips an environment with every project hidden", () => {
    const laptop = EnvironmentId.make("laptop");
    const vps = EnvironmentId.make("vps");
    const projects = [
      { environmentId: laptop, id: ProjectId.make("web") },
      { environmentId: laptop, id: ProjectId.make("api") },
      { environmentId: vps, id: ProjectId.make("docs") },
    ];
    const input = { state: "open" } as const;
    const hidden = [
      [laptop, ProjectId.make("api")],
      [laptop, ProjectId.make("removed")],
      [vps, ProjectId.make("docs")],
    ] as const;
    expect(issueListTargets([laptop, vps], projects, hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api"] } },
    ]);
    // Before the project list loads, the saved choice still leaves its projects out.
    expect(issueListTargets([laptop, vps], [], hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api", "removed"] } },
      { environmentId: vps, input: { state: "open", excludeProjectIds: ["docs"] } },
    ]);
    expect(issueListTargets([laptop, vps], projects, undefined, input)).toEqual([
      { environmentId: laptop, input },
      { environmentId: vps, input },
    ]);
  });
});

describe("issueFilterProjects", () => {
  it("keeps every project, scratch ones too, as its own choice", () => {
    const environmentId = EnvironmentId.make("env");
    const project = (id: string, isScratch = false) =>
      ({
        id: ProjectId.make(id),
        environmentId,
        title: "t3code",
        workspaceRoot: `/work/${id}`,
        repositoryIdentity: { canonicalKey: "github.com/pingdotgg/t3code" },
        isScratch,
      }) as unknown as EnvironmentProject;
    const choices = issueFilterProjects(
      [project("main"), project("worktree"), project("scratch", true)],
      new Map([[environmentId, "laptop"]]),
    );
    expect(choices.map((choice) => [choice.id, choice.title])).toEqual([
      ["main", "t3code · laptop · /work/main"],
      ["scratch", "t3code · laptop · /work/scratch"],
      ["worktree", "t3code · laptop · /work/worktree"],
    ]);
  });
});

describe("clearedIssueFilters", () => {
  const team = {
    id: "t-1",
    name: "Web Team",
    host: "dev.azure.com",
    scope: "acme/Vantage",
  } as const;

  it("clears text, labels, assignee, type and area, and keeps the sprint", () => {
    expect(
      clearedIssueFilters({
        q: "login",
        label: ["Chat"],
        assignee: "dana",
        azureDevOps: { currentIterationTeam: team, workItemType: ["Bug"] },
      }),
    ).toEqual({
      q: undefined,
      label: undefined,
      assignee: undefined,
      azureDevOps: { currentIterationTeam: team },
    });
    expect(clearedIssueFilters({ q: "x" })?.azureDevOps).toBeUndefined();
  });

  it("has nothing to clear when only the sprint is set", () => {
    expect(clearedIssueFilters({ azureDevOps: { currentIterationTeam: team } })).toBeNull();
    expect(clearedIssueFilters({ label: [] })).toBeNull();
  });
});

describe("multi-value Azure DevOps filters", () => {
  it("lists user stories and bugs on a board until a type is chosen", () => {
    expect(boardTypeFilters(undefined)?.workItemType).toEqual(BOARD_DEFAULT_TYPES);
    expect(boardTypeFilters({ workItemType: ["Task"] })?.workItemType).toEqual(["Task"]);
    expect(boardTypeFilters({ workItemType: [] })?.workItemType).toEqual([]);
  });

  it("reads a type or area saved as one string as a list of one", () => {
    expect(upgradeAzureDevOpsFilters({ workItemType: "Bug", areaPath: ["A", "B"] })).toEqual({
      workItemType: ["Bug"],
      areaPath: ["A", "B"],
    });
  });
});
