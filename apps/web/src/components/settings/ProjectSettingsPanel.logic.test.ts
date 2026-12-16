import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId, SourceControlProviderKind, ThreadId } from "@t3tools/contracts";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import { translateUi } from "@t3tools/shared/uiLocale";

import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import { scopeProjectSettingsGroup } from "./ProjectSettingsPanel.logic";
import { projectGroupTitleNeedsUpdate } from "./ProjectSettingsPanel.logic";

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

describe("project removal confirmation", () => {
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

  it("limits a checkout's thread count to its listed threads in that environment and project", () => {
    const plan = planProjectRemoval({
      members: [local],
      groupMemberCount: 2,
      hasOtherMembers: false,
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
    const translated = planProjectRemoval(
      {
        members: [{ ...local, title: "Cancel {count}" }],
        groupMemberCount: 2,
        hasOtherMembers: false,
        displayName: "Repo",
        threads: plan.projectThreads,
      },
      translateUi.bind(null, "zh-CN"),
    );
    expect(translated.confirmationMessage).toBe(
      "移除检出记录“Cancel {count}”并删除其中的 1 个会话？\n路径：/work/repo\n环境：Local\n这些会话和所有已归档会话将从 T3 Code 中删除，服务商会话会保留。\n此项目分组中的其他记录不受影响。\n此操作无法撤销。",
    );
  });

  it("keeps an environment-filtered group scoped to its selected checkout", () => {
    const plan = planProjectRemoval({
      members: [remote],
      groupMemberCount: 1,
      hasOtherMembers: true,
      displayName: "Repo",
      threads: [],
    });
    expect(plan.targetKind).toBe("checkout");
    expect(plan.confirmationMessage).toContain("Environment: Remote");
    expect(plan.confirmationMessage).toContain(
      "Other entries in this grouped project are unaffected.",
    );
    expect(plan.confirmationMessage).toContain(
      "Any archived threads are deleted from T3 Code. Provider sessions are kept.",
    );
    const translated = planProjectRemoval(
      {
        members: [remote],
        groupMemberCount: 1,
        hasOtherMembers: true,
        displayName: "Repo",
        threads: [],
      },
      translateUi.bind(null, "zh-CN"),
    );
    expect(translated.confirmationMessage).toBe(
      "移除检出记录“Repo”？\n路径：/work/repo\n环境：Remote\n所有已归档会话将从 T3 Code 中删除，服务商会话会保留。\n此项目分组中的其他记录不受影响。\n此操作无法撤销。",
    );
  });

  // regression: #21409 project-wide removal must count every checkout's threads and keep files
  it("states the full group count and preserves files when removing a project everywhere", () => {
    const plan = planProjectRemoval({
      members: [local, remote],
      groupMemberCount: 2,
      hasOtherMembers: false,
      displayName: "Repo",
      threads: [],
    });
    expect(plan.targetKind).toBe("project");
    expect(plan.confirmationMessage).toContain("This removes 2 grouped project entries.");
    expect(plan.confirmationMessage).toContain(
      "This removes only the project entries, not the files on disk.",
    );
    const translated = planProjectRemoval(
      {
        members: [local, remote],
        groupMemberCount: 2,
        hasOtherMembers: false,
        displayName: "Repo",
        threads: [],
        unloadedThreadCount: 2,
      },
      translateUi.bind(null, "zh-CN"),
    );
    expect(translated.confirmationMessage).toBe(
      "移除项目“Repo”并删除其中的 2 个会话？\n这将移除 2 个分组项目记录。\n这些会话和所有已归档会话将从 T3 Code 中删除，服务商会话会保留。\n此操作只移除项目记录，不删除磁盘上的文件。\n此操作无法撤销。",
    );
  });
});

describe("projectGroupTitleNeedsUpdate", () => {
  const folderTitle = { title: "repo" };
  const renamed = { title: "repo", hasCustomTitle: true };

  // regression: #15049 renaming to the default folder title was never saved
  it("saves a title that matches the folder default so the rename is recorded", () => {
    expect(projectGroupTitleNeedsUpdate([folderTitle, folderTitle], "repo", true)).toBe(true);
  });

  it("skips untouched fields and renames every member already carries", () => {
    expect(projectGroupTitleNeedsUpdate([folderTitle, { title: "other" }], "repo", false)).toBe(
      false,
    );
    expect(projectGroupTitleNeedsUpdate([renamed, renamed], "repo", true)).toBe(false);
  });
});
