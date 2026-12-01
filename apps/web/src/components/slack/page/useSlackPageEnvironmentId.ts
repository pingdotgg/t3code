import type { EnvironmentId } from "@t3tools/contracts";

import { useServerConfigs } from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "~/state/environments";

import { slackEnvironmentChoice } from "./slackPage.logic";

export function useSlackPageEnvironment() {
  const primary = usePrimaryEnvironmentId();
  const identities = useEnvironmentIdentities();
  const connected = useConnectedEnvironmentIds();
  const configs = useServerConfigs();
  return slackEnvironmentChoice(
    primary,
    identities.map(({ environmentId }) => ({
      environmentId,
      connected: connected.includes(environmentId),
      slackGateway: configs.get(environmentId)?.environment.capabilities.slackGateway,
    })),
  );
}

export function useSlackPageEnvironmentId(): EnvironmentId | null {
  return useSlackPageEnvironment().environmentId;
}
