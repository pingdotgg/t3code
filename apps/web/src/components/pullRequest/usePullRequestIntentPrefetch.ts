import { isEnvironmentLinkConstrained } from "@t3tools/client-runtime/environment-link";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

import { pullRequestPanelReference } from "./usePullRequestDetail";

const INTENT_DELAY_MS = 150;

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
  const [target, setTarget] = useState<PullRequestIntentTarget | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // A removed row fires no leave event.
  const listed = target !== null && isListed(target);
  if (target !== null && !listed) setTarget(null);
  const reference =
    target === null || !listed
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
  return useStableCallback((next: PullRequestIntentTarget | null) => {
    clearTimeout(timer.current);
    if (next === null || isEnvironmentLinkConstrained(next.environmentId)) {
      setTarget(null);
      return;
    }
    timer.current = setTimeout(() => setTarget(next), INTENT_DELAY_MS);
  });
}
