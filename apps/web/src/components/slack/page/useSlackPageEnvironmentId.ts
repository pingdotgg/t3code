import type { EnvironmentId } from "@t3tools/contracts";

import { useServerConfigs } from "~/state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";

import { slackEnvironmentChoice } from "./slackPage.logic";

export function useSlackPageEnvironmentId(): EnvironmentId | null {
  const primary = usePrimaryEnvironmentId();
  const connected = useConnectedEnvironmentIds();
  const configs = useServerConfigs();
  return slackEnvironmentChoice(
    primary,
    connected.map((environmentId) => ({
      environmentId,
      slackGateway: configs.get(environmentId)?.environment.capabilities.slackGateway,
    })),
  );
}
