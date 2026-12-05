import type { IssueRef } from "@t3tools/contracts";

import { useIntentTarget } from "~/hooks/useIntentTarget";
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
    ...(target.accountId !== undefined ? { accountId: target.accountId } : {}),
    scope: target.scope,
    key: target.key,
  };
}

export function useIssueIntentPrefetch(isListed: (target: IssueRowTarget) => boolean) {
  const [target, setIntent] = useIntentTarget(isListed);
  useEnvironmentQuery(
    target === null
      ? null
      : issueEnvironment.detail({
          environmentId: target.environmentId,
          input: issuePanelReference(target),
        }),
  );
  return setIntent;
}
