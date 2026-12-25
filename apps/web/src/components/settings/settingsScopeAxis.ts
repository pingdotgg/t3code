import { fileDisplayName } from "@t3tools/shared/path";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { ResolvedSettingsScope, SettingsScopeSearch } from "./settingsScope";

type ScopeCheckout = SidebarProjectSnapshot["memberProjects"][number];
type ScopeEnvironment = Pick<EnvironmentPresentation, "environmentId" | "label" | "displayUrl">;

export function settingsScopeEnvironmentAddress(environment: ScopeEnvironment) {
  if (!environment.displayUrl) return environment.environmentId;
  try {
    return new URL(environment.displayUrl).host || environment.displayUrl;
  } catch {
    return environment.displayUrl;
  }
}

export function settingsScopeEnvironmentLabels(
  environment: ScopeEnvironment,
  environments: readonly ScopeEnvironment[],
) {
  const duplicates = environments.filter(
    (other) =>
      other.environmentId !== environment.environmentId && other.label === environment.label,
  );
  const address = settingsScopeEnvironmentAddress(environment);
  const secondary = duplicates.some((other) => other.displayUrl === environment.displayUrl)
    ? environment.environmentId
    : duplicates.some((other) => settingsScopeEnvironmentAddress(other) === address)
      ? environment.displayUrl || environment.environmentId
      : address;
  return {
    primary: environment.label,
    secondary: duplicates.length ? secondary : "",
  };
}

export function settingsScopeEnvironmentLabel(
  environment: ScopeEnvironment,
  environments: readonly ScopeEnvironment[],
) {
  const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
  return secondary ? `${primary} · ${secondary}` : primary;
}

export function countProjectDisplayNames(
  groups: readonly Pick<SidebarProjectSnapshot, "displayName">[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const group of groups) {
    counts.set(group.displayName, (counts.get(group.displayName) ?? 0) + 1);
  }
  return counts;
}

export function settingsScopeProjectMachines(
  group: SidebarProjectSnapshot,
  environments: readonly ScopeEnvironment[],
  includeAddresses = false,
) {
  const machines = group.memberProjects.map((member) => {
    const environment = environments.find((entry) => entry.environmentId === member.environmentId);
    if (!environment) return member.environmentLabel ?? member.environmentId;
    const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
    const address =
      secondary || (includeAddresses ? settingsScopeEnvironmentAddress(environment) : "");
    return includeAddresses || address ? `${primary} · ${address}` : primary;
  });
  return Array.from(new Set(machines));
}

export const ALL_ENVIRONMENTS_VALUE = "all";
export const ALL_PROJECTS_VALUE = "all";
export const ALL_CHECKOUTS_VALUE = "all";

export function environmentAxisValue(
  search: SettingsScopeSearch,
  resolvedEnvironmentId?: string | null,
): string {
  return search.machine ?? resolvedEnvironmentId ?? ALL_ENVIRONMENTS_VALUE;
}

export function projectAxisValue(search: SettingsScopeSearch): string {
  return search.project ?? ALL_PROJECTS_VALUE;
}

export function projectScopeMenuGroups(
  groups: readonly SidebarProjectSnapshot[],
  search: Pick<SettingsScopeSearch, "machine">,
) {
  const { machine } = search;
  if (machine === undefined) return groups;
  return groups.filter((group) =>
    group.memberProjects.some((member) => member.environmentId === machine),
  );
}

export function selectEnvironmentAxis(
  search: SettingsScopeSearch,
  value: string,
): SettingsScopeSearch {
  const next: SettingsScopeSearch = {};
  if (search.project) next.project = search.project;
  if (value !== ALL_ENVIRONMENTS_VALUE) next.machine = value;
  return next;
}

export function selectProjectAxis(search: SettingsScopeSearch, value: string): SettingsScopeSearch {
  const next: SettingsScopeSearch = {};
  if (value !== ALL_PROJECTS_VALUE) next.project = value;
  if (search.machine) next.machine = search.machine;
  return next;
}

/** Settings keep a picked project across pages, so on its Projects page, Projects leads back to the list. */
export function projectListScope(
  pathname: string,
  search: SettingsScopeSearch,
): SettingsScopeSearch | null {
  if (pathname.replace(/\/+$/, "") !== "/settings/projects" || !search.project) return null;
  return selectProjectAxis(search, ALL_PROJECTS_VALUE);
}

/** Empty unless the selection spans several checkouts of one environment, which only this axis can split. */
export function settingsScopeCheckoutChoices(
  group: SidebarProjectSnapshot,
  search: Pick<SettingsScopeSearch, "machine" | "checkout">,
): readonly ScopeCheckout[] {
  const selected = group.memberProjects.find(
    (member) => member.physicalProjectKey === search.checkout,
  );
  const environmentId = search.machine ?? selected?.environmentId;
  const members =
    environmentId === undefined
      ? group.memberProjects
      : group.memberProjects.filter((member) => member.environmentId === environmentId);
  return members.length > 1 &&
    members.every((member) => member.environmentId === members[0]!.environmentId)
    ? members
    : [];
}

export function selectCheckoutAxis(
  search: SettingsScopeSearch,
  checkout: ScopeCheckout | null,
): SettingsScopeSearch {
  const { checkout: _previous, ...rest } = search;
  return checkout
    ? { ...rest, machine: checkout.environmentId, checkout: checkout.physicalProjectKey }
    : rest;
}

/** Repeated folder names fall back to the full path so the closed menu still identifies the checkout. */
export function settingsScopeCheckoutLabel(
  checkout: ScopeCheckout,
  checkouts: readonly ScopeCheckout[],
) {
  const name = fileDisplayName(checkout.workspaceRoot);
  return checkouts.filter((other) => fileDisplayName(other.workspaceRoot) === name).length > 1
    ? checkout.workspaceRoot
    : name;
}

export function selectSingleEnvironmentScope(
  search: SettingsScopeSearch,
  scope: ResolvedSettingsScope,
  environments: readonly {
    readonly environmentId: EnvironmentPresentation["environmentId"];
    readonly connection: Pick<EnvironmentPresentation["connection"], "phase">;
  }[],
  primaryEnvironmentId: string | null,
): SettingsScopeSearch {
  if (search.machine || scope.kind === "unavailable") return search;
  const selectedIds = new Set(scope.environmentIds);
  const candidates = environments.filter((environment) =>
    selectedIds.has(environment.environmentId),
  );
  const selected =
    candidates.find((environment) => environment.environmentId === primaryEnvironmentId) ??
    candidates.find((environment) => environment.connection.phase === "connected") ??
    candidates[0];
  return selected ? { ...search, machine: selected.environmentId } : search;
}
