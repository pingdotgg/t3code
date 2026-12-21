import {
  machineScopedProjectKey,
  parseMachineScopedProjectKey,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts";

import type { SidebarProjectGroupMember, SidebarProjectSnapshot } from "./sidebarProjectGrouping";

export function logicalSidebarProjectKey(key: string): string {
  return parseMachineScopedProjectKey(key)?.projectKey ?? key;
}

export function toggleSidebarProjectScope(
  keys: readonly string[],
  group: SidebarProjectSnapshot,
  environmentId?: EnvironmentId,
  visibleEnvironmentIds?: ReadonlySet<EnvironmentId>,
): string[] {
  const otherProjects = keys.filter((key) => logicalSidebarProjectKey(key) !== group.projectKey);
  if (environmentId === undefined) {
    return otherProjects.length === keys.length ? [...keys, group.projectKey] : otherProjects;
  }
  const machineKey = machineScopedProjectKey(group.projectKey, environmentId);
  if (keys.includes(group.projectKey)) {
    const remainingMachines = new Set(
      group.memberProjects
        .filter(
          (member) =>
            member.archivedAt == null &&
            member.environmentId !== environmentId &&
            (visibleEnvironmentIds === undefined ||
              visibleEnvironmentIds.has(member.environmentId)),
        )
        .map((member) => machineScopedProjectKey(group.projectKey, member.environmentId)),
    );
    return [...otherProjects, ...remainingMachines];
  }
  return keys.includes(machineKey)
    ? keys.filter((key) => key !== machineKey)
    : [...keys, machineKey];
}

export function activeMachineProject(
  group: SidebarProjectSnapshot,
  members: readonly SidebarProjectGroupMember[],
) {
  return (
    members.find(
      (member) =>
        member.archivedAt == null &&
        member.environmentId === group.environmentId &&
        member.id === group.id,
    ) ?? members.find((member) => member.archivedAt == null)
  );
}

/**
 * The snapshots a persisted scope selects. A machine-qualified key
 * yields a snapshot holding only that machine's members, so thread filtering,
 * search and folder scoping stay on that machine.
 */
export function resolveScopedProjectGroups(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly resolveEnvironmentLabel?: (environmentId: EnvironmentId) => string | null;
}): SidebarProjectSnapshot[] {
  const keys = new Set(input.keys);
  return input.groups.flatMap((group) => {
    if (keys.has(group.projectKey)) return [group];
    return [...keys].flatMap((key) => {
      const scope = parseMachineScopedProjectKey(key);
      if (scope?.projectKey !== group.projectKey) return [];
      const { environmentId } = scope;
      const memberProjects = group.memberProjects.filter(
        (member) => member.environmentId === environmentId,
      );
      const representative = activeMachineProject(group, memberProjects);
      if (!representative) return [];
      const environmentLabel = input.resolveEnvironmentLabel?.(environmentId) ?? null;
      return [
        {
          ...group,
          ...representative,
          projectKey: key,
          displayName: environmentLabel
            ? `${group.displayName} · ${environmentLabel}`
            : group.displayName,
          groupedProjectCount: memberProjects.length,
          environmentPresence:
            environmentId === input.primaryEnvironmentId ? "local-only" : "remote-only",
          memberProjects,
          memberProjectRefs: group.memberProjectRefs.filter(
            (projectRef) => projectRef.environmentId === environmentId,
          ),
          remoteEnvironmentLabels: environmentLabel ? [environmentLabel] : [],
          pinned: memberProjects.some((member) => member.pinnedAt != null),
          archived: false,
        } satisfies SidebarProjectSnapshot,
      ];
    });
  });
}
