import { type PullRequestListEntry, WS_METHODS } from "@t3tools/contracts";
import { answer } from "@t3tools/client-runtime/testkit/Wire";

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
  return { lists };
};

export type FakePullRequests = ReturnType<typeof install>;
