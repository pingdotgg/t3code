import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";

import { useEnvironmentsWithScope } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";

/** What the Settings filter selects, as the environments or checkouts a server setting is saved to. */
export function useScopedSettingsTargets() {
  const filter = useSettingsEnvironmentFilter();
  const { selectedTargets, projectGroups, selectedProjectKey } = filter;
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  return {
    ...filter,
    selectedProject,
    projectSelected,
    targets,
    writableEnvironments,
    canWriteSettings:
      targets.length > 0 &&
      targets.every((target) => writableEnvironments.has(target.environment.environmentId)),
  };
}
