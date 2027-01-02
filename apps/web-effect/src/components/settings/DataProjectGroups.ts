import {
  derivePhysicalProjectKey,
  deriveLogicalProjectKeyFromSettings,
  deriveProjectGroupLabel,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { SCRATCH_PROJECT_TITLE } from "@t3tools/client-runtime/state/scratch-project-title";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";

import { currentLocale, messagesFor } from "../../i18n/messages.ts";
import { type ProjectItem, projectRefOf } from "../../model.ts";
import type { DataProject } from "../../services/SettingsDataApi.ts";

// apps/web's useSettingsProjectGroups: the settings data's projects folded into the sidebar's
// project groups (by default one per repository), with the client-runtime grouping the sidebar
// uses. Repository identity and machine come from App's project list, matched by environment and id.

export interface DataProjectMember extends DataProject {
  readonly environmentLabel: string | null;
  readonly physicalProjectKey: string;
}

export interface DataProjectGroup {
  readonly projectKey: string;
  readonly displayName: string;
  readonly representative: DataProjectMember;
  readonly members: ReadonlyArray<DataProjectMember>;
  readonly pinned: boolean;
  readonly archived: boolean;
}

export const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, Marked> = {
  repository: msg({ context: "sidebar project grouping mode" })`Group by repository`,
  repository_path: msg({ context: "sidebar project grouping mode" })`Group by repository path`,
  separate: msg({ context: "sidebar project grouping mode" })`Keep separate`,
};

export function withProjectGroupingOverride(
  overrides: Readonly<Record<string, SidebarProjectGroupingMode>>,
  overrideKey: string,
  selection: SidebarProjectGroupingMode | "inherit",
): Record<string, SidebarProjectGroupingMode> {
  const next = { ...overrides };
  if (selection === "inherit") delete next[overrideKey];
  else next[overrideKey] = selection;
  return next;
}

export function buildDataProjectGroups(input: {
  readonly projects: ReadonlyArray<DataProject>;
  readonly items: ReadonlyArray<ProjectItem>;
  readonly settings: ProjectGroupingSettings;
  /** The environment preferred for a group's representative, and labelled by default. */
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly defaultEnvironmentLabel: string | null;
}): ReadonlyArray<DataProjectGroup> {
  const items = new Map(input.items.map((item) => [projectKey(projectRefOf(item)), item]));
  const groups = new Map<string, Array<{ member: DataProjectMember; item: ProjectItem | null }>>();
  for (const project of input.projects) {
    const item = items.get(projectKey(projectRefOf(project))) ?? null;
    const environmentId = project.environmentId;
    const groupable = {
      environmentId,
      id: project.id,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: item?.repositoryIdentity ?? null,
    };
    const member: DataProjectMember = {
      ...project,
      environmentLabel:
        item?.environmentLabel ??
        (environmentId === input.defaultEnvironmentId ? input.defaultEnvironmentLabel : null),
      physicalProjectKey: derivePhysicalProjectKey(groupable),
    };
    const key = deriveLogicalProjectKeyFromSettings(groupable, input.settings);
    const entries = groups.get(key);
    if (entries === undefined) groups.set(key, [{ member, item }]);
    else entries.push({ member, item });
  }
  return Array.from(groups, ([projectKey, entries]): DataProjectGroup => {
    const asGroupable = ({ member, item }: (typeof entries)[number]) => ({
      member,
      title: member.title,
      hasCustomTitle: item?.hasCustomTitle ?? false,
      workspaceRoot: member.workspaceRoot,
      repositoryIdentity: item?.repositoryIdentity ?? null,
    });
    const groupable = entries.map(asGroupable);
    // An archived checkout leads the group only when every member is archived.
    const open = groupable.filter(({ member }) => !member.archived);
    const candidates = open.length > 0 ? open : groupable;
    const representative =
      selectGroupDefaultProject(
        candidates.filter(({ member }) => member.environmentId === input.defaultEnvironmentId),
      ) ?? selectGroupDefaultProject(candidates)!;
    const members = entries.map(({ member }) => member);
    return {
      projectKey,
      // A lone project keeps its own title, as client-runtime's buildProjectGroups names it.
      // The server's English scratch title, as after a reset to the default name, shows translated.
      displayName:
        representative.title === SCRATCH_PROJECT_TITLE
          ? messagesFor(currentLocale())(msg("No project"))
          : groupable.length > 1
            ? deriveProjectGroupLabel({ groupKey: projectKey, representative, members: groupable })
            : representative.title,
      representative: representative.member,
      members,
      pinned: members.some((member) => member.pinned),
      archived: members.every((member) => member.archived),
    };
  }).sort((a, b) => a.displayName.localeCompare(b.displayName));
}
