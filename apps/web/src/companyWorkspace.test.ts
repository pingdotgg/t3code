import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { isCompanyGroup, resolveCompanyHierarchy } from "./companyWorkspace";
import type { SidebarProjectSnapshot } from "./sidebarProjectGrouping";

const ENV = EnvironmentId.make("env-1");

function makeGroup(
  id: string,
  overrides: Partial<SidebarProjectSnapshot> = {},
): SidebarProjectSnapshot {
  const projectId = ProjectId.make(id);
  const member = {
    id: projectId,
    environmentId: ENV,
    title: id,
    workspaceRoot: `/work/${id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    physicalProjectKey: `${ENV}:${projectId}`,
    environmentLabel: null,
    isCompany: overrides.isCompany ?? false,
    companyProjectId: overrides.companyProjectId ?? null,
    codebaseProjectId: overrides.codebaseProjectId ?? null,
  };
  return {
    ...member,
    projectKey: `key:${id}`,
    displayName: overrides.displayName ?? id,
    groupedProjectCount: 1,
    environmentPresence: "local-only",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    memberProjects: [member],
    memberProjectRefs: [{ environmentId: ENV, projectId }],
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
    ...overrides,
  };
}

describe("resolveCompanyHierarchy", () => {
  it("groups a company with its linked codebase and child projects, leaving standalone projects separate", () => {
    const struvia = makeGroup("struvia", {
      displayName: "Struvia",
      isCompany: true,
      codebaseProjectId: ProjectId.make("struvia-app"),
    });
    const codebase = makeGroup("struvia-app", {
      displayName: "struvia-app",
      companyProjectId: ProjectId.make("struvia"),
    });
    const launch = makeGroup("q3-launch", {
      displayName: "Q3 Launch",
      companyProjectId: ProjectId.make("struvia"),
    });
    const standalone = makeGroup("side-project", {
      displayName: "Side Project",
    });

    const hierarchy = resolveCompanyHierarchy([struvia, codebase, launch, standalone]);

    expect(isCompanyGroup(struvia)).toBe(true);
    expect(isCompanyGroup(standalone)).toBe(false);
    expect(hierarchy.companies).toHaveLength(1);
    const entry = hierarchy.companies[0]!;
    expect(entry.company.projectKey).toBe("key:struvia");
    expect(entry.codebase?.projectKey).toBe("key:struvia-app");
    expect(entry.projects.map((p) => p.projectKey)).toEqual(["key:q3-launch"]);
    expect([...entry.allProjectKeys]).toEqual(["key:struvia", "key:struvia-app", "key:q3-launch"]);
    expect(hierarchy.ownerByProjectKey.get("key:struvia-app")).toBe(entry);
    expect(hierarchy.ownerByProjectKey.get("key:q3-launch")).toBe(entry);
    expect(hierarchy.standaloneProjects.map((p) => p.projectKey)).toEqual(["key:side-project"]);
  });

  it("handles a company whose linked codebase does not have companyProjectId set", () => {
    const struvia = makeGroup("struvia", {
      isCompany: true,
      codebaseProjectId: ProjectId.make("repo"),
    });
    const repo = makeGroup("repo");

    const hierarchy = resolveCompanyHierarchy([struvia, repo]);
    expect(hierarchy.companies[0]?.codebase?.projectKey).toBe("key:repo");
    expect(hierarchy.standaloneProjects).toEqual([]);
  });

  it("ignores archived companies and scratch projects", () => {
    const archivedCompany = makeGroup("old-co", { isCompany: true, archived: true });
    const scratch = makeGroup("scratch", { isScratch: true });
    const active = makeGroup("active-proj");

    const hierarchy = resolveCompanyHierarchy([archivedCompany, scratch, active]);
    expect(hierarchy.companies).toEqual([]);
    expect(hierarchy.standaloneProjects.map((p) => p.projectKey)).toEqual(["key:active-proj"]);
  });
});
