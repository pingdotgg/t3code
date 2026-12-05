import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { useIntentTarget } from "~/hooks/useIntentTarget";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

import { pullRequestPanelReference } from "./usePullRequestDetail";

interface PullRequestIntentTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

/**
 * Reads the detail and activity a row's panel will ask for once the pointer or focus rests on it,
 * so the click paints from them. Passing over rows asks the host nothing, and leaving a row stops
 * reading it.
 */
export function usePullRequestIntentPrefetch(
  isListed: (target: PullRequestIntentTarget) => boolean,
) {
  const [target, setIntent] = useIntentTarget(isListed);
  const reference =
    target === null
      ? null
      : pullRequestPanelReference({ ...target, host: target.host.toLowerCase() });
  useEnvironmentQuery(
    target === null || reference === null
      ? null
      : pullRequestEnvironment.detail({
          environmentId: target.environmentId,
          input: { ...reference, allowStale: false },
        }),
  );
  useEnvironmentQuery(
    target === null || reference === null
      ? null
      : pullRequestEnvironment.activity({ environmentId: target.environmentId, input: reference }),
  );
  return setIntent;
}
