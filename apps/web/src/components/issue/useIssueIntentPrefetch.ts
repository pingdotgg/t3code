import { useAtomMount } from "@effect/atom-react";
import type { IssueRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useIntentTarget } from "~/hooks/useIntentTarget";
import { issueEnvironment } from "~/state/issues";

import type { IssueRowTarget } from "./IssueRow";

const EMPTY_PREFETCH_ATOM = Atom.make(undefined);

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

export function useIssueIntentPrefetch(isListed: (target: IssueRowTarget) => boolean) {
  const [target, setIntent] = useIntentTarget(isListed);
  useAtomMount(
    // Plane shares a small per-key request budget. Save detail reads for explicit opens.
    target === null || target.tracker === "plane"
      ? EMPTY_PREFETCH_ATOM
      : issueEnvironment.detail({
          environmentId: target.environmentId,
          input: issuePanelReference(target),
        }),
  );
  return setIntent;
}
