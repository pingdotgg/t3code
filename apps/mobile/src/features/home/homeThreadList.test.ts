import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHomeProjectScopes,
  homeProjectSearchScope,
  resolveHomeProjectFilterSelection,
  shouldBatchThreadUpdates,
} from "./homeThreadList";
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
  it("takes the union of selected groups without mixing same-ID projects across environments", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const sharedId = ProjectId.make("shared-id");
    const projects = [
      makeProject({ environmentId: local, id: sharedId, title: "Alpha" }),
      makeProject({ environmentId: remote, id: ProjectId.make("beta"), title: "Beta" }),
      makeProject({ environmentId: remote, id: sharedId, title: "Unselected" }),
      makeProject({ environmentId: EnvironmentId.make("other"), id: sharedId, title: "Other" }),
      makeProject({
        environmentId: local,
        id: ProjectId.make("archived"),
        title: "Archived",
        archivedAt: "2026-06-01T00:00:00.000Z",
      }),
    ];
    const threads = projects.map((project) =>
      makeThread({
        environmentId: project.environmentId,
        projectId: project.id,
        id: ThreadId.make(project.title),
        title: `${project.title} matching`,
      }),
    );
    const projectGroupingMode = "separate";
    const allScopes = buildHomeProjectScopes({
      projects,
      environmentId: null,
      projectGroupingMode,
    });
    const selectedProjectKeys = [
      allScopes.find((scope) => scope.title === "Alpha")!.key,
      allScopes.find((scope) => scope.title === "Beta")!.key,
      allScopes.find((scope) => scope.title === "Archived")!.key,
      "missing",
    ];
    const options = { projectGroupingMode, selectedProjectKeys } as const;
    const { selectedProjectScopes: selected } = resolveHomeProjectFilterSelection(
      allScopes,
      projects,
      options,
    );
    expect(selected.map((scope) => scope.title)).toEqual(["Alpha", "Beta"]);
    expect(shouldBatchThreadUpdates(allScopes)).toBe(true);
    expect(shouldBatchThreadUpdates(selected)).toBe(false);
    const projectRefs = selected.flatMap((scope) => scope.projectRefs);
    expect(homeProjectSearchScope(projectRefs)).toEqual({
      projectIdsByEnvironment: { [local]: [sharedId], [remote]: ["beta"] },
    });
    const filtered = buildThreadListItems({
      threads,
      environmentId: null,
      projectRefs,
      searchQuery: "matching",
      now: "2026-06-01T00:00:00.000Z",
    });
    expect(filtered.items.map((item) => item.thread.id).sort()).toEqual(["Alpha", "Beta"]);

    const remoteScopes = buildHomeProjectScopes({
      projects,
      environmentId: remote,
      projectGroupingMode,
    });
    const scoped = resolveHomeProjectFilterSelection(remoteScopes, projects, options);
    expect(scoped.selectedProjectScopes.map((scope) => scope.title)).toEqual(["Beta"]);
    expect(scoped.hiddenProjectKeys).toEqual([
      selectedProjectKeys[0],
      selectedProjectKeys[2],
      "missing",
    ]);
  });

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
    expect(
      resolveHomeProjectFilterSelection(scopes, projects, {
        projectGroupingMode: "separate",
        selectedProjectKeys: [derivePhysicalProjectKey(projects[0]!), scratchScope.key],
      }),
    ).toEqual({ selectedProjectScopes: [scratchScope], hiddenProjectKeys: [] });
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

  it("keeps repository identity from an older duplicate when the freshness winner lacks it", () => {
    const localEnvironmentId = EnvironmentId.make("environment-local");
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const repositoryIdentity = {
      canonicalKey: "github.com/pingdotgg/t3code",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "git@github.com:pingdotgg/t3code.git",
      },
    };
    const projects = [
      makeProject({
        environmentId: localEnvironmentId,
        id: ProjectId.make("project-local"),
        title: "t3code",
        repositoryIdentity,
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: ProjectId.make("project-remote-with-identity"),
        title: "t3code",
        workspaceRoot: "/remote/t3code",
        repositoryIdentity,
        updatedAt: "2026-06-01T00:00:00.000Z",
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: ProjectId.make("project-remote-fresh"),
        title: "t3code",
        workspaceRoot: "/remote/t3code/",
        updatedAt: "2026-06-02T00:00:00.000Z",
      }),
    ];

    const [originalScope] = buildHomeProjectScopes({
      projects: projects.slice(0, 1),
      environmentId: null,
      projectGroupingMode: "repository",
    });
    const scopes = buildHomeProjectScopes({
      projects,
      environmentId: null,
      projectGroupingMode: "repository",
    });

    expect(scopes).toHaveLength(1);
    expect(scopes[0]?.representative.id).toBe(ProjectId.make("project-local"));
    expect(scopes[0]?.projects.map((project) => project.id)).toContain(
      ProjectId.make("project-remote-fresh"),
    );
    expect(scopes[0]?.projectRefs).toHaveLength(3);
    expect(
      resolveHomeProjectFilterSelection(scopes, projects, {
        projectGroupingMode: "repository",
        selectedProjectKeys: [originalScope!.key],
      }).selectedProjectScopes,
    ).toEqual(scopes);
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
