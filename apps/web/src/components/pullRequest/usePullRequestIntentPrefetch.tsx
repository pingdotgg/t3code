import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useImperativeHandle, useRef, type Ref } from "react";

import { useIntentTarget } from "~/hooks/useIntentTarget";
import { useStableCallback } from "~/hooks/useStableCallback";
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

type IntentTargetSetter = (target: PullRequestIntentTarget | null) => void;

/**
 * Reads the detail and activity a row's panel will ask for once the pointer or focus rests on it,
 * so the click paints from them. Passing over rows asks the host nothing, and leaving a row stops
 * reading it. The reads live in the returned element, so a resting pointer re-renders that element
 * and not the list around it.
 */
export function usePullRequestIntentPrefetch(
  isListed: (target: PullRequestIntentTarget) => boolean,
) {
  const setIntent = useRef<IntentTargetSetter | null>(null);
  const prefetch = useStableCallback((next: PullRequestIntentTarget | null) => {
    setIntent.current?.(next);
  });
  return { prefetch, reads: <PullRequestIntentReads ref={setIntent} isListed={isListed} /> };
}

function PullRequestIntentReads({
  ref,
  isListed,
}: {
  ref: Ref<IntentTargetSetter>;
  isListed: (target: PullRequestIntentTarget) => boolean;
}) {
  const [target, setIntent] = useIntentTarget(isListed);
  useImperativeHandle(ref, () => setIntent, [setIntent]);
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
  return null;
}
