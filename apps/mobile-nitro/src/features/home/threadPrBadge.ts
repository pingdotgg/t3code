import { useAtomValue } from "@effect/atom-react";
import { linkedIssueBadgeState } from "@t3tools/client-runtime/issue-presentation";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueState, ThreadIssueLink } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import { issues } from "../../state/forge.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { issueStatus } from "../issues/issuePresentation.ts";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestBadge,
} from "@t3tools/client-runtime/thread-pull-requests";

import { reconciledThreadPullRequests } from "../../state/pullRequestObservations.ts";
import { pullRequestStatus } from "../pull-requests/pullRequestPresentation.ts";

type BadgeThread = Pick<EnvironmentThreadShell, "environmentId" | "pullRequests">;

/**
 * A thread row's pull request badge from its linked pull requests, as apps/mobile's
 * presentThreadLinkedPullRequests labels it: the number, a stack's layer count, or `+N` linked.
 * Branch pull requests the server has not linked are not looked up.
 */
function presentThreadPrBadge(pullRequests: BadgeThread["pullRequests"]) {
  const link = resolveThreadCurrentPullRequestLink(pullRequests);
  const badge = resolveThreadPullRequestBadge(pullRequests);
  if (link === null || badge === null) return null;
  const linkedCount = badge.kind === "pull-request" && badge.others > 0 ? badge.others + 1 : null;
  const multiple = badge.kind === "stack" || linkedCount !== null;
  const state = multiple
    ? badge.state === "draft"
      ? "open"
      : badge.state
    : (link.snapshot?.state ?? null);
  const isDraft = multiple
    ? badge.state === "draft"
    : link.snapshot?.isDraft === true && state === "open";
  return {
    host: link.host,
    repository: link.repository,
    number: link.number,
    title: link.snapshot?.title ?? `#${link.number}`,
    state,
    isDraft,
    /** A stack or several linked pull requests open the thread's list, like apps/mobile's. */
    opensList: multiple,
    count: pullRequests?.length ?? 0,
    label:
      badge.kind === "stack"
        ? String(badge.layers)
        : linkedCount !== null
          ? `+${linkedCount}`
          : String(link.number),
    icon:
      badge.kind === "stack"
        ? "square.3.layers.3d"
        : state === null
          ? "arrow.triangle.pull"
          : pullRequestStatus({ state, isDraft }).icon,
  };
}

/**
 * The badge with any newer host answer this client holds laid over the saved links. It reads
 * those answers once: a row that must follow them while mounted also subscribes with
 * `useReconciledThreadPullRequests`.
 */
export function threadPrBadge(thread: BadgeThread) {
  return presentThreadPrBadge(
    reconciledThreadPullRequests(thread.environmentId, thread.pullRequests),
  );
}

const emptyIssueState = Atom.make<IssueState | null>(null);

export function useThreadIssueBadgeState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const supported = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.issues === true,
  );
  const aggregate = useMemo(
    () =>
      links?.length && supported
        ? Atom.make((get) =>
            linkedIssueBadgeState(
              links.map(
                ({ projectId, tracker, host, scope, key }) =>
                  selectEnvironmentQueryData(
                    get(
                      issues.detail({
                        environmentId,
                        input: { projectId, tracker, host, scope, key },
                      }),
                    ),
                  )?.state,
              ),
            ),
          )
        : emptyIssueState,
    [environmentId, links, supported],
  );
  return useAtomValue(aggregate);
}

export function threadIssueBadgeIcon(link: ThreadIssueLink, state: IssueState | null) {
  if (link.tracker === "jira" || link.tracker === "linear") {
    return `sourcecontrol.tracker-${link.tracker}`;
  }
  return state === null ? "git.issue" : issueStatus(state).icon;
}
