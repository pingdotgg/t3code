import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";

import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import { scopeProjectSettingsGroup } from "./ProjectSettingsPanel.logic";

const localEnvironmentId = EnvironmentId.make("local");
const remoteEnvironmentId = EnvironmentId.make("remote");
const customIcon = { kind: "lucide", name: "cloud", color: "red" } as const;

function makeProject(environmentId: EnvironmentId, overrides: Partial<Project> = {}): Project {
  return {
    environmentId,
    id: ProjectId.make(`${environmentId}-project`),
    title: "repo",
    workspaceRoot: `/${environmentId}/repo`,
    repositoryIdentity: {
      canonicalKey: "github.com/owner/repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/owner/repo.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "owner",
      name: "repo",
      displayName: "owner/repo",
    },
    defaultModelSelection: null,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function projectGroup(projects: Project[]) {
  return buildSidebarProjectSnapshots({
    projects,
    settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: localEnvironmentId,
    resolveEnvironmentLabel: (id) => id,
  })[0]!;
}

describe("scopeProjectSettingsGroup", () => {
  it.each([[remoteEnvironmentId, "local-project"]])(
    "uses the complete selected checkout identity for %s/%s",
    (environmentId, id) => {
      const local = makeProject(localEnvironmentId, { projectIcon: customIcon });
      const selected = makeProject(environmentId, {
        id: ProjectId.make(id),
        title: "Selected checkout",
        workspaceRoot: "/selected/repo",
        faviconPath: "selected.svg",
        projectIcon: null,
      });
      const group = projectGroup([local, selected]);
      const members = group.memberProjects.filter(
        (member) => member.environmentId === selected.environmentId && member.id === selected.id,
      );
      const scoped = scopeProjectSettingsGroup(group, members);

      expect(scoped).toMatchObject(selected);
      expect(scoped.memberProjects).toBe(members);
      expect(scoped.memberProjects).toMatchObject([selected]);
      expect(group).toMatchObject(local);
    },
  );

  it.each([1, 2])("names a scope of %i renamed checkouts after its own members", (count) => {
    const local = makeProject(localEnvironmentId, { title: "My App", hasCustomTitle: true });
    const remotes = Array.from({ length: count }, (_, index) =>
      makeProject(remoteEnvironmentId, {
        id: ProjectId.make(`remote-project-${index}`),
        workspaceRoot: `/remote/repo-${index}`,
        title: "Remote App",
        hasCustomTitle: true,
      }),
    );
    const group = projectGroup([local, ...remotes]);
    const members = group.memberProjects.filter(
      (member) => member.environmentId === remoteEnvironmentId,
    );

    expect(group.displayName).toBe("owner/repo");
    expect(scopeProjectSettingsGroup(group, members).displayName).toBe("Remote App");
    expect(scopeProjectSettingsGroup(group, group.memberProjects).displayName).toBe("owner/repo");
  });
});

describe("project removal", () => {
  const local = {
    id: ProjectId.make("shared-id"),
    environmentId: EnvironmentId.make("local"),
    title: "Repo",
    workspaceRoot: "/work/repo",
    environmentLabel: "Local",
  };
  const remote = {
    ...local,
    environmentId: EnvironmentId.make("remote"),
    environmentLabel: "Remote",
  };

  const parentId = ThreadId.make("parent");
  const listed = { rootThreadId: parentId, parentThreadId: null, relationshipToParent: null };
  const child = { rootThreadId: parentId, parentThreadId: parentId };

  it("says so when another project's task is in the project", () => {
    const confirmation = (threads: Parameters<typeof planProjectRemoval>[0]["threads"]) =>
      planProjectRemoval({
        members: [local],
        groupMemberCount: 1,
        hasOtherMembers: false,
        checkouts: [local],
        displayName: "Repo",
        threads,
      }).confirmationMessage;
    const task = {
      id: ThreadId.make("delegated-task"),
      environmentId: local.environmentId,
      projectId: local.id,
      lineage: { ...child, relationshipToParent: "subagent" as const, ownProject: true },
    };

    expect(confirmation([task])).not.toBe(confirmation([]));
  });

  it("limits a checkout's thread count to its listed threads in that environment and project", () => {
    const plan = planProjectRemoval({
      members: [local],
      groupMemberCount: 2,
      hasOtherMembers: false,
      checkouts: [local, remote],
      displayName: "Repo",
      threads: [
        { id: parentId, environmentId: local.environmentId, projectId: local.id, lineage: listed },
        {
          id: ThreadId.make("subagent"),
          environmentId: local.environmentId,
          projectId: local.id,
          lineage: { ...child, relationshipToParent: "subagent" },
        },
        {
          id: ThreadId.make("side-chat"),
          environmentId: local.environmentId,
          projectId: local.id,
          lineage: { ...child, relationshipToParent: "fork", sideChat: true },
        },
        {
          id: ThreadId.make("remote"),
          environmentId: remote.environmentId,
          projectId: remote.id,
          lineage: listed,
        },
      ],
      snapshotSequence: (environmentId) => (environmentId === local.environmentId ? 7 : undefined),
    });
    expect(plan.projectThreads).toHaveLength(3);
    expect(plan.confirmedThreads(local)).toEqual({
      expectedThreadIds: [parentId, ThreadId.make("subagent"), ThreadId.make("side-chat")],
      snapshotSequence: 7,
    });
    expect(plan.confirmationMessage).toBe(
      'Remove checkout "Repo" and delete its 1 thread?\nPath: /work/repo\nEnvironment: Local\nThose threads and any archived threads are deleted from T3 Code. Provider sessions are kept.\nOther entries in this grouped project are unaffected.\nThis action cannot be undone.',
    );
  });

  it("moves unsent work only to a checkout that is still there, on its own machine first", () => {
    const clone = { ...remote, id: ProjectId.make("clone") };
    const checkouts = [local, remote, clone];
    const { draftMoves } = planProjectRemoval({
      members: checkouts,
      groupMemberCount: 3,
      hasOtherMembers: false,
      checkouts,
      displayName: "Repo",
      threads: [],
    });
    expect(draftMoves([remote])).toEqual([{ from: remote, to: clone }]);
    // Removing the project stopped at its last checkout, which then takes the work of the others.
    expect(draftMoves([remote, clone])).toEqual([
      { from: remote, to: local },
      { from: clone, to: local },
    ]);
    // With all gone nothing moves, so no files upload to a machine that lost the project.
    expect(draftMoves(checkouts).map(({ to }) => to)).toEqual([undefined, undefined, undefined]);
  });
});
