import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type HomeProjectScope } from "../home/homeThreadList";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
  newTaskDestination,
  newTaskListEnvironmentId,
  resolveDraftProjectSelection,
  resolveEnvironmentSwitchTarget,
  resolveNewTaskScratchOption,
} from "./new-task-project-selection";

function makeProject(
  id: string,
  environmentId = "environment",
  options: {
    readonly title?: string;
    readonly workspaceRoot?: string;
    readonly repositoryKey?: string;
    readonly archivedAt?: string | null;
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
    ...(options.archivedAt !== undefined ? { archivedAt: options.archivedAt } : {}),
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

describe("resolveEnvironmentSwitchTarget", () => {
  it("matches the same repository and otherwise falls back to the latest active non-scratch project", () => {
    const server = EnvironmentId.make("server");
    const selected = makeProject("t3code", "mac", { repositoryKey: "github.com/t3tools/t3code" });
    const other = makeProject("other", "server", { repositoryKey: "github.com/t3tools/other" });
    const clone = makeProject("t3code-clone", "server", {
      repositoryKey: "github.com/t3tools/t3code",
    });
    expect(
      resolveEnvironmentSwitchTarget({
        projects: [other, clone],
        environmentId: server,
        selectedProject: selected,
        scratchWorkspaceRoot: null,
        threads: [],
      }),
    ).toEqual({ kind: "match", project: clone, sameRepository: true });

    const archived = makeProject("old", "server", {
      repositoryKey: "github.com/t3tools/t3code",
      archivedAt: "2026-07-02T00:00:00.000Z",
    });
    const scratch = makeProject("scratch", "server", { workspaceRoot: "/scratch" });
    const active = makeProject("worker", "server", { repositoryKey: "github.com/acme/worker" });
    expect(
      resolveEnvironmentSwitchTarget({
        projects: [archived, scratch, other, active],
        environmentId: server,
        selectedProject: selected,
        scratchWorkspaceRoot: "/scratch",
        threads: [
          {
            environmentId: server,
            projectId: active.id,
            archivedAt: null,
            updatedAt: "2026-07-03T00:00:00.000Z",
          },
        ],
      }),
    ).toEqual({ kind: "fallback", project: active });
  });

  it("keeps the folder of the repository on the target machine", () => {
    const server = EnvironmentId.make("server");
    const repositoryKey = "github.com/t3tools/t3code";
    const at = (id: string, environmentId: string, rootPath: string, folder: string) => {
      const project = makeProject(id, environmentId, {
        repositoryKey,
        workspaceRoot: `${rootPath}${folder}`,
      });
      return { ...project, repositoryIdentity: { ...project.repositoryIdentity!, rootPath } };
    };
    const root = at("root", "server", "/srv/t3code", "");
    const web = at("web", "server", "/srv/t3code", "/apps/web");
    const target = (
      projects: ReadonlyArray<EnvironmentProject>,
      selectedProject: EnvironmentProject,
    ) =>
      resolveEnvironmentSwitchTarget({
        projects,
        environmentId: server,
        selectedProject,
        scratchWorkspaceRoot: null,
        threads: [],
      });

    expect(target([root, web], at("mine", "mac", "/work/t3code", "/apps/web"))).toEqual({
      kind: "match",
      project: web,
      sameRepository: true,
    });
    expect(target([web, root], at("mine", "mac", "/work/t3code", ""))).toEqual({
      kind: "match",
      project: root,
      sameRepository: true,
    });
    // Without that folder on the target, the repository's first project is still the match.
    expect(target([root], at("mine", "mac", "/work/t3code", "/apps/web"))).toEqual({
      kind: "match",
      project: root,
      sameRepository: true,
    });
  });
});

describe("resolveDraftProjectSelection", () => {
  const projects = [makeProject("t3code"), makeProject("t3code-2")];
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
      resolveDraftProjectSelection("environment:t3code-2", projects, [makeScope(projects)], {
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
