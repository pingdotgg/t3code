import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type IssueBoard,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { BoardItem } from "../issue/issueBoard.logic";
import {
  chooseSprintProject,
  chooseSprintTeam,
  focusPageRoute,
  focusPageSearchFromUrl,
  sprintCounts,
  sprintLanes,
  sprintListInput,
  sprintProjectHints,
  type SprintTeam,
} from "./mySprint.logic";

const env = EnvironmentId.make("env-1");
const azure: RepositoryIdentity = {
  canonicalKey: "dev.azure.com/acme/Vantage/_git/web",
  displayName: "acme/Vantage/_git/web",
  provider: SourceControlProviderKind.make("azure-devops"),
  owner: "acme",
  name: "web",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://dev.azure.com/acme/Vantage/_git/web",
  },
};
const github: RepositoryIdentity = {
  canonicalKey: "github.com/acme/site",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/site",
  },
  provider: SourceControlProviderKind.make("github"),
  owner: "acme",
  name: "site",
};
const project = (id: string, identity: RepositoryIdentity | null) =>
  ({
    environmentId: env,
    id: ProjectId.make(id),
    title: id,
    repositoryIdentity: identity,
  }) as unknown as EnvironmentProject;

const team = (name: string, sprint?: string): SprintTeam => ({
  id: "00000000-0000-4000-8000-000000000a02",
  name,
  host: "dev.azure.com",
  scope: "acme/Vantage",
  ...(sprint ? { currentIteration: { name: sprint } } : {}),
});

describe("chooseSprintProject", () => {
  const projects = [project("web", azure), project("site", github)];

  it("follows the open thread, then the list's one project, then the only Azure project", () => {
    expect(
      chooseSprintProject(projects, {
        route: { environmentId: env, projectId: ProjectId.make("web") },
      })?.scope,
    ).toEqual({
      projectId: "web",
      tracker: "azure-devops",
      host: "dev.azure.com",
      scope: "acme/Vantage",
    });
    expect(chooseSprintProject(projects, { scopeProjectId: "web" })?.projectId).toBe("web");
    expect(chooseSprintProject(projects, {})?.projectId).toBe("web");
  });

  it("is hidden for a project on another host, or when two Azure projects leave it unclear", () => {
    expect(
      chooseSprintProject(projects, {
        route: { environmentId: env, projectId: ProjectId.make("site") },
      }),
    ).toBeNull();
    expect(chooseSprintProject(projects, { scopeProjectId: "site" })).toBeNull();
    expect(chooseSprintProject([...projects, project("mobile", azure)], {})).toBeNull();
    expect(chooseSprintProject([project("site", github)], {})).toBeNull();
  });
});

describe("chooseSprintTeam", () => {
  const teams = [
    team("Vantage Team"),
    team("Web Team", "Sprint 9"),
    team("Mobile Team", "Sprint 4"),
  ];

  it("takes the team picked here, then the board's, then the first with a sprint", () => {
    expect(chooseSprintTeam(teams, ["mobile team", "Web Team"])?.name).toBe("Mobile Team");
    expect(chooseSprintTeam(teams, [null, "Web Team"])?.name).toBe("Web Team");
    expect(chooseSprintTeam(teams, ["Gone", null])?.name).toBe("Web Team");
    expect(chooseSprintTeam([team("Solo")], [])?.name).toBe("Solo");
    expect(chooseSprintTeam([], ["Web Team"])).toBeNull();
  });

  it("asks for the viewer's open work in that sprint, Resolved work included", () => {
    const input = sprintListInput(chooseSprintProject([project("web", azure)], {})!, teams[1]!);
    expect(input).toMatchObject({
      state: "open",
      involvement: "assigned",
      projectId: "web",
      host: "dev.azure.com",
      azureDevOps: { currentIterationTeam: { name: "Web Team" }, openIncludesResolved: true },
    });
  });
});

describe("sprintLanes", () => {
  const board: IssueBoard = {
    teams: [
      {
        name: "Web Team",
        columns: [
          { name: "To Do", kind: "incoming", stateMappings: {} },
          { name: "Dev In Progress", kind: "in-progress", stateMappings: { Task: "Active" } },
          { name: "Code Review", kind: "in-progress", stateMappings: {} },
          { name: "Ready for Testing", kind: "in-progress", stateMappings: {} },
          { name: "Closed", kind: "outgoing", stateMappings: {} },
        ],
      },
    ],
    types: [],
  };
  const item = (key: string, column: string | undefined, extra: Partial<BoardItem> = {}) =>
    ({
      key,
      state: { name: "Active", category: "open" },
      workItemType: "User Story",
      boardColumn: column,
      ...extra,
    }) as BoardItem;

  it("lanes are the board's columns in order, empty ones left out, each sorted by priority", () => {
    const lanes = sprintLanes(
      [
        item("1", "Ready for Testing", { priority: 2 }),
        item("2", "To Do", { priority: 3 }),
        item("3", "To Do", { priority: 1 }),
        item("4", undefined, { workItemType: "Task" }),
      ],
      board,
      "Web Team",
    );
    expect(
      lanes.map((lane) => [lane.column.name, lane.tone, lane.items.map((p) => p.item.key)]),
    ).toEqual([
      ["To Do", "neutral", ["3", "2"]],
      ["Dev In Progress", "blue", ["4"]],
      ["Ready for Testing", "violet", ["1"]],
    ]);
    // Tones follow the whole board, so a column keeps its colour when others are empty.
    expect(lanes[1]!.items[0]!.byState).toBe(true);
    expect(sprintLanes([], board, "Web Team")).toEqual([]);
  });
});

describe("sprintCounts", () => {
  const NOW = Date.parse("2026-03-20T12:00:00.000Z");
  const placed = (key: string, updatedAt: string) => ({
    item: {
      key,
      state: { name: "Active", category: "open" as const },
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt,
    },
    byState: false,
  });
  const lane = (
    kind: "incoming" | "in-progress" | "outgoing",
    items: ReturnType<typeof placed>[],
  ) => ({
    column: { key: kind, name: kind, kind },
    tone: "neutral" as const,
    items,
  });

  it("counts every item, and only in-progress items as idle", () => {
    const old = "2026-03-01T00:00:00.000Z";
    const fresh = "2026-03-19T00:00:00.000Z";
    expect(
      sprintCounts(
        [
          lane("incoming", [placed("1", old)]),
          lane("in-progress", [placed("2", old), placed("3", fresh)]),
          lane("outgoing", [placed("4", old)]),
        ],
        NOW,
      ),
    ).toEqual({ items: 4, idle: 1 });
    expect(sprintCounts([], NOW)).toEqual({ items: 0, idle: 0 });
  });
});

describe("focusPageSearchFromUrl", () => {
  it("keeps a project named by both ids, trimmed", () => {
    const search = focusPageSearchFromUrl({ environmentId: " env-1 ", projectId: "web" });
    expect(search).toEqual({ environmentId: "env-1", projectId: "web" });
    expect(focusPageRoute(search)).toEqual({ environmentId: "env-1", projectId: "web" });
  });

  it("drops a half-named or malformed project", () => {
    expect(focusPageSearchFromUrl({ environmentId: "env-1" })).toEqual({});
    expect(focusPageSearchFromUrl({ environmentId: "env-1", projectId: 42 })).toEqual({});
    expect(focusPageRoute({})).toBeUndefined();
  });
});

describe("sprintProjectHints", () => {
  const sidebar = { scopeProjectId: "site" };

  it("follows the focus page's project, else the sidebar's hints", () => {
    const search = { environmentId: "env-1", projectId: "web" };
    expect(sprintProjectHints("/my-sprint", search, sidebar)).toEqual({
      route: { environmentId: "env-1", projectId: "web" },
    });
    expect(sprintProjectHints("/daily", search, sidebar)).toEqual({
      route: { environmentId: "env-1", projectId: "web" },
    });
    expect(sprintProjectHints("/daily", {}, sidebar)).toBe(sidebar);
    expect(sprintProjectHints("/issues", search, sidebar)).toBe(sidebar);
  });
});
