import type { EnvironmentId } from "@t3tools/contracts";

import { useEnvironmentQuery } from "~/state/query";
import { slackEnvironment } from "~/state/slack";

export function useSlackActivity(environmentId: EnvironmentId | null) {
  const query = useEnvironmentQuery(
    environmentId === null ? null : slackEnvironment.activity({ environmentId, input: {} }),
  );
  return { state: query.data, failed: query.error !== null, retry: query.refresh };
}
