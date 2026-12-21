import { useAtomMount } from "@effect/atom-react";
import type { EnvironmentId, PullRequestRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useIntentTarget } from "~/hooks/useIntentTarget";
import { pullRequestEnvironment } from "~/state/pullRequests";

import { pullRequestPanelReference } from "./usePullRequestDetail";

const EMPTY_PREFETCH_ATOM = Atom.make(undefined);

interface PullRequestIntentTarget extends PullRequestRef {
  readonly environmentId: EnvironmentId;
  readonly host: string;
}

/**
 * Reads the detail a row's panel will ask for once the pointer or focus rests on it, so the click
 * paints from it without eagerly fetching full activity payloads on row hover.
 */
export function usePullRequestIntentPrefetch(
  isListed: (target: PullRequestIntentTarget) => boolean,
) {
  const [target, setIntent] = useIntentTarget(isListed);
  const reference =
    target === null
      ? null
      : pullRequestPanelReference({ ...target, host: target.host.toLowerCase() });
  useAtomMount(
    target === null || reference === null
      ? EMPTY_PREFETCH_ATOM
      : pullRequestEnvironment.detail({
          environmentId: target.environmentId,
          input: { ...reference, allowStale: false },
        }),
  );
  return setIntent;
}
