import {
  type PullRequestListEntry,
  PullRequestUnavailableError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

/** The pull requests the server's source control hosts report. */
export interface PullRequestsOptions {
  /** The list, newest first; none unless set (see `fixtures/PullRequests.ts`). */
  readonly entries?: ReadonlyArray<PullRequestListEntry>;
}

/** The pull request list, searched by number, title or branch as the server searches it. */
export const install = (ctx: ServerContext, options: PullRequestsOptions = {}) => {
  const entries = options.entries ?? [];
  const lists = answer(ctx.host, WS_METHODS.pullRequestsList, ({ query }) => {
    const q = query?.toLowerCase();
    return {
      viewers: {},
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
  // The diff counts the list asks for after it shows, from the entries the host knows.
  answer(ctx.host, WS_METHODS.pullRequestsListStats, ({ refs }) => ({
    stats: refs.flatMap((ref) => {
      const entry = entries.find(
        (candidate) => candidate.repository === ref.repository && candidate.number === ref.number,
      );
      return entry === undefined
        ? []
        : [
            {
              projectId: ref.projectId,
              host: entry.host,
              repository: entry.repository,
              number: entry.number,
              additions: entry.additions ?? 0,
              deletions: entry.deletions ?? 0,
            },
          ];
    }),
  }));
  // A row's live status, read from the host as the list has the pull request.
  const summaries = answer(ctx.host, WS_METHODS.pullRequestsSummary, (ref) => {
    const entry = entries.find(
      (candidate) => candidate.repository === ref.repository && candidate.number === ref.number,
    );
    if (entry === undefined) {
      ctx.miss(`pull request summary of ${ref.repository}#${ref.number}`);
      return Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" }));
    }
    return {
      provider: entry.provider,
      projectId: ref.projectId,
      repository: entry.repository,
      number: entry.number,
      title: entry.title,
      url: entry.url,
      state: entry.state,
      isDraft: entry.isDraft,
      headBranch: entry.headBranch,
      baseBranch: entry.baseBranch,
      updatedAt: entry.updatedAt,
      author: entry.author,
    };
  });
  subscription(ctx.host, WS_METHODS.pullRequestsSubscribeRefreshes);
  return { lists, summaries };
};

export type FakePullRequests = ReturnType<typeof install>;
