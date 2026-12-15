import { ISSUE_LIST_MAX_EXCLUDED_PROJECTS, type EnvironmentId } from "@t3tools/contracts";
import { mSource, msg } from "gt-react";

import { type MessageResolver } from "../../i18n/messages";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import type { IssueListPreferences } from "../issue/issueListPreferences";
import type { PullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";

export function resolvePrimaryPullRequestProjectMember(
  group: SidebarProjectSnapshot,
  capableEnvironmentIds?: ReadonlySet<EnvironmentId>,
): SidebarProjectGroupMember | null {
  const isCapable = (member: SidebarProjectGroupMember) =>
    !member.isScratch &&
    (capableEnvironmentIds === undefined || capableEnvironmentIds.has(member.environmentId));

  return (
    group.memberProjects.find(
      (member) =>
        isCapable(member) && member.environmentId === group.environmentId && member.id === group.id,
    ) ??
    group.memberProjects.find(isCapable) ??
    null
  );
}

export function groupSupportsIssues(
  group: SidebarProjectSnapshot,
  issueCapableEnvironmentIds: ReadonlySet<EnvironmentId>,
): boolean {
  return group.memberProjects.some((member) =>
    issueCapableEnvironmentIds.has(member.environmentId),
  );
}

export function buildSidebarPullRequestsSearch(input: {
  readonly base: PullRequestListPreferences;
  readonly targetGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly capableEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly clearWhenUnscoped?: boolean;
}): PullRequestListPreferences {
  if (input.targetGroups.length === 1) {
    const member = resolvePrimaryPullRequestProjectMember(
      input.targetGroups[0]!,
      input.capableEnvironmentIds,
    );
    if (member !== null) {
      return {
        ...input.base,
        environmentId: member.environmentId,
        projectId: member.id,
      };
    }
    return input.base;
  }
  if (input.targetGroups.length === 0 && input.clearWhenUnscoped) {
    return {
      ...input.base,
      environmentId: undefined,
      projectId: undefined,
    };
  }
  return input.base;
}

export function buildSidebarIssuesSearch(input: {
  readonly base: IssueListPreferences;
  readonly targetGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly allCapableProjects: ReadonlyArray<Pick<Project, "environmentId" | "id">>;
  readonly clearWhenUnscoped?: boolean;
}): IssueListPreferences {
  if (input.targetGroups.length > 0) {
    const includedKeys = new Set(
      input.targetGroups.flatMap((group) =>
        group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
      ),
    );
    const hasIncludedCapableProject = input.allCapableProjects.some((project) =>
      includedKeys.has(`${project.environmentId}:${project.id}`),
    );
    if (!hasIncludedCapableProject) return input.base;

    const hideProjects = input.allCapableProjects
      .filter((project) => !includedKeys.has(`${project.environmentId}:${project.id}`))
      .map((project) => [project.environmentId, project.id] as const)
      .slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS);
    return {
      ...input.base,
      hideProjects: hideProjects.length > 0 ? hideProjects : undefined,
    };
  }
  if (input.targetGroups.length === 0 && input.clearWhenUnscoped) {
    return {
      ...input.base,
      hideProjects: undefined,
    };
  }
  return input.base;
}

export function resolveProjectScopeTriggerLabel(
  scopedProjectGroups: ReadonlyArray<Pick<SidebarProjectSnapshot, "displayName">>,
  resolve: MessageResolver = mSource,
): string {
  if (scopedProjectGroups.length === 0) return resolve(msg("All projects"));
  if (scopedProjectGroups.length === 1) return scopedProjectGroups[0]!.displayName;
  return resolve(
    msg`${{ project: scopedProjectGroups[0]!.displayName }} +${{ count: scopedProjectGroups.length - 1 }}`,
  );
}
