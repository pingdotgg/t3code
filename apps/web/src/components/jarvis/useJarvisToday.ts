import type { EnvironmentId } from "@t3tools/contracts";

import { jarvisTodayAtomFamily } from "../../rpc/jarvis";
import { useEnvironmentQuery } from "../../state/query";

export function useJarvisToday(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : jarvisTodayAtomFamily({ environmentId, input: {} }),
  );
}
