import type { EnvironmentId } from "@t3tools/contracts";
import {
  resolveScratchProjectScopeKey,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { mSource, msg } from "gt-react";

import {
  resolveSidebarProjectScopeKey,
  type SidebarProjectGroupMember,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import type { MessageResolver } from "../../i18n/messages";
import type { EnvironmentPresentation } from "../../state/environments";

export interface SettingsScopeSearch {
  project?: string | undefined;
  machine?: string | undefined;
  checkout?: string | undefined;
}

type ScopeTargets = {
  label: string;
  members: readonly SidebarProjectGroupMember[];
  environmentIds: readonly EnvironmentId[];
};

export type ResolvedSettingsScope = ScopeTargets &
  (
    | { kind: "all" }
    | { kind: "environment"; environmentId: EnvironmentId }
    | {
        kind: "project";
        group: SidebarProjectSnapshot;
        environmentId: EnvironmentId | null;
      }
    | {
        kind: "checkout";
        group: SidebarProjectSnapshot;
        checkout: SidebarProjectGroupMember;
        environmentId: EnvironmentId;
      }
    | {
        kind: "unavailable";
        reason: "project-required" | "project-missing" | "environment-missing" | "checkout-missing";
        message: string;
      }
  );

/** Stale IDs remain visible to the resolver so a removed target reads as unavailable, not as "all". */
export function validateSettingsScopeSearch(raw: Record<string, unknown>): SettingsScopeSearch {
  const stringValue = (value: unknown) =>
    typeof value === "string" && value.trim().length > 0 ? value : undefined;
  const project = stringValue(raw.project);
  const machine = stringValue(raw.machine);
  const checkout = stringValue(raw.checkout);
  return {
    // Keep invalid present keys as explicit undefined so they override raw parent search values
    // without forging keys that retainSettingsScope would mistake for an explicit scope reset.
    ...(project !== undefined || Object.hasOwn(raw, "project") ? { project } : {}),
    ...(machine !== undefined || Object.hasOwn(raw, "machine") ? { machine } : {}),
    ...(checkout !== undefined || Object.hasOwn(raw, "checkout") ? { checkout } : {}),
  };
}

/**
 * Links name one machine's scratch folder; they open the shared No project group. A page that
 * edits one machine at a time keeps the machine the link named.
 */
export function resolveSettingsProjectSearch(
  search: SettingsScopeSearch,
  groups: readonly SidebarProjectSnapshot[],
  settings: ProjectGroupingSettings,
  keepLinkedMachine: boolean,
): SettingsScopeSearch {
  const key = search.project ?? null;
  const project = resolveSidebarProjectScopeKey({ key, groups, settings });
  if (project === null || project === key) return search;
  const linked = groups
    .find((group) => group.projectKey === project)
    ?.memberProjects.find(
      (member) => resolveScratchProjectScopeKey(key, [member], settings) === project,
    );
  return keepLinkedMachine && search.machine === undefined && linked
    ? { ...search, project, machine: linked.environmentId }
    : { ...search, project };
}

/** An unavailable selection never broadens a subsequent write. */
export function resolveSettingsScope(
  search: SettingsScopeSearch,
  groups: readonly SidebarProjectSnapshot[],
  environments: readonly Pick<EnvironmentPresentation, "environmentId" | "label">[],
  resolve: MessageResolver = mSource,
): ResolvedSettingsScope {
  const unavailable = (
    reason: Extract<ResolvedSettingsScope, { kind: "unavailable" }>["reason"],
    message: string,
  ): ResolvedSettingsScope => ({
    kind: "unavailable",
    reason,
    label: resolve(msg("Unavailable selection")),
    message,
    members: [],
    environmentIds: [],
  });

  if (search.checkout && !search.project) {
    return unavailable(
      "project-required",
      resolve(msg("Select a project to choose one of its checkouts.")),
    );
  }

  const environment = environments.find((candidate) => candidate.environmentId === search.machine);
  if (search.machine && !environment) {
    return unavailable(
      "environment-missing",
      resolve(msg("This environment is no longer available.")),
    );
  }

  if (search.project) {
    const group = groups.find((candidate) => candidate.projectKey === search.project);
    if (!group)
      return unavailable("project-missing", resolve(msg("This project is no longer available.")));
    const members = group.memberProjects.filter(
      (member) =>
        (search.machine === undefined || member.environmentId === search.machine) &&
        (search.checkout === undefined || member.physicalProjectKey === search.checkout),
    );
    if (members.length === 0) {
      return unavailable(
        "checkout-missing",
        search.checkout
          ? resolve(
              msg("This checkout is no longer available in the selected project and environment."),
            )
          : resolve(msg("This project has no checkout on this environment.")),
      );
    }
    if (search.checkout) {
      const checkout = members[0]!;
      const checkoutEnvironment = environments.find(
        (candidate) => candidate.environmentId === checkout.environmentId,
      );
      if (!checkoutEnvironment) {
        return unavailable(
          "environment-missing",
          resolve(msg("This checkout's environment is no longer available.")),
        );
      }
      const sharesEnvironment = group.memberProjects.some(
        (member) =>
          member.environmentId === checkout.environmentId &&
          member.physicalProjectKey !== checkout.physicalProjectKey,
      );
      return {
        kind: "checkout",
        group,
        checkout,
        environmentId: checkout.environmentId,
        label: `${group.displayName} / ${checkoutEnvironment.label}${sharesEnvironment ? ` · ${checkout.workspaceRoot}` : ""}`,
        members,
        environmentIds: [checkout.environmentId],
      };
    }
    return {
      kind: "project",
      group,
      environmentId: environment?.environmentId ?? null,
      label: `${group.displayName} / ${environment?.label ?? resolve(msg("All checkouts"))}`,
      members,
      environmentIds: [...new Set(members.map((member) => member.environmentId))],
    };
  }
  if (environment) {
    return {
      kind: "environment",
      environmentId: environment.environmentId,
      label: environment.label,
      members: [],
      environmentIds: [environment.environmentId],
    };
  }
  return {
    kind: "all",
    label: resolve(msg("All environments")),
    members: [],
    environmentIds: environments.map((candidate) => candidate.environmentId),
  };
}
