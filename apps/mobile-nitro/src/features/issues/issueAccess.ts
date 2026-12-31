import { useAtomValue } from "@effect/atom-react";
import { issueWriteAccess } from "@t3tools/client-runtime/issue-presentation";
import type { ShownIssueDetail } from "@t3tools/client-runtime/state/issues";
import { noIssuePicks } from "@t3tools/client-runtime/issue-selection";
import {
  type IssueAssigneeCandidate,
  type IssueLabelCandidate,
  type IssueRef,
  IssueTrackerKind,
} from "@t3tools/contracts/issue";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { forgeEnvironmentsAtom, issues, mergedIssueLists } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";

/** Params that name one issue, which every issue screen takes. */
export type IssueParams = Omit<DetailRoutes["Issue"], "title" | "initialSummary">;

export function issueTarget(params: IssueParams) {
  const input: IssueRef = {
    projectId: params.projectId,
    tracker: IssueTrackerKind.make(params.tracker),
    ...(params.host ? { host: params.host } : {}),
    scope: params.scope,
    key: params.issueKey,
  };
  return { environmentId: params.environmentId, input };
}

/** The params without the title and list row, for the screens an issue opens. */
export function issueIdentity({
  title: _,
  initialSummary: _row,
  ...identity
}: DetailRoutes["Issue"]): IssueParams {
  return identity;
}

/** apps/mobile's issueParamsKey: one issue's identity, for keyed picks. */
export function issueParamsKey(params: IssueParams) {
  return [
    params.environmentId,
    params.projectId,
    (params.host ?? "").toLowerCase(),
    params.scope.toLowerCase(),
    params.issueKey,
  ].join("\u0000");
}

export function useIssueConnected(environmentId: IssueParams["environmentId"]) {
  return (
    useAtomValue(forgeEnvironmentsAtom).find(
      (environment) => environment.environmentId === environmentId,
    )?.connected === true
  );
}

/** What this device may do to the issue, and the first thing in the way when it may not. */
export function useIssueAccess(params: IssueParams, detail: ShownIssueDetail | null | undefined) {
  const m = useMessages();
  const connected = useIssueConnected(params.environmentId);
  const canWrite = useAtomValue(issues.update.permissionAtom(params.environmentId));
  if (!detail) return null;
  const access = issueWriteAccess(detail, connected && canWrite, m);
  return {
    ...access,
    blocked: connected
      ? canWrite
        ? access.blocked
        : m(msg("This device isn't allowed to change source control on this environment."))
      : m(msg("Reconnect to make changes.")),
  };
}

/** The list beside an issue shows its state, labels and comment count, and reads only when asked. */
export function refreshIssueLists(environmentId: IssueParams["environmentId"]) {
  mergedIssueLists.refreshEnvironment(appAtomRegistry, environmentId);
}

// Outside the pickers: a picker is gone before its write lands, and one reopened in between must
// build on those picks rather than on the issue as it was last read.
const IDLE_TTL_MS = 60_000;

export const issueLabelPicksFamily = Atom.family((_issueKey: string) =>
  Atom.make(noIssuePicks<IssueLabelCandidate>()).pipe(Atom.setIdleTTL(IDLE_TTL_MS)),
);

export const issueAssigneePicksFamily = Atom.family((_issueKey: string) =>
  Atom.make(noIssuePicks<IssueAssigneeCandidate>()).pipe(Atom.setIdleTTL(IDLE_TTL_MS)),
);
