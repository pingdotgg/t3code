import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { buildHomeProjectScopes, type HomeProjectScope } from "../home/homeThreadList";
import {
  getProjectScopeSelectionTarget,
  isSameRepository,
  newTaskDestination,
  newTaskFilteredProject,
  resolveDraftProjectSelection,
  resolveEnvironmentProjectMatch,
  resolveNewTaskScratchOption,
  workspaceFolderName,
} from "./new-task-project-selection";

function makeProject(
  id: string,
  environmentId = "environment",
  options: {
    readonly title?: string;
    readonly workspaceRoot?: string;
    readonly repositoryKey?: string;
  } = {},
): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(id),
    title: options.title ?? id,
    workspaceRoot: options.workspaceRoot ?? `/work/${id}`,
    repositoryIdentity: options.repositoryKey
      ? {
          canonicalKey: options.repositoryKey,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://${options.repositoryKey}.git`,
          },
        }
      : null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
}

function makeScope(projects: ReadonlyArray<EnvironmentProject>): HomeProjectScope {
  return {
    key: "github.com/t3tools/t3code",
    title: "T3 Code",
    representative: projects[0]!,
    projects,
    projectRefs: projects.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    pinned: false,
    archived: false,
  };
}

describe("getProjectScopeSelectionTarget", () => {
  it("chooses an open copy of a repository over an archived copy on the preferred machine", () => {
    const repo = { repositoryKey: "github.com/t3tools/t3code" };
    const archived = {
      ...makeProject("archived-copy", "mac", repo),
      archivedAt: "2026-07-02T00:00:00.000Z",
    };
    const open = makeProject("open-copy", "server", repo);
    const [scope] = buildHomeProjectScopes({
      projects: [archived, open],
      environmentId: null,
      projectGroupingMode: "repository",
    });
    if (!scope || scope.archived) throw new Error("Expected a pickable repository group");

    expect(
      getProjectScopeSelectionTarget(
        scope,
        archived.environmentId,
        new Set([archived.environmentId, open.environmentId]),
      ).id,
    ).toBe(open.id);
  });

  it("prefers a connected copy of a project that spans environments", () => {
    const mac = makeProject("t3code", "mac");
    const server = makeProject("t3code", "server");
    const target = (connected: ReadonlyArray<string>, preferred: string | null = null) =>
      getProjectScopeSelectionTarget(
        makeScope([mac, server]),
        preferred === null ? null : EnvironmentId.make(preferred),
        new Set(connected.map((id) => EnvironmentId.make(id))),
      );
    expect(target(["server"])).toBe(server);
    expect(target(["server"], "mac")).toBe(server);
    expect(target(["mac", "server"], "server")).toBe(server);
    expect(target(["mac", "server"])).toBe(mac);
    // With nothing connected, the usual order still applies.
    expect(target([], "server")).toBe(server);
    expect(target([])).toBe(mac);
  });

  it("starts in the repository root over an earlier sub-folder in the same environment", () => {
    const identity = (project: EnvironmentProject) => ({
      ...project.repositoryIdentity!,
      rootPath: "/work/workspace",
    });
    const base = makeProject("old-tool", "mac", {
      workspaceRoot: "/work/workspace/_archive/old-tool",
      repositoryKey: "github.com/owner/workspace",
    });
    const subfolder = { ...base, repositoryIdentity: identity(base) };
    const root = {
      ...makeProject("workspace", "mac", { workspaceRoot: "/work/workspace" }),
      repositoryIdentity: identity(base),
    };
    expect(
      getProjectScopeSelectionTarget(
        { ...makeScope([subfolder, root]), representative: root },
        EnvironmentId.make("mac"),
        new Set([EnvironmentId.make("mac")]),
      ),
    ).toBe(root);
  });
});

describe("newTaskFilteredProject", () => {
  it("never starts in an archived copy of the filtered project", () => {
    const mac = { ...makeProject("t3code", "mac"), archivedAt: "2026-01-01T00:00:00.000Z" };
    const server = makeProject("t3code", "server");
    expect(
      newTaskFilteredProject(
        makeScope([mac, server]),
        null,
        new Set([mac.environmentId, server.environmentId]),
        { environmentId: "mac", projectId: "t3code" },
      ),
    ).toEqual({ environmentId: "server", projectId: "t3code" });
  });

  it("prefers the remembered copy of the filtered project", () => {
    const mac = makeProject("t3code", "mac");
    const server = makeProject("t3code", "server");
    const connected = new Set([mac.environmentId, server.environmentId]);
    const filtered = (last?: { readonly environmentId: string; readonly projectId: string }) =>
      newTaskFilteredProject(makeScope([mac, server]), null, connected, last);
    expect(filtered({ environmentId: "server", projectId: "t3code" })).toEqual({
      environmentId: "server",
      projectId: "t3code",
    });
    expect(filtered({ environmentId: "server", projectId: "other" })).toEqual({
      environmentId: "mac",
      projectId: "t3code",
    });
  });
});

describe("resolveEnvironmentProjectMatch", () => {
  it("follows the same repository onto the target machine", () => {
    const selected = makeProject("t3code", "mac", { repositoryKey: "github.com/t3tools/t3code" });
    const target = [
      makeProject("other", "server", { repositoryKey: "github.com/t3tools/other" }),
      makeProject("t3code-clone", "server", { repositoryKey: "github.com/t3tools/t3code" }),
    ];
    expect(resolveEnvironmentProjectMatch(target, selected)).toBe(target[1]);
    expect(isSameRepository(target[1]!, selected)).toBe(true);
  });

  it("falls back to workspace basename, then title, for unindexed projects", () => {
    const selected = makeProject("t3code", "mac", { workspaceRoot: "/Users/me/t3code" });
    const byBasename = [
      makeProject("other", "server"),
      makeProject("srv", "server", { workspaceRoot: "/home/me/t3code" }),
    ];
    expect(resolveEnvironmentProjectMatch(byBasename, selected)).toBe(byBasename[1]);
    expect(isSameRepository(byBasename[1]!, selected)).toBe(false);

    const byTitle = [
      makeProject("other", "server"),
      makeProject("srv", "server", { title: "t3code" }),
    ];
    expect(resolveEnvironmentProjectMatch(byTitle, selected)).toBe(byTitle[1]);
  });

  it("matches workspace folder names across Windows and POSIX hosts", () => {
    const windows = makeProject("win", "windows", {
      title: "T3 Code",
      workspaceRoot: "C:\\Users\\me\\t3code",
    });
    const mac = makeProject("mac", "mac", {
      title: "t3 (mac)",
      workspaceRoot: "/Users/me/t3code/",
    });
    const other = makeProject("other", "server");

    expect(resolveEnvironmentProjectMatch([other, mac], windows)).toBe(mac);
    expect(resolveEnvironmentProjectMatch([other, windows], mac)).toBe(windows);
    const otherDrive = makeProject("d", "windows-2", { workspaceRoot: "D:/src/t3code" });
    expect(resolveEnvironmentProjectMatch([other, otherDrive], windows)).toBe(otherDrive);
  });

  it("does not treat a known different repository as a basename or title match", () => {
    const selected = makeProject("t3code", "mac", {
      repositoryKey: "github.com/t3tools/t3code",
      workspaceRoot: "/Users/me/t3code",
    });
    const fork = makeProject("fork", "server", {
      repositoryKey: "github.com/someone/t3code",
      title: "t3code",
      workspaceRoot: "/home/me/t3code",
    });
    const unindexed = makeProject("unindexed", "server", { workspaceRoot: "/srv/t3code" });
    expect(resolveEnvironmentProjectMatch([fork, unindexed], selected)).toBe(unindexed);
    expect(resolveEnvironmentProjectMatch([fork], selected)).toBe(fork);
    expect(isSameRepository(fork, selected)).toBe(false);
  });
});

describe("workspaceFolderName", () => {
  it("gives volume roots and empty placeholders no folder name", () => {
    for (const root of ["", "/", "\\", "C:", "C:\\", "c:/"]) {
      expect(workspaceFolderName(root)).toBeNull();
    }
    expect(workspaceFolderName("C:\\Users\\me\\t3code\\")).toBe("t3code");
    expect(workspaceFolderName("\\\\server\\share")).toBe("share");
    expect(workspaceFolderName("/home/me/t3code//")).toBe("t3code");
  });
});

describe("resolveDraftProjectSelection", () => {
  const projects = [makeProject("t3code"), makeProject("t3code-2")];
  const draft = { incomingShareId: undefined, pickerClosed: false };

  it("opens the picker instead of auto-selecting the only project", () => {
    expect(resolveDraftProjectSelection(null, projects, [makeScope(projects)], draft)).toEqual({
      kind: "pick",
    });
  });

  it("selects the only logical project for shared content", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        incomingShareId: "share",
      }),
    ).toEqual({ kind: "select", project: projects[0] });
  });

  it("dismisses the draft when the first picker closes without a choice", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "dismiss" });
  });

  it("keeps the draft when the picker closes after a choice", () => {
    expect(
      resolveDraftProjectSelection("environment:t3code-2", projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "preserve" });
  });

  it("keeps a share draft asking for a project when its picker closes without a choice", () => {
    const scopes = [makeScope([projects[0]!]), makeScope([projects[1]!])];
    expect(
      resolveDraftProjectSelection(null, projects, scopes, {
        incomingShareId: "share",
        pickerClosed: true,
      }),
    ).toEqual({ kind: "pick" });
  });

  it("starts a share draft in the last project when Use last project is on", () => {
    const scopes = [makeScope([projects[0]!]), makeScope([projects[1]!])];
    const shareDraft = {
      incomingShareId: "share",
      pickerClosed: false,
      useLastProject: undefined,
      lastProject: { environmentId: "environment", projectId: "t3code-2" },
    };
    expect(resolveDraftProjectSelection(null, projects, scopes, shareDraft)).toEqual({
      kind: "select",
      project: projects[1],
    });
    expect(
      resolveDraftProjectSelection(null, projects, scopes, {
        ...shareDraft,
        useLastProject: false,
      }),
    ).toEqual({ kind: "pick" });
    const archived = [projects[0]!, { ...projects[1]!, archivedAt: "2026-07-02T00:00:00.000Z" }];
    expect(resolveDraftProjectSelection(null, archived, scopes, shareDraft)).toEqual({
      kind: "pick",
    });
  });
});

describe("newTaskDestination", () => {
  const picker = { draft: { requestId: "request" } };

  function destination(options: {
    readonly useLastProject: boolean | undefined;
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly current?: EnvironmentProject;
    readonly filtered?: EnvironmentProject;
    readonly last?: { readonly environmentId: string; readonly projectId: string };
  }) {
    return newTaskDestination({
      projects: options.projects,
      requestId: "request",
      useLastProject: options.useLastProject,
      currentProject: options.current && {
        environmentId: options.current.environmentId,
        projectId: options.current.id,
      },
      filteredProject: options.filtered && {
        environmentId: options.filtered.environmentId,
        projectId: options.filtered.id,
      },
      lastProject: options.last,
    });
  }

  it("starts in the current thread's project ahead of the filtered and remembered ones", () => {
    const projects = [makeProject("remembered"), makeProject("current", "other-environment")];
    expect(
      destination({
        useLastProject: true,
        projects,
        current: projects[1],
        filtered: projects[0],
        last: { environmentId: "environment", projectId: "remembered" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "other-environment", projectId: "current" },
    });
  });

  it("starts in the thread list's filtered project ahead of the remembered one", () => {
    const projects = [makeProject("bravo"), makeProject("alpha")];
    expect(
      destination({
        useLastProject: true,
        projects,
        filtered: projects[1],
        last: { environmentId: "environment", projectId: "bravo" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "environment", projectId: "alpha" },
    });
  });

  it("opens the picker for an archived last project, but keeps an archived current one", () => {
    const archived = { ...makeProject("archived"), archivedAt: "2026-01-01T00:00:00.000Z" };
    expect(
      destination({
        useLastProject: true,
        projects: [archived],
        last: { environmentId: "environment", projectId: "archived" },
      }),
    ).toEqual(picker);
    expect(destination({ useLastProject: true, projects: [archived], current: archived })).toEqual({
      draft: { requestId: "request", environmentId: "environment", projectId: "archived" },
    });
  });

  it("treats an unset preference as on", () => {
    const projects = [makeProject("first"), makeProject("current")];
    expect(destination({ useLastProject: undefined, projects, current: projects[1] })).toEqual({
      draft: { requestId: "request", environmentId: "environment", projectId: "current" },
    });
  });

  it("starts in the remembered project of its own environment when there is no current one", () => {
    const projects = [makeProject("chosen"), makeProject("chosen", "other-environment")];
    expect(
      destination({
        useLastProject: true,
        projects,
        last: { environmentId: "other-environment", projectId: "chosen" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "other-environment", projectId: "chosen" },
    });
  });

  it("ignores a remembered project id from another environment", () => {
    expect(
      destination({
        useLastProject: true,
        projects: [makeProject("chosen")],
        last: { environmentId: "removed-environment", projectId: "chosen" },
      }),
    ).toEqual(picker);
  });

  it("opens the picker rather than the first project when nothing matches", () => {
    expect(
      destination({
        useLastProject: true,
        projects: [makeProject("first"), makeProject("second")],
        current: makeProject("removed"),
      }),
    ).toEqual(picker);
  });

  it("always opens the picker when the preference is off", () => {
    const only = makeProject("only");
    expect(
      destination({
        useLastProject: false,
        projects: [only],
        current: only,
        filtered: only,
        last: { environmentId: "environment", projectId: "only" },
      }),
    ).toEqual(picker);
  });
});

describe("resolveNewTaskScratchOption", () => {
  const environmentId = EnvironmentId.make("environment");
  const otherId = EnvironmentId.make("other");
  const configs = new Map([[environmentId, { scratchWorkspaceRoot: "/scratch" }]]);

  it("offers the option from the cached config while the environment is still connecting", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [{ environmentId, connectionState: "connecting" }],
        serverConfigs: configs,
        selectedEnvironmentId: null,
      }),
    ).toEqual({ environmentId, ready: false, readyEnvironmentIds: [] });
  });

  it("becomes ready without changing environment once connected", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [{ environmentId, connectionState: "connected" }],
        serverConfigs: configs,
        selectedEnvironmentId: null,
      }),
    ).toEqual({ environmentId, ready: true, readyEnvironmentIds: [environmentId] });
  });

  it("offers connected environments before any scratch root is reported", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [{ environmentId, connectionState: "connected" }],
        serverConfigs: new Map([[environmentId, {}]]),
        selectedEnvironmentId: null,
      }),
    ).toEqual({ environmentId, ready: true, readyEnvironmentIds: [environmentId] });
    expect(
      resolveNewTaskScratchOption({
        environments: [{ environmentId, connectionState: "connected" }],
        serverConfigs: new Map(),
        selectedEnvironmentId: null,
      }),
    ).toEqual({ environmentId, ready: true, readyEnvironmentIds: [environmentId] });
  });

  it("keeps the row visible without cached config while connecting", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [{ environmentId, connectionState: "connecting" }],
        serverConfigs: new Map(),
        selectedEnvironmentId: null,
      }),
    ).toEqual({ environmentId, ready: false, readyEnvironmentIds: [] });
    expect(
      resolveNewTaskScratchOption({
        environments: [],
        serverConfigs: configs,
        selectedEnvironmentId: null,
      }),
    ).toBeNull();
  });

  it("prefers a working machine over a selected machine without a root", () => {
    const environments = [
      { environmentId: otherId, connectionState: "connected" as const },
      { environmentId, connectionState: "connected" as const },
    ];
    expect(
      resolveNewTaskScratchOption({
        environments,
        serverConfigs: configs,
        selectedEnvironmentId: otherId,
      }),
    ).toEqual({ environmentId, ready: true, readyEnvironmentIds: [environmentId, otherId] });
    expect(
      resolveNewTaskScratchOption({
        environments,
        serverConfigs: configs,
        selectedEnvironmentId: null,
      }),
    ).toEqual({ environmentId, ready: true, readyEnvironmentIds: [environmentId, otherId] });
  });

  it("prefers a connected environment over the selected one that is still reconnecting", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [
          { environmentId, connectionState: "reconnecting" },
          { environmentId: otherId, connectionState: "connected" },
        ],
        serverConfigs: new Map([
          [environmentId, { scratchWorkspaceRoot: "/scratch" }],
          [otherId, { scratchWorkspaceRoot: "/other-scratch" }],
        ]),
        selectedEnvironmentId: environmentId,
      }),
    ).toEqual({ environmentId: otherId, ready: true, readyEnvironmentIds: [otherId] });
  });

  it("keeps the selected environment when every offering environment is connected", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [
          { environmentId: otherId, connectionState: "connected" },
          { environmentId, connectionState: "connected" },
        ],
        serverConfigs: new Map([
          [environmentId, { scratchWorkspaceRoot: "/scratch" }],
          [otherId, { scratchWorkspaceRoot: "/other-scratch" }],
        ]),
        selectedEnvironmentId: environmentId,
      }),
    ).toEqual({ environmentId, ready: true, readyEnvironmentIds: [environmentId, otherId] });
  });
});

it("orders scratch attempts by roots first, then selection, preserving machine order", () => {
  const ids = ["other", "selected", "root-b", "root-a"].map((id) => EnvironmentId.make(id));
  const resolve = (selectedEnvironmentId: EnvironmentId) =>
    resolveNewTaskScratchOption({
      environments: ids.map((environmentId) => ({ environmentId, connectionState: "connected" })),
      serverConfigs: new Map(ids.slice(2).map((id) => [id, { scratchWorkspaceRoot: "/scratch" }])),
      selectedEnvironmentId,
    })?.readyEnvironmentIds;
  expect(resolve(ids[1]!)).toEqual([ids[2], ids[3], ids[1], ids[0]]);
  expect(resolve(ids[3]!)).toEqual([ids[3], ids[2], ids[0], ids[1]]);
});
