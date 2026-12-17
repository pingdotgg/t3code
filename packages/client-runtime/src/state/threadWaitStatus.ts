import type { ThreadPullRequestLink } from "@t3tools/contracts";
import {
  pullRequestWaitPriority,
  resolvePullRequestWaitStatus,
  type PullRequestWaitStatus,
} from "@t3tools/shared/pullRequestWaitStatus";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

/** The wait a thread shows: the one that matters most among the pull requests it watches. */
export interface ThreadWaitStatus extends PullRequestWaitStatus {
  /** The pull request the wait is about. */
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

/**
 * What a thread waits for, from the watches it holds.
 *
 * A thread can watch several pull requests. The most actionable one comes first: the agent's own
 * work, then a wake T3 queued, then something the agent has to fix, and only then the pulls that
 * wait on somebody else.
 */
export function resolveThreadWaitStatus(input: {
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly now: number;
  /** Whether the thread's agent is running right now. */
  readonly agentRunning?: boolean | undefined;
}): ThreadWaitStatus | null {
  const links = visibleThreadPullRequests(input.pullRequests ?? []);
  let best: ThreadWaitStatus | null = null;
  let bestPriority = Number.POSITIVE_INFINITY;
  for (const link of links) {
    const watch = link.watch;
    if (watch === undefined) continue;
    const status = resolvePullRequestWaitStatus({
      watch,
      now: input.now,
      agentRunning: input.agentRunning,
    });
    // A watch with nothing pending is not a wait, so it never shows.
    if (status.group === "idle") continue;
    const priority = pullRequestWaitPriority(status);
    if (priority >= bestPriority) continue;
    bestPriority = priority;
    best = {
      ...status,
      host: link.host,
      repository: link.repository,
      number: link.number,
    };
  }
  return best;
}
