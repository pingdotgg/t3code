import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";

import { useExtensionVisibility } from "~/extensions/ExtensionHostProvider";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { orgBotAccess, visibleCommsTabs } from "./comms.logic";

/** The relay status and the Comms tabs it allows, for the server that talks to the relay. */
export function useCommsTabs(environmentId: EnvironmentId | null) {
  const messages = useMessages();
  const { environments } = useEnvironments();
  const botsEnabled =
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.settings.botsEnabled === true;
  const query = useEnvironmentQuery(
    environmentId === null ? null : teamRelayEnvironment.status({ environmentId, input: {} }),
    messages,
  );
  const status = query.data;
  const { fleetTools, approvals } = orgBotAccess(
    useExtensionVisibility(),
    status?.identity?.orgRole ?? null,
  );
  return {
    status,
    /** The relay answered, or the status call failed; either way the role won't arrive. */
    statusSettled: status !== null || query.error !== null,
    tabs:
      environmentId === null
        ? []
        : visibleCommsTabs({ botsEnabled: botsEnabled && fleetTools, status }),
    /** Bots' Fleet tools may be shown. */
    fleetTools,
    /** The person may approve team bots. */
    botApprovals: approvals,
  };
}
