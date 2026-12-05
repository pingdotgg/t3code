import type { EnvironmentId } from "@l3tools/contracts";

import { environmentCatalog } from "../../connection/catalog";
import { unregisterAgentAwarenessPushCommand } from "../agent-awareness/pushUnregisterCommand";
import {
  connectPairingUrl as connectPairingUrlAtom,
  updateBearerConnection,
} from "../../connection/onboarding";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { useAtomCommand } from "../../state/use-atom-command";

export function useConnectionController() {
  const connectedEnvironments = useWorkspaceEnvironments();
  const connectPairingUrlMutation = useAtomCommand(connectPairingUrlAtom, {
    reportFailure: false,
  });
  const updateBearer = useAtomCommand(updateBearerConnection, { reportFailure: false });
  const removeEnvironmentMutation = useAtomCommand(environmentCatalog.remove, "environment remove");
  const setEnvironmentEnabledMutation = useAtomCommand(
    environmentCatalog.setEnabled,
    "environment toggle",
  );
  const unregisterPush = useAtomCommand(unregisterAgentAwarenessPushCommand, {
    reportFailure: false,
  });

  const connectPairingUrl = (pairingUrl: string, expectedEnvironmentId?: EnvironmentId) =>
    connectPairingUrlMutation({
      pairingUrl,
      ...(expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId }),
    });
  // Unreachable once removed or switched off, so it forgets this device first.
  const removeEnvironment = async (environmentId: EnvironmentId) => {
    await unregisterPush(environmentId);
    return removeEnvironmentMutation(environmentId);
  };
  const setEnvironmentEnabled = async (environmentId: EnvironmentId, enabled: boolean) => {
    if (!enabled) await unregisterPush(environmentId);
    return setEnvironmentEnabledMutation({ environmentId, enabled });
  };
  const updateEnvironment = (
    environmentId: EnvironmentId,
    updates: { readonly label: string; readonly displayUrl: string },
  ) =>
    updateBearer({
      environmentId,
      label: updates.label,
      httpBaseUrl: updates.displayUrl,
    });

  return {
    connectedEnvironments,
    connectPairingUrl,
    removeEnvironment,
    setEnvironmentEnabled,
    updateEnvironment,
  };
}
