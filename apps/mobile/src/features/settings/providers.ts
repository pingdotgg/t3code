import { useAtomValue } from "@effect/atom-react";
import { createAcpAgentSearchAtom } from "@t3tools/client-runtime/acp-agents";
import { matrixEnvironmentIds } from "@t3tools/client-runtime/environment-matrix";
import {
  buildProviderRows,
  createProvidersEnvironmentsAtom,
  providersEnvironmentsInScope,
} from "@t3tools/client-runtime/providers-matrix";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

const providersEnvironmentsAtom = createProvidersEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersValueAtom: serverEnvironment.providersValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

export const acpAgentSearchAtom = createAcpAgentSearchAtom(serverEnvironment.searchAcpRegistry);

/** The environments and project the Settings filter counts, for settings that manage providers. */
export function useProvidersEnvironments() {
  const { selectedIds, selectedProjectKey, projectGroups } = useSettingsEnvironmentFilter();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const all = useAtomValue(
    providersEnvironmentsAtom(JSON.stringify(matrixEnvironmentIds(presentations, selectedIds))),
  );
  const environments = providersEnvironmentsInScope(all, projectGroups, selectedProjectKey);
  return {
    environments,
    projectGroups,
    selectedProjectKey,
    projectSelected: selectedProjectKey !== null,
  };
}

/** Those environments, and their provider accounts. */
export function useProviderAccounts() {
  const { environments, projectGroups, selectedProjectKey, projectSelected } =
    useProvidersEnvironments();
  return {
    environments,
    online: environments.filter((environment) => environment.online),
    rows: buildProviderRows(environments, projectGroups, selectedProjectKey),
    projectSelected,
  };
}
