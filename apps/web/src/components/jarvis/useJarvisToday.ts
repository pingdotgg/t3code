import type { EnvironmentId } from "@t3tools/contracts";

import { jarvisTodayAtomFamily } from "../../rpc/jarvis";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";

export function useJarvisToday(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : jarvisTodayAtomFamily({ environmentId, input: {} }),
  );
}

export function useJarvisEnabled(): boolean {
  const { data } = useJarvisToday(usePrimaryEnvironmentId());
  return data !== null && data.status.availability !== "disabled";
}
