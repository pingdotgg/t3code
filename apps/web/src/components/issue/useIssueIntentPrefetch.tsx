import type { IssueRef } from "@t3tools/contracts";
import { useImperativeHandle, useRef, type Ref } from "react";

import { useIntentTarget } from "~/hooks/useIntentTarget";
import { useStableCallback } from "~/hooks/useStableCallback";
import { issueEnvironment } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";

import type { IssueRowTarget } from "./IssueRow";

export function issuePanelReference(
  target: Omit<IssueRef, "host"> & { readonly host?: string | undefined },
): IssueRef {
  return {
    projectId: target.projectId,
    tracker: target.tracker,
    ...(target.host ? { host: target.host.toLowerCase() } : {}),
    scope: target.scope,
    key: target.key,
  };
}

type IntentTargetSetter = (target: IssueRowTarget | null) => void;

/** Like usePullRequestIntentPrefetch: the read lives in the returned element, not the list. */
export function useIssueIntentPrefetch(isListed: (target: IssueRowTarget) => boolean) {
  const setIntent = useRef<IntentTargetSetter | null>(null);
  const prefetch = useStableCallback((next: IssueRowTarget | null) => {
    setIntent.current?.(next);
  });
  return { prefetch, reads: <IssueIntentReads ref={setIntent} isListed={isListed} /> };
}

function IssueIntentReads({
  ref,
  isListed,
}: {
  ref: Ref<IntentTargetSetter>;
  isListed: (target: IssueRowTarget) => boolean;
}) {
  const [target, setIntent] = useIntentTarget(isListed);
  useImperativeHandle(ref, () => setIntent, [setIntent]);
  useEnvironmentQuery(
    target === null
      ? null
      : issueEnvironment.detail({
          environmentId: target.environmentId,
          input: issuePanelReference(target),
        }),
  );
  return null;
}
