import {
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestListEntry,
  PullRequestOperationError,
  type PullRequestRef,
  WS_METHODS,
} from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import { PULL_REQUESTS, pullRequestDetail, QUIET_ACTIVITY } from "../fixtures/PullRequests.ts";
import type { ServerContext } from "./Context.ts";

/** The pull requests the server's source control hosts report. */
export interface PullRequestsOptions {
  /** The list, newest first; `PULL_REQUESTS` unless set. */
  readonly entries?: ReadonlyArray<PullRequestListEntry>;
  /** Each pull request's detail by number; built from its list entry unless set. */
  readonly details?: Readonly<Record<number, PullRequestDetail>>;
  /** Each pull request's conversation by number; none unless set. */
  readonly activity?: Readonly<Record<number, PullRequestActivity>>;
}

/** The pull request list, its diff stats and refreshes, and each pull request's detail. */
export const install = (ctx: ServerContext, options: PullRequestsOptions = {}) => {
  const entries = options.entries ?? PULL_REQUESTS;
  const entryOf = (ref: PullRequestRef) =>
    entries.find((entry) => entry.repository === ref.repository && entry.number === ref.number);
  const unknown = (ref: PullRequestRef, what: string) => {
    ctx.miss(`${what} of unknown pull request ${ref.repository}#${ref.number}`);
    return Effect.fail(
      new PullRequestOperationError({
        operation: what,
        detail: `Pull request #${ref.number} was not found.`,
        reason: "not-found",
      }),
    );
  };

  const lists = answer(ctx.host, WS_METHODS.pullRequestsList, ({ query }) => {
    const q = query?.toLowerCase();
    return {
      viewers: { "github.com": "julius" },
      providers: [],
      entries: entries.filter(
        (entry) =>
          q === undefined ||
          `${entry.number} ${entry.title} ${entry.headBranch} ${entry.baseBranch}`
            .toLowerCase()
            .includes(q),
      ),
      errors: [],
      truncated: false,
      nextCursors: {},
    };
  });
  answer(ctx.host, WS_METHODS.pullRequestsListStats, ({ refs }) => ({
    stats: refs.flatMap((ref) => {
      const entry = entryOf(ref);
      return entry === undefined
        ? []
        : [
            {
              projectId: entry.projectId,
              host: entry.host,
              repository: entry.repository,
              number: entry.number,
              additions: entry.additions,
              deletions: entry.deletions,
            },
          ];
    }),
  }));
  const refreshes = subscription(ctx.host, WS_METHODS.pullRequestsSubscribeRefreshes);
  const detailReads = answer(ctx.host, WS_METHODS.pullRequestsDetail, (ref) => {
    const entry = entryOf(ref);
    if (entry === undefined) return unknown(ref, "detail");
    return options.details?.[entry.number] ?? pullRequestDetail(entry);
  });
  const activityReads = answer(ctx.host, WS_METHODS.pullRequestsActivity, (ref) =>
    entryOf(ref) === undefined
      ? unknown(ref, "activity")
      : (options.activity?.[ref.number] ?? QUIET_ACTIVITY),
  );
  answer(ctx.host, WS_METHODS.pullRequestsChecks, (ref) => {
    const entry = entryOf(ref);
    if (entry === undefined) return unknown(ref, "checks");
    const detail = options.details?.[entry.number] ?? pullRequestDetail(entry);
    return { state: detail.state, checks: detail.checks };
  });
  return { lists, refreshes, detailReads, activityReads };
};

export type FakePullRequests = ReturnType<typeof install>;
