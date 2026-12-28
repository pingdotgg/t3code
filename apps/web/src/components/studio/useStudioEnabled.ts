import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useConnectedEnvironmentIds } from "~/state/environments";
import { useServerConfigs } from "~/state/entities";

/** Whether Studio is on for an environment: its server's Labs setting `studioEnabled`. */
export function useStudioEnabled(environmentId: EnvironmentId | null): boolean {
  const serverConfigs = useServerConfigs();
  return (
    environmentId !== null && serverConfigs.get(environmentId)?.settings.studioEnabled === true
  );
}

/** Connected environments with Studio on, for entry points not tied to one thread. */
export function useStudioEnabledEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  const connectedIds = useConnectedEnvironmentIds();
  const serverConfigs = useServerConfigs();
  return connectedIds.filter(
    (environmentId) => serverConfigs.get(environmentId)?.settings.studioEnabled === true,
  );
}
