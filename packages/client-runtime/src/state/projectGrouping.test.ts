import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import { resolvePathOwnership } from "@t3tools/shared/pathOwnership";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import { chooseLoadBalancedEnvironment } from "../load-balancing.ts";
import {
  buildProjectGroups,
  deriveLogicalProjectKeyFromSettings,
  groupIconFallbacks,
  memberIconFallbacks,
  pickableProjectGroups,
  projectPathOwnershipRoots,
  derivePhysicalProjectKey,
  resolveGroupDefaultProject,
  resolveProjectDisplayTitle,
  resolveScratchProjectScopeKey,
  sortProjectsByGroupOrder,
  suggestCheckoutLinks,
  checkoutLinkTargetKey,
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

  it("uses client receipt time when host clocks differ", () => {
    const candidate = {
      environmentId: "different-clock",
      resources: { ...resources, sampledAt: now + 60_000 },
      receivedAt: now,
      weight: 1,
    };
    expect(chooseLoadBalancedEnvironment([candidate], now)).toBe("different-clock");
    expect(chooseLoadBalancedEnvironment([candidate], now + 15_001)).toBeNull();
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
  displayName: "T3 Code",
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

  // regression: #15049 a rename to the repository name snapped back to the display path
  it("labels a renamed group by its title even when it matches the repository name", () => {
    const folderTitles = [
      makeProject("t3code", "/work/t3code", { title: "t3code" }),
      makeProject("t3code-2", "/work/t3code-2", { title: "t3code" }),
    ];
    const renamed = folderTitles.map((project) => ({ ...project, hasCustomTitle: true }));

    const label = (projects: ReadonlyArray<EnvironmentProject>) =>
      buildProjectGroups({ projects, settings: settings("repository") })[0]?.label;
    expect(label(folderTitles)).toBe("T3 Code");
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
    expect(label([joined, renamedSubfolder])).toBe("T3 Code");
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
    expect(groups[0]?.label).toBe("T3 Code");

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

  it("joins a linked copy of a non-git folder on another machine, and parts it when unlinked", () => {
    const windows = makeProject("synced-win", String.raw`G:\My Drive\Team\Folder`, {
      repositoryIdentity: null,
    });
    const linux = makeProject("synced-linux", "/home/user/Drive/Team/Folder", {
      environmentId: EnvironmentId.make("linux"),
      repositoryIdentity: null,
    });
    const linked = {
      ...settings("repository"),
      sidebarProjectCheckoutLinks: {
        [derivePhysicalProjectKey(linux)]: deriveLogicalProjectKeyFromSettings(
          windows,
          settings("repository"),
        ),
      },
    };

    const groups = buildProjectGroups({ projects: [windows, linux], settings: linked });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.memberProjectRefs.map((ref) => ref.projectId)).toEqual([
      "synced-win",
      "synced-linux",
    ]);
    expect(deriveLogicalProjectKeyFromSettings(linux, linked)).toBe(groups[0]!.key);
    expect(
      buildProjectGroups({ projects: [windows, linux], settings: settings("repository") }),
    ).toHaveLength(2);
  });

  it("finds a project's copies through the identity the sidebar groups it by", () => {
    const linux = EnvironmentId.make("linux");
    const identified = makeProject("old", "/repo", {
      updatedAt: "2026-06-01T00:00:00.000Z",
    });
    const freshWithoutIdentity = makeProject("new", "/repo", { repositoryIdentity: null });
    const clone = makeProject("clone", "/local/repo", { environmentId: linux });
    const roots = projectPathOwnershipRoots({
      project: freshWithoutIdentity,
      projects: [identified, freshWithoutIdentity, clone],
      settings: settings("repository"),
      worktreePath: null,
    });
    expect(roots.map((entry) => entry.root)).toEqual(["/repo", "/local/repo"]);
  });

  it("keeps a clone nested inside another clone as its own copy", () => {
    const outer = makeProject("outer", "/repo", {
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/repo" },
    });
    const nestedClone = makeProject("nested", "/repo/copy", {
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/repo/copy" },
    });
    const freshWithoutIdentity = makeProject("nested-new", "/repo/copy", {
      repositoryIdentity: null,
      updatedAt: "2026-08-01T00:00:00.000Z",
    });
    for (const projects of [
      [outer, nestedClone],
      [outer, { ...nestedClone, updatedAt: "2026-06-01T00:00:00.000Z" }, freshWithoutIdentity],
    ]) {
      const roots = projectPathOwnershipRoots({
        project: outer,
        projects,
        settings: settings("repository"),
        worktreePath: null,
      });
      expect(roots.find((entry) => entry.root === "/repo/copy")?.isCheckout).toBe(true);
    }
  });

  it("maps a repository subfolder's paths through the outer checkout", () => {
    const linux = EnvironmentId.make("linux");
    const root = makeProject("root", "/repo", {
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/repo" },
    });
    const subfolder = makeProject("web", "/repo/apps/web", {
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/repo" },
    });
    const local = makeProject("local", "/local/repo", {
      environmentId: linux,
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/local/repo" },
    });
    const roots = projectPathOwnershipRoots({
      project: subfolder,
      projects: [root, subfolder, local],
      settings: settings("repository"),
      worktreePath: null,
    });
    expect(roots.find((entry) => entry.root === "/repo/apps/web")?.isCheckout).toBe(false);
    expect(
      resolvePathOwnership({
        path: "/repo/apps/web/src/a.ts",
        threadEnvironmentId: environmentId,
        threadOs: "linux",
        viewingEnvironmentId: linux,
        viewingOs: "linux",
        roots,
      }),
    ).toEqual({ kind: "env", environmentId: linux, path: "/local/repo/apps/web/src/a.ts" });
  });

  it("lists every machine's folders of a linked project for path ownership", () => {
    const windows = makeProject("synced-win", String.raw`G:\My Drive\Team\Folder`, {
      repositoryIdentity: null,
      trackedFolders: [{ path: String.raw`G:\My Drive\Team\Folder\nested`, name: "nested" }],
    });
    const linux = makeProject("synced-linux", "/home/user/Drive/Team/Folder", {
      environmentId: EnvironmentId.make("linux"),
      repositoryIdentity: null,
    });
    const unrelated = makeProject("other", "/work/other", { repositoryIdentity: null });
    const linked = {
      ...settings("repository"),
      sidebarProjectCheckoutLinks: {
        [derivePhysicalProjectKey(linux)]: derivePhysicalProjectKey(windows),
      },
    };
    expect(
      projectPathOwnershipRoots({
        project: windows,
        projects: [windows, linux, unrelated],
        settings: linked,
        worktreePath: String.raw`C:\worktrees\feature`,
      }),
    ).toEqual([
      { environmentId, root: windows.workspaceRoot, isCheckout: true },
      { environmentId: "linux", root: linux.workspaceRoot, isCheckout: true },
      { environmentId, root: String.raw`G:\My Drive\Team\Folder\nested`, isCheckout: false },
      { environmentId, root: String.raw`C:\worktrees\feature`, isCheckout: false },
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

  it("uses the freshest winner's repository identity when stale duplicates disagree", () => {
    const staleIdentity = {
      ...repositoryIdentity,
      canonicalKey: "github.com/t3tools/old-repository",
      name: "old-repository",
      displayName: "Old Repository",
    };
    const stale = makeProject("stale", "/work/t3code", {
      repositoryIdentity: staleIdentity,
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const fresh = makeProject("fresh", "/work/t3code/", {
      updatedAt: "2026-07-02T00:00:00.000Z",
    });
    const sibling = makeProject("sibling", "/work/t3code-2");

    const groups = buildProjectGroups({
      projects: [stale, fresh, sibling],
      settings: settings("repository"),
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members.map((member) => member.project.id)).toEqual(["fresh", "sibling"]);
  });

  it("uses the freshest identity-bearing duplicate when the winner lacks identity", () => {
    const staleIdentity = {
      ...repositoryIdentity,
      canonicalKey: "github.com/t3tools/old-repository",
      name: "old-repository",
      displayName: "Old Repository",
    };
    const staleIdentified = makeProject("stale-identified", "/work/t3code", {
      repositoryIdentity: staleIdentity,
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const freshIdentified = makeProject("fresh-identified", "/work/t3code/", {
      updatedAt: "2026-07-02T00:00:00.000Z",
    });
    const winner = makeProject("winner", "/work/t3code", {
      repositoryIdentity: null,
      updatedAt: "2026-07-03T00:00:00.000Z",
    });
    const sibling = makeProject("sibling", "/work/t3code-2");

    const groups = buildProjectGroups({
      projects: [staleIdentified, freshIdentified, winner, sibling],
      settings: settings("repository"),
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members.map((member) => member.project.id)).toEqual(["winner", "sibling"]);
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

  it("offers pinned projects first and leaves archived ones out", () => {
    const pickable = pickableProjectGroups([
      { key: "a", pinned: false, archived: false },
      { key: "b", pinned: true, archived: true },
      { key: "c", pinned: true, archived: false },
      { key: "d", pinned: false, archived: true },
    ]);
    expect(pickable.map((entry) => entry.key)).toEqual(["c", "a"]);
  });
});

describe("sortProjectsByGroupOrder", () => {
  const remote = EnvironmentId.make("remote");
  const ref = (projectId: string, env = environmentId) => ({
    environmentId: env,
    projectId: ProjectId.make(projectId),
  });
  const project = (id: string, env: string = environmentId) => ({ id, environmentId: env });

  it("tells the same project id on two environments apart", () => {
    const sorted = sortProjectsByGroupOrder(
      [project("shared"), project("shared", remote)],
      [
        { memberProjectRefs: [ref("shared", remote)], pinned: false, archived: false },
        { memberProjectRefs: [ref("shared")], pinned: false, archived: false },
      ],
    );
    expect(sorted.map((entry) => entry.environmentId)).toEqual([remote, environmentId]);
  });

  it("lists pinned projects first and archived ones last, like the sidebar's project menu", () => {
    const sorted = sortProjectsByGroupOrder(
      [project("archived"), project("recent"), project("pinned"), project("unlisted")],
      [
        { memberProjectRefs: [ref("archived")], pinned: false, archived: true },
        { memberProjectRefs: [ref("recent")], pinned: false, archived: false },
        { memberProjectRefs: [ref("pinned")], pinned: true, archived: false },
      ],
    );
    expect(sorted.map((entry) => entry.id)).toEqual(["pinned", "recent", "archived", "unlisted"]);
  });
});

describe("groupIconFallbacks", () => {
  it("lists the group's other members in order, leaving out its representative", () => {
    const remote = EnvironmentId.make("remote");
    const root = makeProject("root", "/work/t3code");
    const web = makeProject("web", "/work/t3code/apps/web");
    const remoteRoot = makeProject("root", "/work/t3code", { environmentId: remote });
    expect(groupIconFallbacks([web, root, remoteRoot], root)).toEqual([web, remoteRoot]);
  });
});

describe("suggestCheckoutLinks", () => {
  const member = makeProject("member", String.raw`G:\My Drive\Team\Folder`, {
    repositoryIdentity: null,
  });
  const linux = EnvironmentId.make("linux");

  it.each([
    ["the same folder on another machine", "/home/user/Google Drive/team/folder", {}, true],
    ["the same folder under another drive root", "/home/user/Drive/Folder", {}, true],
    ["a different folder", "/home/user/Drive/Team/Other", {}, false],
    ["a folder at the root of a POSIX disk", "/Folder", {}, true],
    ["a bare root", "/", {}, false],
    ["a scratch project", "/home/user/Drive/Team/Folder", { isScratch: true as const }, false],
    [
      "an archived project",
      "/home/user/Drive/Team/Folder",
      { archivedAt: "2026-07-02T00:00:00.000Z" },
      false,
    ],
  ])("%s", (_name, root, overrides, suggested) => {
    const candidate = makeProject("candidate", root, {
      environmentId: linux,
      repositoryIdentity: null,
      ...overrides,
    });
    expect(
      suggestCheckoutLinks({ members: [member], projects: [member, candidate] }).map(
        (project) => project.id,
      ),
    ).toEqual(suggested ? ["candidate"] : []);
  });

  it("skips machines the group already has a checkout on", () => {
    const sameMachine = makeProject("same", String.raw`D:\Backup\Team\Folder`, {
      repositoryIdentity: null,
    });
    expect(suggestCheckoutLinks({ members: [member], projects: [member, sameMachine] })).toEqual(
      [],
    );
  });
});

describe("checkoutLinkTargetKey", () => {
  const folder = makeProject("folder", "/work/folder", { repositoryIdentity: null });
  const repo = makeProject("repo", "/work/repo");

  it("links a folder without a repository by its own path, under every grouping rule", () => {
    for (const mode of ["repository", "repository_path", "separate"] as const) {
      const key = deriveLogicalProjectKeyFromSettings(folder, settings(mode));
      expect(checkoutLinkTargetKey(key, [folder])).toBe(derivePhysicalProjectKey(folder));
    }
  });

  it("offers no link for a repository group, which joins machines by its remote", () => {
    expect(
      checkoutLinkTargetKey(deriveLogicalProjectKeyFromSettings(repo, settings("repository")), [
        repo,
      ]),
    ).toBeNull();
    // Kept separate, its key would change once grouping is turned back on.
    expect(checkoutLinkTargetKey(derivePhysicalProjectKey(repo), [repo])).toBeNull();
  });

  it("offers no link when an older registration of the folder has a repository", () => {
    const older = makeProject("older", "/work/folder", { updatedAt: "2026-06-01T00:00:00.000Z" });
    const key = deriveLogicalProjectKeyFromSettings(folder, settings("separate"));
    expect(checkoutLinkTargetKey(key, [older, folder])).toBeNull();
  });
});

describe("memberIconFallbacks", () => {
  it("tries the representative first and never the member itself", () => {
    const remote = EnvironmentId.make("remote");
    const root = makeProject("root", "/work/t3code");
    const web = makeProject("web", "/work/t3code/apps/web", {
      projectIcon: { kind: "emoji", emoji: "🌐" },
    });
    const server = makeProject("server", "/work/t3code/apps/server");
    const remoteRoot = makeProject("root", "/work/t3code", { environmentId: remote });
    const members = [web, server, root, remoteRoot];
    expect(memberIconFallbacks(members, root, server)).toEqual([root, web, remoteRoot]);
    expect(memberIconFallbacks(members, root, root)).toEqual([web, server, remoteRoot]);
  });
});

describe("resolveProjectDisplayTitle", () => {
  it("uses a group's single rename for a later-joined checkout while preserving subfolders and single-member groups", () => {
    const remote = EnvironmentId.make("remote");
    const checkout = (id: string, root: string, overrides: Partial<EnvironmentProject> = {}) =>
      makeProject(id, root, {
        title: "t3code",
        repositoryIdentity: { ...repositoryIdentity, rootPath: root },
        ...overrides,
      });
    const renamed = checkout("renamed", "/work/t3code", { title: "T3", hasCustomTitle: true });
    const otherRename = checkout("other-rename", "/work/t3code-other", {
      title: "Other",
      hasCustomTitle: true,
    });
    const joined = checkout("joined", "/remote/t3code", { environmentId: remote });
    const renamedSubfolder = makeProject("web", "/remote/t3code/apps/web", {
      environmentId: remote,
      title: "Web",
      hasCustomTitle: true,
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/remote/t3code" },
    });
    const joinedSubfolder = makeProject("web", "/work/t3code/apps/web", {
      title: "web",
      repositoryIdentity: { ...repositoryIdentity, rootPath: "/work/t3code" },
    });

    expect(resolveProjectDisplayTitle(joined, [renamed, joined], settings("repository"))).toBe(
      "T3",
    );
    expect(
      resolveProjectDisplayTitle(
        joinedSubfolder,
        [renamedSubfolder, joinedSubfolder],
        settings("repository_path"),
      ),
    ).toBe("Web");
    const unrenamed = checkout("unrenamed", "/work/alt-folder", { title: "alt-folder" });
    expect(resolveProjectDisplayTitle(joined, [unrenamed, joined], settings("repository"))).toBe(
      "t3code",
    );
    const identitylessSubfolder = makeProject("web-newer", "/work/t3code/apps/web", {
      title: "web",
      repositoryIdentity: null,
      updatedAt: "2026-07-02T00:00:00.000Z",
    });
    expect(
      resolveProjectDisplayTitle(
        identitylessSubfolder,
        [renamed, joinedSubfolder, identitylessSubfolder],
        settings("repository"),
      ),
    ).toBe("web");
    const identitylessRenamedSubfolder = makeProject(
      "web-renamed-newer",
      "/remote/t3code/apps/web",
      {
        environmentId: remote,
        title: "Web",
        hasCustomTitle: true,
        repositoryIdentity: null,
        updatedAt: "2026-07-02T00:00:00.000Z",
      },
    );
    const subfolderRenameGroupProjects = [joined, renamedSubfolder, identitylessRenamedSubfolder];
    expect(
      resolveProjectDisplayTitle(joined, subfolderRenameGroupProjects, settings("repository")),
    ).toBe("t3code");
    expect(
      buildProjectGroups({
        projects: subfolderRenameGroupProjects,
        settings: settings("repository"),
      })[0]?.label,
    ).toBe("T3 Code");
    const staleDuplicate = checkout("stale", "/work/t3code", {
      title: "t3code",
      updatedAt: "2025-12-31T00:00:00.000Z",
    });
    expect(
      resolveProjectDisplayTitle(staleDuplicate, [staleDuplicate, renamed], settings("separate")),
    ).toBe("t3code");
    expect(
      resolveProjectDisplayTitle(joined, [renamed, otherRename, joined], settings("repository")),
    ).toBe("t3code");
  });
});
