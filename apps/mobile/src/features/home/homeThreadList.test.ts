import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildHomeProjectScopes } from "./homeThreadList";
import { buildThreadProjectFilterItems, resolveProjectPinState } from "./thread-project-filter";
import { makeThreadShellFixture } from "../../test-fixtures";
import { buildThreadListItems } from "../threads/threadList";

function makeProject(
  input: Partial<EnvironmentProject> & Pick<EnvironmentProject, "environmentId" | "id" | "title">,
): EnvironmentProject {
  return {
    workspaceRoot: `/workspaces/${input.id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...input,
  };
}

function makeThread(
  input: Partial<EnvironmentThreadShell> &
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId" | "title">,
): EnvironmentThreadShell {
  return makeThreadShellFixture({
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    archivedAt: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...input,
  });
}

describe("home project scopes", () => {
  it("filters threads across both scratch hosts while retaining the selected environment boundary", () => {
    const localEnvironmentId = EnvironmentId.make("local");
    const remoteEnvironmentId = EnvironmentId.make("remote");
    const projects = [
      makeProject({
        environmentId: localEnvironmentId,
        id: ProjectId.make("scratch-local"),
        title: "No project",
        workspaceRoot: "/local/scratch",
        isScratch: true,
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: ProjectId.make("scratch-remote"),
        title: "No project",
        workspaceRoot: "/remote/scratch",
        isScratch: true,
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: ProjectId.make("ordinary"),
        title: "No project",
      }),
    ];
    const threads = projects.map((project) =>
      makeThread({
        environmentId: project.environmentId,
        projectId: project.id,
        id: ThreadId.make(`thread-${project.id}`),
        title: project.id,
      }),
    );
    const scopes = buildHomeProjectScopes({
      projects,
      environmentId: null,
      projectGroupingMode: "separate",
    });
    expect(scopes).toHaveLength(2);
    const scratchScope = scopes.find((scope) => scope.representative.isScratch)!;
    const filtered = buildThreadListItems({
      threads,
      environmentId: null,
      projectRefs: scratchScope.projectRefs,
      searchQuery: "",
      now: "2026-06-01T00:00:00.000Z",
    });
    expect(filtered.items.map((item) => item.thread.id).sort()).toEqual(
      threads
        .slice(0, 2)
        .map((thread) => thread.id)
        .sort(),
    );
    const remoteScopes = buildHomeProjectScopes({
      projects,
      environmentId: remoteEnvironmentId,
      projectGroupingMode: "separate",
    });
    const remoteScratch = remoteScopes.find((scope) => scope.representative.isScratch)!;
    expect(remoteScratch.key).toBe(scratchScope.key);
    expect(remoteScratch.projectRefs).toEqual([
      { environmentId: remoteEnvironmentId, projectId: projects[1]!.id },
    ]);
    expect(
      buildThreadListItems({
        threads,
        environmentId: remoteEnvironmentId,
        projectRefs: remoteScratch.projectRefs,
        searchQuery: "",
        now: "2026-06-01T00:00:00.000Z",
      }).items.map((item) => item.thread.id),
    ).toEqual([threads[1]!.id]);
  });

  it("does not merge unrelated repositories that share a title", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const projects = ["one", "two"].map((name) =>
      makeProject({
        environmentId,
        id: ProjectId.make(`project-${name}`),
        title: "app",
        repositoryIdentity: {
          canonicalKey: `github.com/example/${name}`,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `git@github.com:example/${name}.git`,
          },
        },
      }),
    );

    expect(
      buildHomeProjectScopes({
        projects,
        environmentId: null,
        projectGroupingMode: "repository",
      }),
    ).toHaveLength(2);
  });
});

function makeServerConfig(projectOrganization: boolean): ServerConfig {
  return {
    environment: {
      capabilities: { projectOrganization },
    },
  } as unknown as ServerConfig;
}

describe("thread project filter items", () => {
  const envId = EnvironmentId.make("env-1");
  const scopes = buildHomeProjectScopes({
    projects: [
      makeProject({
        environmentId: envId,
        id: ProjectId.make("alpha"),
        title: "Alpha",
        workspaceRoot: "/work/alpha",
      }),
      makeProject({
        environmentId: envId,
        id: ProjectId.make("beta"),
        title: "Beta",
        workspaceRoot: "/work/special-path",
        pinnedAt: "2026-06-01T00:00:00.000Z",
      }),
      makeProject({
        environmentId: envId,
        id: ProjectId.make("gamma"),
        title: "Gamma",
        workspaceRoot: "/work/gamma",
      }),
    ],
    environmentId: null,
    projectGroupingMode: "separate",
  });

  it("splits pinned and other projects with an All projects row when not searching", () => {
    const items = buildThreadProjectFilterItems({
      scopes,
      query: "",
      selectedProjectKey: scopes[1]!.key,
    });
    expect(items.map((item) => item.key)).toEqual([
      "all",
      "header:pinned",
      scopes[1]!.key,
      "header:other",
      scopes[0]!.key,
      scopes[2]!.key,
    ]);
    expect(items[0]).toMatchObject({ kind: "all", selected: false });
    expect(items[2]).toMatchObject({
      kind: "project",
      pinned: true,
      selected: true,
      isFirst: true,
      isLast: true,
    });
    expect(items[4]).toMatchObject({
      kind: "project",
      pinned: false,
      isFirst: true,
      isLast: false,
    });
    expect(items[5]).toMatchObject({
      kind: "project",
      pinned: false,
      isFirst: false,
      isLast: true,
    });
  });

  it("applies optimistic pin overrides in activity order and omits headers when none are pinned", () => {
    const unpinned = buildThreadProjectFilterItems({
      scopes,
      query: "",
      selectedProjectKey: null,
      pendingPinnedByKey: new Map([[scopes[1]!.key, false]]),
    });
    expect(unpinned.map((item) => item.key)).toEqual([
      "all",
      scopes[0]!.key,
      scopes[1]!.key,
      scopes[2]!.key,
    ]);
    expect(unpinned[0]).toMatchObject({ kind: "all", selected: true });
  });

  it("searches by project title and workspace path and keeps pinned matches first", () => {
    const byPath = buildThreadProjectFilterItems({
      scopes,
      query: "special",
      selectedProjectKey: null,
    });
    expect(byPath.map((item) => item.key)).toEqual([scopes[1]!.key]);

    const allWork = buildThreadProjectFilterItems({
      scopes,
      query: "/work/",
      selectedProjectKey: null,
    });
    expect(allWork.map((item) => item.key)).toEqual([
      scopes[1]!.key,
      scopes[0]!.key,
      scopes[2]!.key,
    ]);
  });
});

describe("resolveProjectPinState", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const members = [
    makeProject({ environmentId: envA, id: ProjectId.make("p1"), title: "Repo" }),
    makeProject({ environmentId: envB, id: ProjectId.make("p2"), title: "Repo" }),
  ];

  it("hides pinning when a server lacks projectOrganization or operate scope", () => {
    expect(
      resolveProjectPinState({
        members,
        serverConfigs: new Map([
          [envA, makeServerConfig(true)],
          [envB, makeServerConfig(false)],
        ]),
        connectedEnvironmentIds: new Set([envA, envB]),
        operableEnvironmentIds: new Set([envA, envB]),
        environmentLabelsById: new Map(),
      }),
    ).toEqual({ kind: "unsupported" });

    expect(
      resolveProjectPinState({
        members,
        serverConfigs: new Map([
          [envA, makeServerConfig(true)],
          [envB, makeServerConfig(true)],
        ]),
        connectedEnvironmentIds: new Set([envA, envB]),
        operableEnvironmentIds: new Set([envA]),
        environmentLabelsById: new Map(),
      }),
    ).toEqual({ kind: "unsupported" });
  });

  it("reports offline with the missing environment label when one machine is disconnected", () => {
    expect(
      resolveProjectPinState({
        members,
        serverConfigs: new Map([[envA, makeServerConfig(true)]]),
        connectedEnvironmentIds: new Set([envA]),
        operableEnvironmentIds: new Set([envA]),
        environmentLabelsById: new Map([
          [envA, "MacBook"],
          [envB, "VPS"],
        ]),
      }),
    ).toEqual({ kind: "offline", missingEnvironmentLabel: "VPS" });
  });

  it("returns ready when every checkout machine is connected, capable, and operable", () => {
    expect(
      resolveProjectPinState({
        members,
        serverConfigs: new Map([
          [envA, makeServerConfig(true)],
          [envB, makeServerConfig(true)],
        ]),
        connectedEnvironmentIds: new Set([envA, envB]),
        operableEnvironmentIds: new Set([envA, envB]),
        environmentLabelsById: new Map(),
      }),
    ).toEqual({ kind: "ready" });
  });
});
