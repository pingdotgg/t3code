import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSidebarProjectSnapshots,
  getSidebarProjectSettingsKey,
  type SidebarProjectGroupMember,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsProjectSearch, resolveSettingsScope } from "./settingsScope";

const laptopId = EnvironmentId.make("laptop");
const serverId = EnvironmentId.make("server");
const environments = [
  { environmentId: laptopId, label: "Laptop" },
  { environmentId: serverId, label: "Server" },
];

function member(id: string, environmentId: EnvironmentId): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "T3 Code",
    workspaceRoot: `/repos/${id}`,
    physicalProjectKey: `${environmentId}:/repos/${id}`,
    environmentLabel:
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
}

const first = member("first", laptopId);
const second = member("second", laptopId);
const third = member("third", serverId);
const other = member("other", serverId);

function group(
  projectKey: string,
  members: readonly SidebarProjectGroupMember[],
): SidebarProjectSnapshot {
  return {
    ...members[0]!,
    projectKey,
    displayName: projectKey,
    memberProjects: members,
    memberProjectRefs: members.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    groupedProjectCount: members.length,
    environmentPresence: "mixed",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  };
}

const groups = [group("t3code", [first, second, third]), group("other", [other])];

describe("settings scope resolution", () => {
  it("keeps all physical members in a project aggregate, including several on one environment", () => {
    expect(resolveSettingsScope({ project: "t3code" }, groups, environments)).toMatchObject({
      kind: "project",
      environmentId: null,
      members: [first, second, third],
      environmentIds: [laptopId, serverId],
    });
  });

  it("narrows a checkout target to exactly one member, deriving its environment when omitted", () => {
    expect(
      resolveSettingsScope(
        { project: "t3code", checkout: second.physicalProjectKey },
        groups,
        environments,
      ),
    ).toMatchObject({
      kind: "checkout",
      checkout: second,
      environmentId: laptopId,
      label: "t3code / Laptop · /repos/second",
      members: [second],
      environmentIds: [laptopId],
    });
  });

  it("opens the shared No project from either machine's link and keeps that machine", () => {
    const settings = {
      sidebarProjectGroupingMode: "repository",
      sidebarProjectGroupingOverrides: {},
    } as const;
    const scratch = [member("scratch", laptopId), member("scratch", serverId)].map((project) => ({
      ...project,
      title: "No project",
      isScratch: true as const,
    }));
    const scratchGroups = buildSidebarProjectSnapshots({
      projects: scratch,
      groupScratchProjects: true,
      settings,
      primaryEnvironmentId: laptopId,
      resolveEnvironmentLabel: () => null,
    });
    for (const project of scratch) {
      const link = {
        project: getSidebarProjectSettingsKey(scratchGroups[0]!, settings, scratch, {
          environmentId: project.environmentId,
          projectId: project.id,
        }),
      };
      const resolve = (keepLinkedMachine: boolean) =>
        resolveSettingsScope(
          resolveSettingsProjectSearch(link, scratchGroups, settings, keepLinkedMachine),
          scratchGroups,
          environments,
        );

      expect(resolve(false)).toMatchObject({
        kind: "project",
        environmentIds: [laptopId, serverId],
      });
      expect(resolve(true)).toMatchObject({
        environmentId: project.environmentId,
        environmentIds: [project.environmentId],
      });
    }
  });

  it.each([
    { project: "missing" },
    { machine: "removed" },
    { project: "t3code", checkout: "deleted" },
    { project: "other", machine: laptopId },
  ])("never widens an invalid or stale target: %j", (search) => {
    expect(resolveSettingsScope(search, groups, environments)).toMatchObject({
      kind: "unavailable",
      members: [],
      environmentIds: [],
    });
  });
});
