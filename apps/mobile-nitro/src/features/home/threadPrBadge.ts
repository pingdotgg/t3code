import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestBadge,
} from "@t3tools/client-runtime/thread-pull-requests";

import { pullRequestStatus } from "../pull-requests/pullRequestPresentation.ts";

/**
 * A thread row's pull request badge from its linked pull requests, as apps/mobile's
 * presentThreadLinkedPullRequests labels it: the number, a stack's layer count, or `+N` linked.
 * Branch pull requests the server has not linked are not looked up.
 */
export function threadPrBadge(thread: Pick<EnvironmentThreadShell, "pullRequests">) {
  const link = resolveThreadCurrentPullRequestLink(thread.pullRequests);
  const badge = resolveThreadPullRequestBadge(thread.pullRequests);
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
