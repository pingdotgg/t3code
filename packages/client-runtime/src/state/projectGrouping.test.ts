import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import { mFallback, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import { chooseLoadBalancedEnvironment } from "../load-balancing.ts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  resolveGroupDefaultProject,
  resolveScratchProjectScopeKey,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";

const environmentId = EnvironmentId.make("environment");

describe("load balancing shared project machines", () => {
  const now = 100_000;
  const resources = {
    sampledAt: now,
    cpuUtilization: 0.2,
    cpuCount: 8,
    availableMemoryBytes: 8_000,
    totalMemoryBytes: 16_000,
  };

  it("compares three machines using free capacity and preference", () => {
    const candidates = [
      { environmentId: "busy", resources: { ...resources, cpuUtilization: 0.9 }, weight: 1 },
      { environmentId: "idle", resources, weight: 1 },
      { environmentId: "preferred", resources: { ...resources, cpuCount: 4 }, weight: 3 },
    ];
    expect(chooseLoadBalancedEnvironment(candidates, now)).toBe("preferred");
    expect(chooseLoadBalancedEnvironment(candidates.slice(0, 2), now)).toBe("idle");
  });

  it("rejects stale, unknown, excluded and saturated machines", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "stale",
            resources: { ...resources, sampledAt: now - 15_001 },
            weight: 1,
          },
          { environmentId: "unknown", resources: null, weight: 1 },
          {
            environmentId: "no-cpu-sample",
            resources: { ...resources, cpuUtilization: null },
            weight: 1,
          },
          { environmentId: "excluded", resources, weight: 0 },
          {
            environmentId: "cpu-full",
            resources: { ...resources, cpuUtilization: 0.95 },
            weight: 1,
          },
          {
            environmentId: "memory-full",
            resources: { ...resources, availableMemoryBytes: 100 },
            weight: 1,
          },
        ],
        now,
      ),
    ).toBeNull();
  });
});
const repositoryIdentity = {
  canonicalKey: "github.com/t3tools/t3code",
  locator: {
    source: "git-remote" as const,
    remoteName: "upstream",
    remoteUrl: "https://github.com/t3tools/t3code.git",
  },
  provider: SourceControlProviderKind.make("github"),
  owner: "t3tools",
  name: "t3code",
  displayName: "RuCode",
};

function makeProject(
  id: string,
  workspaceRoot: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    repositoryIdentity,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function settings(
  mode: ProjectGroupingSettings["sidebarProjectGroupingMode"],
  overrides: ProjectGroupingSettings["sidebarProjectGroupingOverrides"] = {},
): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: mode,
    sidebarProjectGroupingOverrides: overrides,
  };
}

describe("buildProjectGroups", () => {
<<<<<<< HEAD
  it.each(["repository", "repository_path", "separate"] as const)(
    "keeps scratch project ownership separate by default in %s mode",
    (mode) => {
      const projects = [
        makeProject("scratch-local", "/local/scratch", {
          isScratch: true,
          repositoryIdentity: null,
        }),
        makeProject("scratch-remote", "/remote/scratch", {
          environmentId: EnvironmentId.make("remote"),
          isScratch: true,
          repositoryIdentity: null,
        }),
      ];
      const groups = buildProjectGroups({ projects, settings: settings(mode) });
      expect(groups.map((group) => group.key)).toEqual(projects.map(derivePhysicalProjectKey));
      expect(groups.map((group) => group.memberProjectRefs)).toEqual(
        projects.map((project) => [
          { environmentId: project.environmentId, projectId: project.id },
        ]),
      );
      expect(
        buildProjectGroups({ projects, settings: settings(mode), groupScratchProjects: true }),
      ).toHaveLength(1);
    },
  );

  it.each(["repository", "repository_path", "separate"] as const)(
    "migrates a pre-config %s scratch selection and retains it after the original host is removed",
    (mode) => {
      const local = makeProject("scratch-local", "/local/repo/scratch", {
        repositoryIdentity: { ...repositoryIdentity, rootPath: "/local/repo" },
      });
      const remote = makeProject("scratch-remote", "/remote/scratch", {
        environmentId: EnvironmentId.make("remote"),
        repositoryIdentity: null,
        isScratch: true,
      });
      const groupingSettings = settings(mode);
      const selectedBeforeConfig = deriveLogicalProjectKeyFromSettings(local, groupingSettings);
      const loaded = [{ ...local, isScratch: true as const }, remote];
      const migrated = resolveScratchProjectScopeKey(
        selectedBeforeConfig,
        loaded,
        groupingSettings,
      );
      const scratchKey = buildProjectGroups({
        projects: loaded,
        settings: groupingSettings,
        groupScratchProjects: true,
      })[0]!.key;
      expect(migrated).toBe(scratchKey);
      expect(resolveScratchProjectScopeKey(migrated, [remote], groupingSettings)).toBe(scratchKey);
      expect(
        buildProjectGroups({
          projects: [remote],
          settings: groupingSettings,
          groupScratchProjects: true,
        })[0]?.memberProjectRefs,
      ).toEqual([{ environmentId: remote.environmentId, projectId: remote.id }]);
    },
  );

  it("retains a repository filter that still belongs to an ordinary project", () => {
    const scratch = makeProject("scratch", "/scratch", { isScratch: true });
    const ordinary = makeProject("ordinary", "/ordinary");
    const key = deriveLogicalProjectKeyFromSettings(ordinary, settings("repository"));
    expect(resolveScratchProjectScopeKey(key, [scratch, ordinary])).toBe(key);
  });

  it("groups by the contract default, separate, when no settings are passed", () => {
    const scratch = makeProject("scratch", "/local/repo/scratch", {
      isScratch: true,
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/local/repo" },
    });
    const repositoryKey = deriveLogicalProjectKeyFromSettings(scratch, settings("repository"));
    expect(resolveScratchProjectScopeKey(repositoryKey, [scratch], settings("repository"))).toBe(
      "\0no-project",
    );
    expect(resolveScratchProjectScopeKey(repositoryKey, [scratch])).toBe(repositoryKey);
    expect(resolveScratchProjectScopeKey(repositoryKey, [scratch], settings("separate"))).toBe(
      repositoryKey,
    );
  });

  it.each(["repository", "repository_path", "separate"] as const)(
||||||| 163c174803
  it.each(["repository", "repository_path", "separate"] as const)(
    "keeps scratch project ownership separate by default in %s mode",
    (mode) => {
      const projects = [
        makeProject("scratch-local", "/local/scratch", {
          isScratch: true,
          repositoryIdentity: null,
        }),
        makeProject("scratch-remote", "/remote/scratch", {
          environmentId: EnvironmentId.make("remote"),
          isScratch: true,
          repositoryIdentity: null,
        }),
      ];
      const groups = buildProjectGroups({ projects, settings: settings(mode) });
      expect(groups.map((group) => group.key)).toEqual(projects.map(derivePhysicalProjectKey));
      expect(groups.map((group) => group.memberProjectRefs)).toEqual(
        projects.map((project) => [
          { environmentId: project.environmentId, projectId: project.id },
        ]),
      );
      expect(
        buildProjectGroups({ projects, settings: settings(mode), groupScratchProjects: true }),
      ).toHaveLength(1);
    },
  );

  it.each(["repository", "repository_path", "separate"] as const)(
    "migrates a pre-config %s scratch selection and retains it after the original host is removed",
    (mode) => {
      const local = makeProject("scratch-local", "/local/repo/scratch", {
        repositoryIdentity: { ...repositoryIdentity, rootPath: "/local/repo" },
      });
      const remote = makeProject("scratch-remote", "/remote/scratch", {
        environmentId: EnvironmentId.make("remote"),
        repositoryIdentity: null,
        isScratch: true,
      });
      const groupingSettings = settings(mode);
      const selectedBeforeConfig = deriveLogicalProjectKeyFromSettings(local, groupingSettings);
      const loaded = [{ ...local, isScratch: true as const }, remote];
      const migrated = resolveScratchProjectScopeKey(
        selectedBeforeConfig,
        loaded,
        groupingSettings,
      );
      const scratchKey = buildProjectGroups({
        projects: loaded,
        settings: groupingSettings,
        groupScratchProjects: true,
      })[0]!.key;
      expect(migrated).toBe(scratchKey);
      expect(resolveScratchProjectScopeKey(migrated, [remote], groupingSettings)).toBe(scratchKey);
      expect(
        buildProjectGroups({
          projects: [remote],
          settings: groupingSettings,
          groupScratchProjects: true,
        })[0]?.memberProjectRefs,
      ).toEqual([{ environmentId: remote.environmentId, projectId: remote.id }]);
    },
  );

  it("retains a repository filter that still belongs to an ordinary project", () => {
    const scratch = makeProject("scratch", "/scratch", { isScratch: true });
    const ordinary = makeProject("ordinary", "/ordinary");
    const key = deriveLogicalProjectKeyFromSettings(ordinary, settings("repository"));
    expect(resolveScratchProjectScopeKey(key, [scratch, ordinary])).toBe(key);
  });

  it.each(["repository", "repository_path", "separate"] as const)(
=======
  it.each(["repository"] as const)(
>>>>>>> 48308f146c
    "coalesces scratch homes in %s mode without merging ordinary same-title projects",
    (mode) => {
      const remoteEnvironmentId = EnvironmentId.make("remote");
      const projects = [
        makeProject("scratch-local", "/local/scratch", {
          title: "No project",
          isScratch: true,
          repositoryIdentity: null,
        }),
        makeProject("scratch-remote", "/remote/scratch", {
          title: "No project",
          environmentId: remoteEnvironmentId,
          isScratch: true,
        }),
        makeProject("scratch-duplicate", "/remote/scratch/", {
          title: "No project",
          environmentId: remoteEnvironmentId,
          isScratch: true,
          repositoryIdentity: null,
          updatedAt: "2026-07-02T00:00:00.000Z",
        }),
        makeProject("ordinary", "/ordinary", { title: "No project" }),
        makeProject("reserved-collision", "/other", {
          title: "No project",
          repositoryIdentity: { ...repositoryIdentity, canonicalKey: "\0no-project" },
        }),
      ];
      const groups = buildProjectGroups({
        projects,
        groupScratchProjects: true,
        settings: settings(mode, { [derivePhysicalProjectKey(projects[0]!)]: "separate" }),
        preferredEnvironmentId: remoteEnvironmentId,
      });
      expect(groups).toHaveLength(3);
      const scratch = groups.find((group) => group.representative.isScratch)!;
      expect(scratch.label).toBe("No project");
      expect(scratch.representative.id).toBe(projects[2]?.id);
      expect(scratch.members).toHaveLength(2);
      expect(scratch.memberProjectRefs).toEqual(
        projects.slice(0, 3).map((project) => ({
          environmentId: project.environmentId,
          projectId: project.id,
        })),
      );
      expect(resolveScratchProjectScopeKey(derivePhysicalProjectKey(projects[1]!), projects)).toBe(
        scratch.key,
      );
      expect(resolveScratchProjectScopeKey(derivePhysicalProjectKey(projects[3]!), projects)).toBe(
        derivePhysicalProjectKey(projects[3]!),
      );
      expect(groups.filter((group) => !group.representative.isScratch)).toHaveLength(2);
    },
  );

  it("translates default scratch names in separate groups and keeps custom titles", () => {
    const bracketed: M = (encodedMsg, options) => {
      const english = mFallback(encodedMsg, options);
      return `[${english}]` as typeof english;
    };
    const groups = buildProjectGroups(
      {
        projects: [
          makeProject("scratch-default", "/scratch/a", {
            title: "No project",
            isScratch: true,
            repositoryIdentity: null,
          }),
          makeProject("scratch-named", "/scratch/b", {
            title: "Sketches",
            hasCustomTitle: true,
            isScratch: true,
            repositoryIdentity: null,
          }),
        ],
        settings: settings("repository"),
      },
      bracketed,
    );
    expect(groups.map((group) => group.label)).toEqual(["[No project]", "Sketches"]);
  });

  it("preserves every physical clone as a selectable member in repository modes", () => {
    const projects = [
      makeProject("t3code", "/work/t3code"),
      makeProject("t3code-2", "/work/t3code-2"),
      makeProject("t3code-3", "/work/t3code-3"),
    ];

    for (const mode of ["repository", "repository_path"] as const) {
      const groups = buildProjectGroups({ projects, settings: settings(mode) });
      expect(groups).toHaveLength(1);
      expect(groups[0]?.members.map((member) => member.project.id)).toEqual([
        "t3code",
        "t3code-2",
        "t3code-3",
      ]);
      expect(groups[0]?.memberProjectRefs).toHaveLength(3);
    }
  });

  it("represents a repository group by its root checkout, even when it was added last", () => {
    const remoteEnvironmentId = EnvironmentId.make("remote");
    const local = { ...repositoryIdentity, rootPath: "/work/workspace" };
    const remote = { ...repositoryIdentity, rootPath: "/srv/workspace" };
    const archivedTool = makeProject("old-tool", "/work/workspace/_archive/old-tool", {
      repositoryIdentity: local,
    });
    const app = makeProject("app-a", "/work/workspace/app-a", { repositoryIdentity: local });
    const remoteApp = makeProject("remote-app", "/srv/workspace/app-a", {
      environmentId: remoteEnvironmentId,
      repositoryIdentity: remote,
    });
    const remoteRoot = makeProject("remote-root", "/srv/workspace", {
      environmentId: remoteEnvironmentId,
      repositoryIdentity: remote,
    });
    const root = makeProject("workspace", "/work/workspace", { repositoryIdentity: local });
    const representativeOf = (
      projects: ReadonlyArray<EnvironmentProject>,
      preferredEnvironmentId: EnvironmentId | null = null,
    ) =>
      buildProjectGroups({ projects, settings: settings("repository"), preferredEnvironmentId })[0]
        ?.representative.id;

    expect(representativeOf([archivedTool, app, root])).toBe("workspace");
    expect(representativeOf([archivedTool, app, remoteApp, remoteRoot, root], environmentId)).toBe(
      "workspace",
    );
    expect(
      representativeOf([archivedTool, app, remoteApp, remoteRoot, root], remoteEnvironmentId),
    ).toBe("remote-root");
    // A local root is not worth leaving the current environment for.
    expect(representativeOf([archivedTool, root, remoteApp], remoteEnvironmentId)).toBe(
      "remote-app",
    );
    expect(representativeOf([archivedTool, app])).toBe("old-tool");

    const archivedRoot = { ...root, archivedAt: "2026-04-01T00:00:00.000Z" };
    expect(representativeOf([archivedRoot, app, remoteRoot])).toBe("remote-root");
    expect(representativeOf([archivedRoot, remoteApp], environmentId)).toBe("remote-app");
    expect(
      representativeOf(
        [archivedRoot, { ...remoteApp, archivedAt: "2026-04-01T00:00:00.000Z" }],
        environmentId,
      ),
    ).toBe("workspace");

    // A new thread with no current or last-used project starts from the first project's group.
    const all = [archivedTool, app, remoteApp, remoteRoot, root];
    expect(resolveGroupDefaultProject(archivedTool, all, settings("repository")).id).toBe(
      "workspace",
    );
    expect(resolveGroupDefaultProject(remoteApp, all, settings("repository")).id).toBe(
      "remote-root",
    );
    expect(resolveGroupDefaultProject(archivedTool, all, settings("separate")).id).toBe("old-tool");
  });

  it("keeps a fork apart from its upstream checkout and labels it by its own remote", () => {
    const fork = makeProject("fork", "/work/t3code-fork", {
      repositoryIdentity: {
        ...repositoryIdentity,
        origin: {
          canonicalKey: "github.com/julius/t3code-fork",
          displayName: "julius/t3code-fork",
        },
      },
    });
    const forkWorktree = makeProject("fork-2", "/work/t3code-fork-2", {
      repositoryIdentity: fork.repositoryIdentity,
    });
    const projects = [makeProject("t3code", "/work/t3code"), fork, forkWorktree];

    const groups = buildProjectGroups({ projects, settings: settings("repository") });
    expect(groups.map((group) => group.key)).toEqual([
      "github.com/t3tools/t3code",
      "github.com/julius/t3code-fork",
    ]);
    expect(groups[1]?.members.map((member) => member.project.id)).toEqual(["fork", "fork-2"]);
    expect(groups[1]?.label).toBe("julius/t3code-fork");
  });

<<<<<<< HEAD
  // regression: #15049 a rename to the repository name snapped back to the display path
  it("labels a renamed group by its title even when it matches the repository name", () => {
    const folderTitles = [
      makeProject("t3code", "/work/t3code", { title: "t3code" }),
      makeProject("t3code-2", "/work/t3code-2", { title: "t3code" }),
    ];
    const renamed = folderTitles.map((project) => ({ ...project, hasCustomTitle: true }));

    const label = (projects: ReadonlyArray<EnvironmentProject>) =>
      buildProjectGroups({ projects, settings: settings("repository") })[0]?.label;
    expect(label(folderTitles)).toBe("RuCode");
    expect(label(renamed)).toBe("t3code");
  });

  it("labels a renamed group by its rename after a checkout with a folder title joins it", () => {
    const checkout = (id: string, root: string, overrides: Partial<EnvironmentProject> = {}) =>
      makeProject(id, root, {
        title: "t3code",
        repositoryIdentity: { ...repositoryIdentity, rootPath: root },
        ...overrides,
      });
    const renamed = checkout("renamed", "/work/t3code", { title: "T3", hasCustomTitle: true });
    const joined = checkout("joined", "/remote/t3code", {
      environmentId: EnvironmentId.make("remote"),
    });
    const renamedSubfolder = makeProject("web", "/remote/t3code/apps/web", {
      title: "Web",
      hasCustomTitle: true,
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/remote/t3code" },
    });

    const label = (projects: ReadonlyArray<EnvironmentProject>) =>
      buildProjectGroups({ projects, settings: settings("repository") })[0]?.label;
    expect(label([renamed, joined])).toBe("T3");
    expect(label([joined, renamedSubfolder])).toBe("RuCode");
    // An older server may not send the repository root; like grouping, read that as the root.
    expect(label([{ ...renamed, repositoryIdentity }, joined])).toBe("T3");

    const joinedSubfolder = makeProject("web", "/work/t3code/apps/web", {
      title: "web",
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/work/t3code" },
    });
    const folderGroupLabel = buildProjectGroups({
      projects: [renamedSubfolder, joinedSubfolder],
      settings: settings("repository_path"),
    })[0]?.label;
    expect(folderGroupLabel).toBe("Web");
  });

  it("labels a group by its repository when clones disagree on its casing", () => {
    // A subfolder project, its repository root, and a clone whose remote URL is
    // lowercased: no shared title or display name, but one repository.
    const subfolder = makeProject("design-study", "/work/NewCo/reference/design-study");
    const root = makeProject("NewCo", "/work/NewCo");
    const lowercasedClone = makeProject("NewCo", "/remote/NewCo", {
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity: { ...repositoryIdentity, name: "T3CODE", displayName: "t3 code" },
    });

    const groups = buildProjectGroups({
      projects: [subfolder, root, lowercasedClone],
      settings: settings("repository"),
      preferredEnvironmentId: environmentId,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.label).toBe("RuCode");

    // A subfolder group in repository_path mode keeps its own title.
    const localIdentity = { ...repositoryIdentity, rootPath: "/work/t3code" };
    const pathGroups = buildProjectGroups({
      projects: [
        makeProject("design", "/work/t3code/design", {
          title: "Design docs",
          hasCustomTitle: true,
          repositoryIdentity: localIdentity,
        }),
        makeProject("design", "/remote/t3code/design", {
          environmentId: EnvironmentId.make("remote"),
          repositoryIdentity: {
            ...repositoryIdentity,
            rootPath: "/remote/t3code",
            name: "T3CODE",
            displayName: "t3 code",
          },
        }),
        makeProject("t3code", "/work/t3code", { repositoryIdentity: localIdentity }),
      ],
      settings: settings("repository_path"),
      preferredEnvironmentId: environmentId,
    });
    expect(pathGroups.map((group) => group.label)).toEqual(["Design docs", "t3code"]);
  });

  it.each([
    ["/", ["/", "/app", "/tools"]],
    ["D:\\", ["D:/", "D:/app", "D:/tools"]],
  ] as const)("keeps folder groups apart in a repository checked out at %s", (rootPath, paths) => {
    const identity = { ...repositoryIdentity, rootPath };
    const groups = buildProjectGroups({
      projects: paths.map((path, index) =>
        makeProject(`project-${index}`, path, { repositoryIdentity: identity }),
      ),
      settings: settings("repository_path"),
    });

    const key = repositoryIdentity.canonicalKey;
    expect(groups.map((group) => group.key)).toEqual([key, `${key}::app`, `${key}::tools`]);
  });

  it("keeps a POSIX folder name ending in a backslash as part of the repository root", () => {
    const identity = { ...repositoryIdentity, rootPath: "/work/repo\\" };
    const groups = buildProjectGroups({
      projects: [
        makeProject("app", "/work/repo\\/app", { repositoryIdentity: identity }),
        makeProject("sibling", "/work/repo\\other", { repositoryIdentity: identity }),
      ],
      settings: settings("repository_path"),
    });

    const key = repositoryIdentity.canonicalKey;
    expect(groups.map((group) => group.key)).toEqual([`${key}::app`, key]);
  });

  it("keeps literal POSIX backslashes distinct from repository path separators", () => {
    const identity = { ...repositoryIdentity, canonicalKey: "host/org/repo", rootPath: "/repo" };
    const groups = buildProjectGroups({
      projects: [
        makeProject("literal", String.raw`/repo/a\b`, { repositoryIdentity: identity }),
        makeProject("nested", "/repo/a/b", { repositoryIdentity: identity }),
        makeProject("windows", String.raw`C:\repo\a\b`, {
          environmentId: EnvironmentId.make("windows"),
          repositoryIdentity: { ...identity, rootPath: String.raw`C:\repo` },
        }),
      ],
      settings: settings("repository_path"),
    });

    expect(groups.map((group) => group.key)).toEqual([
      String.raw`host/org/repo::a\b`,
      "host/org/repo::a/b",
    ]);
    expect(groups.map((group) => group.members.map(({ project }) => project.id))).toEqual([
      ["literal"],
      ["nested", "windows"],
    ]);
  });

||||||| 163c174803
  // regression: #15049 a rename to the repository name snapped back to the display path
  it("labels a renamed group by its title even when it matches the repository name", () => {
    const folderTitles = [
      makeProject("t3code", "/work/t3code", { title: "t3code" }),
      makeProject("t3code-2", "/work/t3code-2", { title: "t3code" }),
    ];
    const renamed = folderTitles.map((project) => ({ ...project, hasCustomTitle: true }));

    const label = (projects: ReadonlyArray<EnvironmentProject>) =>
      buildProjectGroups({ projects, settings: settings("repository") })[0]?.label;
    expect(label(folderTitles)).toBe("RuCode");
    expect(label(renamed)).toBe("t3code");
  });

  it("labels a renamed group by its rename after a checkout with a folder title joins it", () => {
    const checkout = (id: string, root: string, overrides: Partial<EnvironmentProject> = {}) =>
      makeProject(id, root, {
        title: "t3code",
        repositoryIdentity: { ...repositoryIdentity, rootPath: root },
        ...overrides,
      });
    const renamed = checkout("renamed", "/work/t3code", { title: "T3", hasCustomTitle: true });
    const joined = checkout("joined", "/remote/t3code", {
      environmentId: EnvironmentId.make("remote"),
    });
    const renamedSubfolder = makeProject("web", "/remote/t3code/apps/web", {
      title: "Web",
      hasCustomTitle: true,
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/remote/t3code" },
    });

    const label = (projects: ReadonlyArray<EnvironmentProject>) =>
      buildProjectGroups({ projects, settings: settings("repository") })[0]?.label;
    expect(label([renamed, joined])).toBe("T3");
    expect(label([joined, renamedSubfolder])).toBe("RuCode");
    // An older server may not send the repository root; like grouping, read that as the root.
    expect(label([{ ...renamed, repositoryIdentity }, joined])).toBe("T3");

    const joinedSubfolder = makeProject("web", "/work/t3code/apps/web", {
      title: "web",
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/work/t3code" },
    });
    const folderGroupLabel = buildProjectGroups({
      projects: [renamedSubfolder, joinedSubfolder],
      settings: settings("repository_path"),
    })[0]?.label;
    expect(folderGroupLabel).toBe("Web");
  });

  it("labels a group by its repository when clones disagree on its casing", () => {
    // A subfolder project, its repository root, and a clone whose remote URL is
    // lowercased: no shared title or display name, but one repository.
    const subfolder = makeProject("design-study", "/work/NewCo/reference/design-study");
    const root = makeProject("NewCo", "/work/NewCo");
    const lowercasedClone = makeProject("NewCo", "/remote/NewCo", {
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity: { ...repositoryIdentity, name: "T3CODE", displayName: "t3 code" },
    });

    const groups = buildProjectGroups({
      projects: [subfolder, root, lowercasedClone],
      settings: settings("repository"),
      preferredEnvironmentId: environmentId,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.label).toBe("RuCode");

    // A subfolder group in repository_path mode keeps its own title.
    const localIdentity = { ...repositoryIdentity, rootPath: "/work/t3code" };
    const pathGroups = buildProjectGroups({
      projects: [
        makeProject("design", "/work/t3code/design", {
          title: "Design docs",
          hasCustomTitle: true,
          repositoryIdentity: localIdentity,
        }),
        makeProject("design", "/remote/t3code/design", {
          environmentId: EnvironmentId.make("remote"),
          repositoryIdentity: {
            ...repositoryIdentity,
            rootPath: "/remote/t3code",
            name: "T3CODE",
            displayName: "t3 code",
          },
        }),
        makeProject("t3code", "/work/t3code", { repositoryIdentity: localIdentity }),
      ],
      settings: settings("repository_path"),
      preferredEnvironmentId: environmentId,
    });
    expect(pathGroups.map((group) => group.label)).toEqual(["Design docs", "t3code"]);
  });

  it.each([
    ["/", ["/", "/app", "/tools"]],
    ["D:\\", ["D:/", "D:/app", "D:/tools"]],
  ] as const)("keeps folder groups apart in a repository checked out at %s", (rootPath, paths) => {
    const identity = { ...repositoryIdentity, rootPath };
    const groups = buildProjectGroups({
      projects: paths.map((path, index) =>
        makeProject(`project-${index}`, path, { repositoryIdentity: identity }),
      ),
      settings: settings("repository_path"),
    });

    const key = repositoryIdentity.canonicalKey;
    expect(groups.map((group) => group.key)).toEqual([key, `${key}::app`, `${key}::tools`]);
  });

  it("keeps a POSIX folder name ending in a backslash as part of the repository root", () => {
    const identity = { ...repositoryIdentity, rootPath: "/work/repo\\" };
    const groups = buildProjectGroups({
      projects: [
        makeProject("app", "/work/repo\\/app", { repositoryIdentity: identity }),
        makeProject("sibling", "/work/repo\\other", { repositoryIdentity: identity }),
      ],
      settings: settings("repository_path"),
    });

    const key = repositoryIdentity.canonicalKey;
    expect(groups.map((group) => group.key)).toEqual([`${key}::app`, key]);
  });

  it("keeps literal POSIX backslashes distinct from repository path separators", () => {
    const identity = { ...repositoryIdentity, canonicalKey: "host/org/repo", rootPath: "/repo" };
    const groups = buildProjectGroups({
      projects: [
        makeProject("literal", String.raw`/repo/a\b`, { repositoryIdentity: identity }),
        makeProject("nested", "/repo/a/b", { repositoryIdentity: identity }),
        makeProject("windows", String.raw`C:\repo\a\b`, {
          environmentId: EnvironmentId.make("windows"),
          repositoryIdentity: { ...identity, rootPath: String.raw`C:\repo` },
        }),
      ],
      settings: settings("repository_path"),
    });

    expect(groups.map((group) => group.key)).toEqual([
      String.raw`host/org/repo::a\b`,
      "host/org/repo::a/b",
    ]);
    expect(groups.map((group) => group.members.map(({ project }) => project.id))).toEqual([
      ["literal"],
      ["nested", "windows"],
    ]);
  });

=======
>>>>>>> 48308f146c
  it("applies a physical-project override without dropping its siblings", () => {
    const first = makeProject("t3code", "/work/t3code");
    const second = makeProject("t3code-2", "/work/t3code-2");
    const third = makeProject("t3code-3", "/work/t3code-3");
    const groups = buildProjectGroups({
      projects: [first, second, third],
      settings: settings("repository", {
        [derivePhysicalProjectKey(second)]: "separate",
      }),
    });

    expect(groups).toHaveLength(2);
    expect(groups.flatMap((group) => group.members.map((member) => member.project.id))).toEqual([
      "t3code",
      "t3code-3",
      "t3code-2",
    ]);
  });

  it("dedupes stale registrations at one physical path using the freshest project", () => {
    const stale = makeProject("stale", "/work/t3code", {
      repositoryIdentity: null,
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const fresh = makeProject("fresh", "/work/t3code/", {
      updatedAt: "2026-07-02T00:00:00.000Z",
    });

    const groups = buildProjectGroups({
      projects: [stale, fresh],
      settings: settings("repository"),
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members).toHaveLength(1);
    expect(groups[0]?.representative.id).toBe("fresh");
    expect(groups[0]?.memberProjectRefs).toHaveLength(2);
  });
});

describe("project pins and archives", () => {
  const at = "2026-07-02T00:00:00.000Z";
  const remote = EnvironmentId.make("remote");
  const group = (...projects: EnvironmentProject[]) =>
    buildProjectGroups({ projects, settings: settings("repository") })[0]!;

  it("keeps a project visible while its machines disagree", () => {
    const local = makeProject("local", "/work/t3code");
    const other = makeProject("remote", "/work/t3code", { environmentId: remote });
    const partial = group({ ...local, pinnedAt: at, archivedAt: at }, other);
    expect(partial).toMatchObject({ pinned: true, archived: false });
    expect(group({ ...local, archivedAt: at }, { ...other, archivedAt: at }).archived).toBe(true);
  });
});
