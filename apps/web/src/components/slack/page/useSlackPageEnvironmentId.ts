import type { EnvironmentId } from "@t3tools/contracts";

import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";

export function useSlackPageEnvironmentId(): EnvironmentId | null {
  const primary = usePrimaryEnvironmentId();
  const connected = useConnectedEnvironmentIds();
  return primary ?? connected[0] ?? null;
}
