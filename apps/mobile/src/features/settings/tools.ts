import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentWriteOutcome,
  environmentWriteFailure,
  matrixEnvironmentIds,
} from "@t3tools/client-runtime/environment-matrix";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { McpServerCommands } from "@t3tools/client-runtime/tools-settings";
import {
  buildToolRows,
  createToolsEnvironmentsAtom,
  type ToolsEnvironment,
  toolsEnvironmentsInScope,
  type ToolsProjectGroup,
} from "@t3tools/client-runtime/tools-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations, mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { queueSettingsSave } from "./useSettingsWriter";

const toolsEnvironmentsAtom = createToolsEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  failuresAtom: mcpFailuresByEnvironmentAtom,
  serverEnvironment,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

/** Every environment, whatever the Settings filter shows. */
export function useAllToolsEnvironments() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return useAtomValue(
    toolsEnvironmentsAtom(JSON.stringify(matrixEnvironmentIds(presentations, null))),
  );
}

/** One environment, whatever the filter shows; none while there is nothing to wait for. */
export function useToolsEnvironment(environmentId: EnvironmentId | null) {
  return useAtomValue(
    toolsEnvironmentsAtom(JSON.stringify(environmentId === null ? [] : [environmentId])),
  )[0];
}

/**
 * The environments and projects the Settings filter counts, and their servers as one list.
 * `everywhere` leaves the filter out, for a server just added past it.
 */
export function useTools(everywhere = false) {
  const { projectGroups, ...filter } = useSettingsEnvironmentFilter();
  const selectedIds = everywhere ? null : filter.selectedIds;
  const selectedProjectKey = everywhere ? null : filter.selectedProjectKey;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const all = useAtomValue(
    toolsEnvironmentsAtom(JSON.stringify(matrixEnvironmentIds(presentations, selectedIds))),
  );
  const groups: ToolsProjectGroup[] = projectGroups.map((group) => ({
    key: group.key,
    label: group.label,
    projects: group.members.map((member) => member.project),
  }));
  const project =
    selectedProjectKey === null
      ? null
      : (groups.find((group) => group.key === selectedProjectKey) ?? {
          key: selectedProjectKey,
          label: selectedProjectKey,
          projects: [],
        });
  const environments = toolsEnvironmentsInScope(all, project);
  return {
    environments,
    online: environments.filter((environment) => environment.online),
    rows: buildToolRows(environments, groups, project),
    projectSelected: project !== null,
  };
}

// A failure's cause can hold what was typed, so it's shown and not logged.
const quiet = { reportFailure: false, reportDefect: false } as const;

export const toolCommands = (environmentId: EnvironmentId): McpServerCommands => ({
  signOut: (input) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.mcpGatewaySignOut,
      { environmentId, input },
      quiet,
    ),
  save: (patch) =>
    queueSettingsSave(
      environmentId,
      () => patch,
      (next) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId, input: { patch: next } },
          quiet,
        ),
    ),
});

/**
 * Runs a write on each environment. What didn't save is named, with a retry for only those; `done`
 * runs once nothing is missing.
 */
export async function runToolWrite(
  environments: ReadonlyArray<ToolsEnvironment>,
  write: (
    environments: ReadonlyArray<ToolsEnvironment>,
  ) => Promise<EnvironmentWriteOutcome<ToolsEnvironment>>,
  done?: () => void,
): Promise<void> {
  const outcome = await write(environments);
  const m = await getMessages();
  const failure = environmentWriteFailure(outcome, m);
  if (failure === null) {
    done?.();
    return;
  }
  Dialog.alert(failure.title, failure.message, [
    { text: m(msg("Close")), style: "cancel" },
    {
      text: m(msg("Try again")),
      onPress: () =>
        void runToolWrite(
          outcome.failed.map(({ environment }) => environment),
          write,
          done,
        ),
    },
  ]);
}
