import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useServerConfigs } from "~/state/entities";

/** Whether rich answers are drawn for an environment: its server's Labs setting `openUiEnabled`. */
export function useOpenUiEnabled(environmentId: EnvironmentId | null): boolean {
  const serverConfigs = useServerConfigs();
  return (
    environmentId !== null && serverConfigs.get(environmentId)?.settings.openUiEnabled === true
  );
}
