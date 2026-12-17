import { mSource, msg, type M } from "gt-i18n";

import type { PullRequestWaitStatus } from "./pullRequestWaitStatus.ts";

/** The short label a thread row shows for a wait. */
function pullRequestWaitLabel(status: PullRequestWaitStatus, resolve: M = mSource): string {
  switch (status.reason) {
    case "wake-queued":
      return resolve(msg({ context: "a pull request watch: T3 queued a wake-up" })`Agent queued`);
    case "wake-delayed":
      return resolve(
        msg({ context: "a pull request watch: the wake-up was not taken up" })`Agent delayed`,
      );
    case "agent-running":
      return resolve(
        msg({ context: "a pull request watch: the agent is working on it" })`Agent running`,
      );
    case "checks-running":
      return resolve(
        msg({ context: "a pull request watch: checks are still running" })`Waiting on CI`,
      );
    case "checks-failed":
      return resolve(msg({ context: "a pull request watch: a check failed" })`CI failed`);
    case "checks-passed":
      return resolve(msg({ context: "a pull request watch: nothing is pending" })`Watching`);
    case "review-required":
      return resolve(
        msg({ context: "a pull request watch: a reviewer has to approve" })`Waiting on review`,
      );
    case "review-unassigned":
      return resolve(
        msg({
          context: "a pull request watch: a review is required but nobody was asked",
        })`No reviewer assigned`,
      );
    case "check-approval":
      return resolve(
        msg({
          context: "a pull request watch: a maintainer has to approve a check run",
        })`Waiting on approval`,
      );
    case "conflict":
      return resolve(
        msg({ context: "a pull request watch: the branch conflicts" })`Merge conflict`,
      );
    case "rebase-required":
      return resolve(
        msg({ context: "a pull request watch: the branch needs a rebase" })`Rebase needed`,
      );
    case "update-overdue":
      return resolve(
        msg({ context: "a pull request watch: the status is overdue" })`Update overdue`,
      );
    case "idle":
      return resolve(msg({ context: "a pull request watch: nothing is pending" })`Watching`);
  }
}

export function pullRequestWaitRowLabel(
  status: PullRequestWaitStatus,
  resolve: M = mSource,
): string {
  const label = pullRequestWaitLabel(status, resolve);
  const checks = status.checks;
  if (checks === null || checks.total === 0) return label;
  return `${label} · ${resolve(msg`${{ passed: checks.passed }}/${{ total: checks.total }}`)}`;
}

/**
 * The evidence behind a wait, as one line: the check counts, how long ago the host was read and
 * how long ago the watched state changed.
 *
 * The age is formatted by the caller, so every client renders time its own way.
 */
export function pullRequestWaitEvidence(
  status: PullRequestWaitStatus,
  input: {
    /** Renders how long ago a timestamp was, in the client's own way. */
    readonly formatAge: (at: string) => string;
  },
  resolve: M = mSource,
): string | null {
  const parts: string[] = [];
  const checks = status.checks;
  if (checks !== null && checks.total > 0) {
    parts.push(resolve(msg`CI: ${{ passed: checks.passed }} of ${{ total: checks.total }} passed`));
  }
  const age = (at: string | null): string | null => {
    if (at === null) return null;
    const parsed = Date.parse(at);
    if (!Number.isFinite(parsed)) return null;
    return input.formatAge(at);
  };
  const checked = age(status.lastCheckedAt);
  if (checked !== null) {
    parts.push(resolve(msg`checked ${{ when: checked }}`));
  }
  const changed = age(status.lastChangedAt);
  if (changed !== null) {
    parts.push(resolve(msg`changed ${{ when: changed }}`));
  }
  return parts.length === 0 ? null : parts.join(" · ");
}

/** What happens next, in one sentence. */
export function pullRequestWaitNextAction(
  status: PullRequestWaitStatus,
  resolve: M = mSource,
): string {
  switch (status.reason) {
    case "wake-queued":
      return resolve(
        msg({
          context: "a pull request watch: T3 queued a wake-up the agent has not taken up yet",
        })`T3 queued the update for the agent.`,
      );
    case "wake-delayed":
      return resolve(
        msg({
          context: "a pull request watch: the wake-up was not taken up in time",
        })`T3 queued the update over two minutes ago. No matching agent run has started.`,
      );
    case "agent-running":
      return resolve(
        msg({
          context: "a pull request watch: the agent took the wake-up up",
        })`The agent started a run for this update.`,
      );
    case "checks-running":
      return resolve(
        msg({
          context: "a pull request watch: checks are still running",
        })`CI is pending. T3 will notify the agent when checks fail or finish.`,
      );
    case "checks-failed":
      return resolve(
        msg({
          context: "a pull request watch: a check failed and the agent has to look at it",
        })`A check failed. The agent has to inspect the failure before it can continue.`,
      );
    case "checks-passed":
      return resolve(
        msg({
          context: "a pull request watch: nothing is pending",
        })`T3 is watching for changes.`,
      );
    case "review-required":
      return resolve(
        msg({
          context: "a pull request watch: a requested reviewer has to approve the revision",
        })`A requested reviewer needs to approve this revision.`,
      );
    case "review-unassigned":
      return resolve(
        msg({
          context: "a pull request watch: a review is required but nobody was asked",
        })`Approval required. No reviewer is assigned.`,
      );
    case "check-approval":
      return resolve(
        msg({
          context: "a pull request watch: a maintainer has to approve a check run",
        })`A check is waiting for a maintainer to approve it.`,
      );
    case "conflict":
      return resolve(
        msg({
          context: "a pull request watch: the branch conflicts with its base",
        })`The branch conflicts with the base branch. The agent has to resolve it.`,
      );
    case "rebase-required":
      return resolve(
        msg({
          context: "a pull request watch: the branch needs a rebase",
        })`The branch needs a rebase onto the base branch. The agent has to push it.`,
      );
    case "update-overdue":
      return resolve(
        msg({
          context: "a pull request watch: the last host read is too old to trust",
        })`The last observation is stale. T3 needs a fresh status before it can tell who acts next.`,
      );
    case "idle":
      return resolve(
        msg({
          context: "a pull request watch: nothing is pending",
        })`T3 is watching for changes.`,
      );
  }
}
