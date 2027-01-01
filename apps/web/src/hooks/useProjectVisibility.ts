import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useEnvironments } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

/** Which environments show a project. Each one stores its own answer. */
export function useProjectVisibility() {
  const { environments } = useEnvironments();
  const writableIds = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const byId = new Map(environments.map((entry) => [entry.environmentId, entry]));

  const canSetProjectVisibility = (environmentId: EnvironmentId) => {
    const entry = byId.get(environmentId);
    return (
      entry?.connection.phase === "connected" &&
      entry.serverConfig?.environment.capabilities.projectVisibility === true &&
      writableIds.has(environmentId)
    );
  };
  const setProjectVisible = async (
    environmentId: EnvironmentId,
    keys: readonly string[],
    visible: boolean,
  ): Promise<boolean> => {
    const result = await save({
      environmentId,
      input: { patch: { setProjectHidden: { keys, hidden: !visible } } },
    });
    return result._tag === "Success";
  };
  return { environments, canSetProjectVisibility, setProjectVisible };
}
