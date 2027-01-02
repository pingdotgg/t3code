import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { mSource, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import { chooseLoadBalancedEnvironment } from "../load-balancing.ts";
import {
  projectHasReadyProvider,
  resolveNewThreadProject,
  selectNewChatEnvironment,
} from "./newThreadProject.ts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  findSameRepositoryFolderProject,
  isRepositoryRootProject,
  isSubfolderOfRepositoryGroup,
  resolveGroupDefaultProject,
  resolveScratchProjectScopeKey,
  selectGroupProjectPerEnvironment,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";

const environmentId = EnvironmentId.make("environment");

describe("load balancing shared project machines", () => {
  const now = 100_000;
  const gib = 1024 ** 3;
  const resources = {
    sampledAt: now,
    cpuUtilization: 0.2,
    cpuCount: 8,
    availableMemoryBytes: 8 * gib,
    totalMemoryBytes: 16 * gib,
  };

  it("compares three machines using free capacity and preference", () => {
    const laptop = {
      environmentId: "laptop",
      resources: { ...resources, availableMemoryBytes: 6 * gib },
      weight: 50,
    };
    const large = {
      ...resources,
      cpuCount: 16,
      availableMemoryBytes: 10 * gib,
      totalMemoryBytes: 128 * gib,
    };
    const server = { environmentId: "server", resources: large, weight: 50 };
    const busy = {
      environmentId: "busy",
      resources: { ...large, cpuUtilization: 0.9, availableMemoryBytes: 120 * gib },
      weight: 50,
    };
    const preferred = { ...laptop, weight: 100 };
    const busyPreferred = {
      ...preferred,
      resources: { ...laptop.resources, cpuUtilization: 0.9 },
    };
    expect(chooseLoadBalancedEnvironment([laptop, server, busy], now)).toBe("server");
    expect(chooseLoadBalancedEnvironment([laptop, busy], now)).toBe("laptop");
    expect(chooseLoadBalancedEnvironment([preferred, server, busy], now)).toBe("laptop");
    expect(chooseLoadBalancedEnvironment([busyPreferred, server], now)).toBe("server");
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
  it.each(["repository"] as const)(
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
      const english = mSource(encodedMsg, options);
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
          makeProject("scratch-reset", "/scratch/c", {
            title: "No project",
            hasCustomTitle: true,
            isScratch: true,
            repositoryIdentity: null,
          }),
        ],
        settings: settings("repository"),
      },
      bracketed,
    );
    expect(groups.map((group) => group.label)).toEqual([
      "[No project]",
      "Sketches",
      "[No project]",
    ]);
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

  it("only picks machines that can start a new chat, including when the default is offline", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const offline = EnvironmentId.make("offline");
    const connected = [local, remote];
    expect(selectNewChatEnvironment(connected, local, (id) => id === remote)).toBe(remote);
    expect(selectNewChatEnvironment(connected, offline, (id) => id === remote)).toBe(remote);
    expect(selectNewChatEnvironment(connected, null, (id) => id === remote)).toBe(remote);
    expect(selectNewChatEnvironment(connected, remote, () => false)).toBeNull();
    expect(selectNewChatEnvironment(connected, remote, () => true)).toBe(remote);
    expect(selectNewChatEnvironment(connected, null, () => true)).toBe(local);
    expect(selectNewChatEnvironment([], remote, () => true)).toBeNull();
  });

  it("prefers only ready, pickable checkouts of the same project", () => {
    const local = makeProject("local", "/local", { repositoryIdentity });
    const remote = makeProject("remote", "/remote", {
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity,
    });
    const resolveTarget = (
      candidate: typeof remote,
      ready: boolean | null,
      explicitEnvironmentId: EnvironmentId | null = null,
    ) =>
      resolveNewThreadProject({
        project: local,
        projects: [local, candidate],
        settings: settings("repository"),
        defaultEnvironmentId: remote.environmentId,
        explicitEnvironmentId,
        hasReadyProvider: (project) => (project === local ? true : ready),
      });
    expect(resolveTarget(remote, true)).toBe(remote);
    expect(resolveTarget(remote, true, local.environmentId)).toBe(local);
    expect(resolveTarget(remote, null)).toBe(local);
    expect(resolveTarget(remote, false)).toBe(local);
    expect(resolveTarget({ ...remote, archivedAt: "2026-01-01T00:00:00Z" }, true)).toBe(local);
    expect(resolveTarget({ ...remote, repositoryIdentity: null }, true)).toBe(local);
  });

  it("moves a new thread off a machine only once none of its providers can run it", () => {
    const local = makeProject("local", "/work/demo", { repositoryIdentity });
    const remote = makeProject("remote", "/srv/demo", {
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity,
    });
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const opensOn = (localProvider: ServerProvider, remoteConnected = true) =>
      resolveNewThreadProject({
        project: local,
        projects: [local, remote],
        settings: settings("repository"),
        hasReadyProvider: (project) =>
          project === local
            ? projectHasReadyProvider(true, { providers: [localProvider] }, project.id)
            : projectHasReadyProvider(remoteConnected, { providers: [provider] }, project.id),
      }).id;

    const disabled = { ...provider, enabled: false };
    expect(opensOn(provider)).toBe("local");
    expect(opensOn(disabled)).toBe("remote");
    expect(opensOn(disabled, false)).toBe("local");
    // A restarted server reports this until its first check finishes.
    const unchecked = { installed: false, status: "warning", auth: { status: "unknown" } } as const;
    expect(opensOn({ ...provider, ...unchecked })).toBe("local");
    // The check finished, but found no account to run a model on. Old models stay listed.
    const model = { slug: "old", name: "Old", isCustom: false, capabilities: null };
    const checked = { ...provider, ...unchecked, installed: true, version: "1.0.0" };
    expect(opensOn(checked)).toBe("remote");
    expect(opensOn({ ...checked, models: [model] })).toBe("remote");
    expect(opensOn({ ...checked, models: [model], modelsRetained: true })).toBe("local");
  });

  it("groups UNC checkouts against git's forward-slash UNC repository root", () => {
    const uncIdentity = {
      ...repositoryIdentity,
      rootPath: "//localhost/C$/work/workspace",
    };
    const root = makeProject("workspace", "\\\\localhost\\C$\\work\\workspace", {
      repositoryIdentity: uncIdentity,
    });
    const web = makeProject("web", "\\\\LOCALHOST\\C$\\WORK\\WORKSPACE\\apps\\web", {
      repositoryIdentity: uncIdentity,
    });
    const api = makeProject("api", "\\\\localhost\\C$\\work\\workspace\\apps\\api", {
      repositoryIdentity: uncIdentity,
    });

    const groups = buildProjectGroups({
      projects: [root, web, api],
      settings: settings("repository_path"),
    });
    expect(groups.map((group) => group.key)).toEqual([
      "github.com/t3tools/t3code",
      "github.com/t3tools/t3code::apps/web",
      "github.com/t3tools/t3code::apps/api",
    ]);
    expect(isRepositoryRootProject(root)).toBe(true);
    expect(isRepositoryRootProject(web)).toBe(false);
    expect(isSubfolderOfRepositoryGroup("github.com/t3tools/t3code", web)).toBe(true);
  });

  it("does not treat other shares, sibling folders or POSIX `//` roots as UNC repository members", () => {
    const uncIdentity = { ...repositoryIdentity, rootPath: "//localhost/C$/work/workspace" };
    const cases = [
      makeProject("other-share", "\\\\localhost\\D$\\work\\workspace\\apps\\web", {
        repositoryIdentity: uncIdentity,
      }),
      makeProject("sibling-prefix", "\\\\localhost\\C$\\work\\workspace-extra\\apps\\web", {
        repositoryIdentity: uncIdentity,
      }),
      makeProject("posix-double-slash", "/work/workspace/apps/web", {
        repositoryIdentity: { ...repositoryIdentity, rootPath: "//work/workspace" },
      }),
    ];
    for (const project of cases) {
      expect(isSubfolderOfRepositoryGroup("github.com/t3tools/t3code", project)).toBe(false);
    }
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

describe("a new chat moving between machines", () => {
  const at = (machine: string, rootPath: string, folder: string, archived = false) =>
    makeProject(`${machine}:${rootPath}${folder}`, `${rootPath}${folder}`, {
      environmentId: EnvironmentId.make(machine),
      repositoryIdentity: { ...repositoryIdentity, rootPath },
      ...(archived ? { archivedAt: "2026-07-01T00:00:00.000Z" } : {}),
    });
  const byRepository: ProjectGroupingSettings = {
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  };
  const moveTo = (
    from: EnvironmentProject,
    machine: string,
    projects: ReadonlyArray<EnvironmentProject>,
    settings = byRepository,
  ) =>
    selectGroupProjectPerEnvironment(from, projects, settings, { sameFolder: true }).find(
      (project) => project.environmentId === machine,
    );

  it("keeps the folder of the repository, in both directions", () => {
    const macRoot = at("mac", "/work/demo", "");
    const macApp = at("mac", "/work/demo", "/apps/web");
    const serverRoot = at("server", "/srv/demo", "");
    const serverApp = at("server", "/srv/demo", "/apps/web");
    // Each machine lists the other folder first.
    const projects = [macRoot, macApp, serverApp, serverRoot];

    expect(moveTo(macRoot, "server", projects)).toBe(serverRoot);
    expect(moveTo(serverRoot, "mac", projects)).toBe(macRoot);
    expect(moveTo(macApp, "server", [macRoot, macApp, serverRoot, serverApp])).toBe(serverApp);
    expect(moveTo(serverApp, "mac", projects)).toBe(macApp);
    // The chat's own machine offers the chat's project, not the first of its group.
    expect(moveTo(macApp, "mac", projects)).toBe(macApp);
    // Without that folder on the other machine, its first member still takes the chat.
    expect(moveTo(macApp, "server", [macRoot, macApp, serverRoot])).toBe(serverRoot);
  });

  it("can return to a Windows machine from a folder spelled in another case", () => {
    const windows = at("windows", "C:\\repo", "\\apps\\Web");
    const serverRoot = at("server", "/repo", "");
    const serverApp = at("server", "/repo", "/apps/Web");
    const projects = [windows, serverRoot, serverApp];

    expect(moveTo(windows, "server", projects)).toBe(serverApp);
    expect(moveTo(serverApp, "windows", projects)).toBe(windows);
    // Grouped by path, the Windows folder's group holds only the lowercase spelling.
    const byPath = { ...byRepository, sidebarProjectGroupingMode: "repository_path" as const };
    const lowercase = at("server", "/repo", "/apps/web");
    const withLowercase = [windows, serverApp, lowercase];
    expect(moveTo(windows, "server", withLowercase, byPath)).toBe(lowercase);
    expect(moveTo(lowercase, "windows", withLowercase, byPath)).toBe(windows);
  });

  it("returns from a Windows machine to the folder spelled the same, not the first in any case", () => {
    const lowercase = at("server", "/repo", "/apps/web");
    const capital = at("server", "/repo", "/apps/Web");
    const windowsRoot = at("windows", "C:\\repo", "");
    const windows = at("windows", "C:\\repo", "\\apps\\Web");
    const projects = [lowercase, capital, windowsRoot, windows];

    expect(moveTo(lowercase, "windows", projects)).toBe(windows);
    expect(moveTo(windows, "server", projects)).toBe(capital);
    expect(findSameRepositoryFolderProject(windows, [lowercase, capital])).toBe(capital);
    expect(findSameRepositoryFolderProject(windows, [lowercase])).toBe(lowercase);
  });

  it("passes over an archived checkout of the folder for a live one", () => {
    const macRoot = at("mac", "/work/demo", "");
    const retired = at("server", "/srv/demo-old", "", true);
    const serverApp = at("server", "/srv/demo", "/apps/web");
    const live = at("server", "/srv/demo", "");
    const onServer = [retired, serverApp, live];

    expect(findSameRepositoryFolderProject(macRoot, onServer)).toBe(live);
    expect(findSameRepositoryFolderProject(macRoot, [retired, serverApp])).toBeUndefined();
    expect(moveTo(macRoot, "server", [macRoot, ...onServer])).toBe(live);
  });

  it("lists a started thread's machines by their first member", () => {
    const macApp = at("mac", "/work/demo", "/apps/web");
    const serverRoot = at("server", "/srv/demo", "");
    const serverApp = at("server", "/srv/demo", "/apps/web");

    expect(
      selectGroupProjectPerEnvironment(macApp, [macApp, serverRoot, serverApp], byRepository, {
        sameFolder: false,
      }),
    ).toEqual([macApp, serverRoot]);
  });
});
