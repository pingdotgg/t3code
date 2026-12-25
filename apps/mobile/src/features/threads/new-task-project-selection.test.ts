import { EnvironmentId, ProjectId } from "@t2code/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "@t2code/client-runtime/state/shell";
import { buildHomeProjectScopes, type HomeProjectScope } from "../home/homeThreadList";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
  isSameRepository,
  newTaskDestination,
  newTaskListEnvironmentId,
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
    key: "github.com/ashutoshpw/t2code",
    title: "T2 Code",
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
    const repo = { repositoryKey: "github.com/ashutoshpw/t2code" };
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
    const mac = makeProject("t2code", "mac");
    const server = makeProject("t2code", "server");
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
});

describe("filterProjectScopes", () => {
  it("finds a project typed without its accents", () => {
    const composed = makeScope([makeProject("cv", "environment", { title: "Résumé" })]);
    const decomposed = makeScope([
      makeProject("cv", "environment", { title: "Re\u0301sume\u0301" }),
    ]);
    expect(filterProjectScopes([composed], "resume")).toEqual([composed]);
    expect(filterProjectScopes([decomposed], "résumé")).toEqual([decomposed]);
  });
});
describe("newTaskListEnvironmentId", () => {
  it("reads a disabled or removed host's filter as all environments, like the thread list", () => {
    const disabled = EnvironmentId.make("disabled");
    const enabled = EnvironmentId.make("enabled");
    const environments = [
      { environmentId: disabled, isEnabled: false },
      { environmentId: enabled, isEnabled: true },
    ];

    expect(newTaskListEnvironmentId(disabled, environments)).toBeNull();
    expect(newTaskListEnvironmentId(EnvironmentId.make("removed"), environments)).toBeNull();
    expect(newTaskListEnvironmentId(enabled, environments)).toBe(enabled);
  });
});

describe("resolveEnvironmentProjectMatch", () => {
  it("follows the same repository onto the target machine", () => {
    const selected = makeProject("t2code", "mac", {
      repositoryKey: "github.com/ashutoshpw/t2code",
    });
    const target = [
      makeProject("other", "server", { repositoryKey: "github.com/t2tools/other" }),
      makeProject("t2code-clone", "server", { repositoryKey: "github.com/ashutoshpw/t2code" }),
    ];
    expect(resolveEnvironmentProjectMatch(target, selected)).toBe(target[1]);
    expect(isSameRepository(target[1]!, selected)).toBe(true);
  });

  it("falls back to workspace basename, then title, for unindexed projects", () => {
    const selected = makeProject("t2code", "mac", { workspaceRoot: "/Users/me/t2code" });
    const byBasename = [
      makeProject("other", "server"),
      makeProject("srv", "server", { workspaceRoot: "/home/me/t2code" }),
    ];
    expect(resolveEnvironmentProjectMatch(byBasename, selected)).toBe(byBasename[1]);
    expect(isSameRepository(byBasename[1]!, selected)).toBe(false);

    const byTitle = [
      makeProject("other", "server"),
      makeProject("srv", "server", { title: "t2code" }),
    ];
    expect(resolveEnvironmentProjectMatch(byTitle, selected)).toBe(byTitle[1]);
  });

  it("matches workspace folder names across Windows and POSIX hosts", () => {
    const windows = makeProject("win", "windows", {
      title: "T2 Code",
      workspaceRoot: "C:\\Users\\me\\t2code",
    });
    const mac = makeProject("mac", "mac", {
      title: "t3 (mac)",
      workspaceRoot: "/Users/me/t2code/",
    });
    const other = makeProject("other", "server");

    expect(resolveEnvironmentProjectMatch([other, mac], windows)).toBe(mac);
    expect(resolveEnvironmentProjectMatch([other, windows], mac)).toBe(windows);
    const otherDrive = makeProject("d", "windows-2", { workspaceRoot: "D:/src/t2code" });
    expect(resolveEnvironmentProjectMatch([other, otherDrive], windows)).toBe(otherDrive);
  });

  it("does not treat a known different repository as a basename or title match", () => {
    const selected = makeProject("t2code", "mac", {
      repositoryKey: "github.com/ashutoshpw/t2code",
      workspaceRoot: "/Users/me/t2code",
    });
    const fork = makeProject("fork", "server", {
      repositoryKey: "github.com/someone/t2code",
      title: "t2code",
      workspaceRoot: "/home/me/t2code",
    });
    const unindexed = makeProject("unindexed", "server", { workspaceRoot: "/srv/t2code" });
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
    expect(workspaceFolderName("C:\\Users\\me\\t2code\\")).toBe("t2code");
    expect(workspaceFolderName("\\\\server\\share")).toBe("share");
    expect(workspaceFolderName("/home/me/t2code//")).toBe("t2code");
  });
});

describe("resolveDraftProjectSelection", () => {
  const projects = [makeProject("t2code"), makeProject("t2code-2")];
  const draft = { incomingShareId: undefined, pickerClosed: false };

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
      resolveDraftProjectSelection("environment:t2code-2", projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "preserve" });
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
      onReadyMachine: (project) => project,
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
    ).toEqual({ environmentId, ready: true });
  });
});
