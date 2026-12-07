import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { HomeProjectScope } from "../home/homeThreadList";
import { orderNewTaskProjectsByRecency } from "./newTaskProjectOrder";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

function makeProject(
  environmentId: EnvironmentId,
  id: string,
  updatedAt: string,
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/repo/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "worktree",
    scripts: [],
    createdAt: updatedAt,
    updatedAt,
  };
}

function makeScope(title: string, projects: readonly EnvironmentProject[]): HomeProjectScope {
  return {
    key: title,
    title,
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

function makeThread(
  environmentId: EnvironmentId,
  projectId: string,
  updatedAt: string,
): EnvironmentThreadShell {
  return {
    environmentId,
    projectId: ProjectId.make(projectId),
    createdAt: updatedAt,
    updatedAt,
    lastInteractionAt: updatedAt,
  } as unknown as EnvironmentThreadShell;
}

describe("orderNewTaskProjectsByRecency", () => {
  it("orders projects by most recently worked on thread in Halo", () => {
    const alpha = makeProject(envA, "alpha", "2026-12-01T00:00:00Z");
    const beta = makeProject(envA, "beta", "2026-12-05T00:00:00Z");
    const gamma = makeProject(envA, "gamma", "2026-12-02T00:00:00Z");

    const ordered = orderNewTaskProjectsByRecency({
      scopes: [makeScope("alpha", [alpha]), makeScope("beta", [beta]), makeScope("gamma", [gamma])],
      threads: [
        makeThread(envA, "alpha", "2026-12-06T12:00:00Z"),
        makeThread(envA, "gamma", "2026-12-06T18:00:00Z"),
      ],
      activeEnvironmentId: envA,
      connectedEnvironmentIds: new Set([envA]),
    });

    expect(ordered.map((item) => item.title)).toEqual(["gamma", "alpha", "beta"]);
  });

  it("filters projects to the selected environment", () => {
    const haloA = makeProject(envA, "halo", "2026-12-06T10:00:00Z");
    const onlyB = makeProject(envB, "radar", "2026-12-06T12:00:00Z");

    const orderedA = orderNewTaskProjectsByRecency({
      scopes: [makeScope("halo", [haloA]), makeScope("radar", [onlyB])],
      threads: [],
      activeEnvironmentId: envA,
      connectedEnvironmentIds: new Set([envA, envB]),
    });
    expect(orderedA.map((item) => item.title)).toEqual(["halo"]);

    const orderedB = orderNewTaskProjectsByRecency({
      scopes: [makeScope("halo", [haloA]), makeScope("radar", [onlyB])],
      threads: [],
      activeEnvironmentId: envB,
      connectedEnvironmentIds: new Set([envA, envB]),
    });
    expect(orderedB.map((item) => item.title)).toEqual(["radar"]);
  });
});
