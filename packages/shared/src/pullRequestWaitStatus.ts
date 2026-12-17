import type { ThreadPullRequestWatch, ThreadPullRequestWatchChecks } from "@t3tools/contracts";

/** Who acts next on a watched pull request. */
export type PullRequestWaitActor = "agent" | "reviewer" | "ci" | "t3" | "external";

/** Why the watch is where it is, as a code the clients localize. */
export type PullRequestWaitReason =
  | "wake-queued"
  | "wake-delayed"
  | "agent-running"
  | "checks-running"
  | "checks-failed"
  | "checks-passed"
  | "review-required"
  | "review-unassigned"
  | "check-approval"
  | "conflict"
  | "rebase-required"
  | "update-overdue"
  | "idle";

/**
 * What the watch is waiting for.
 *
 * `working` means T3 or the agent has something to do, `waiting` means the watch waits on
 * somebody else, and `idle` means nothing is pending and the watch only waits for news.
 */
export type PullRequestWaitGroup = "working" | "waiting" | "idle";

/**
 * How long a watch may go without a fresh host read before it counts as overdue.
 *
 * The host is read at least every 30 minutes while nothing changes (10 without a change feed),
 * and the read stamps the watch a few minutes after it lands. A watch older than the longest
 * quiet reread plus that slack has missed a refresh it was due.
 */
export const PULL_REQUEST_WAIT_STALE_MS = 45 * 60_000;
/** A wake the agent did not take up after this long is shown as delayed. */
export const PULL_REQUEST_WAIT_WAKE_DELAY_MS = 2 * 60_000;
/**
 * How often a read stamps the watch with the time it was made.
 *
 * A stamp that moved on every sweep would write the thread on every sweep, so it moves only
 * once per window. The window is shorter than the staleness threshold, so a watch whose reads
 * keep working never looks overdue.
 */
export const PULL_REQUEST_WAIT_CHECK_STAMP_MS = 4 * 60_000;

export interface PullRequestWaitStatus {
  readonly group: PullRequestWaitGroup;
  readonly actor: PullRequestWaitActor;
  readonly reason: PullRequestWaitReason;
  /** The check counts the host reported, when it reported any. */
  readonly checks: ThreadPullRequestWatchChecks | null;
  /** When the host was last read. */
  readonly lastCheckedAt: string | null;
  /** When the watched state last changed. */
  readonly lastChangedAt: string | null;
  /** When the wake was queued. */
  readonly queuedAt: string | null;
  /** When the agent's run for the wake started. */
  readonly acknowledgedAt: string | null;
  /** The last host read is older than the freshness window. */
  readonly stale: boolean;
  /** The wake was queued longer ago than the retry window. */
  readonly delayed: boolean;
}

const timestamp = (value: string | undefined | null): string | null =>
  value === undefined || value === null ? null : value;

const elapsed = (at: string | null, now: number): number | null => {
  if (at === null) return null;
  const parsed = Date.parse(at);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, now - parsed);
};

/**
 * What a watched pull request waits for, from the facts the server recorded.
 *
 * The facts never name the user as the next actor: a watch cannot know that the user has a
 * decision to make, so a thread that waits on the user says so through the thread's own request
 * machinery, not through a pull request watch.
 */
export function resolvePullRequestWaitStatus(input: {
  readonly watch: Pick<
    ThreadPullRequestWatch,
    | "awaitingApproval"
    | "checks"
    | "checksAwaitedSince"
    | "checksPending"
    | "conflicting"
    | "failedChecks"
    | "lastChangedAt"
    | "lastCheckedAt"
    | "passed"
    | "rebaseRequired"
    | "review"
    | "wake"
  >;
  readonly now: number;
  readonly staleMs?: number | undefined;
  readonly wakeDelayMs?: number | undefined;
  /**
   * Whether the agent is running right now.
   *
   * A wake the agent took up keeps that mark, but the agent's turn ends before the next news
   * arrives, so the thread goes back to waiting on the pull request itself. A caller that does
   * not know leaves it out, and the watch then never claims the agent is at work.
   */
  readonly agentRunning?: boolean | undefined;
}): PullRequestWaitStatus {
  const { watch } = input;
  const staleMs = input.staleMs ?? PULL_REQUEST_WAIT_STALE_MS;
  const wakeDelayMs = input.wakeDelayMs ?? PULL_REQUEST_WAIT_WAKE_DELAY_MS;
  const wake = watch.wake;
  const queuedAt = timestamp(wake?.queuedAt);
  const acknowledgedAt = timestamp(wake?.acknowledgedAt);
  const lastCheckedAt = timestamp(watch.lastCheckedAt);
  const lastChangedAt = timestamp(watch.lastChangedAt);
  const checks = watch.checks ?? null;
  const checkedAge = elapsed(lastCheckedAt, input.now);
  const queuedAge = elapsed(queuedAt, input.now);
  const stale = checkedAge !== null && checkedAge >= staleMs;
  const delayed = queuedAge !== null && queuedAge >= wakeDelayMs;

  const status = (
    group: PullRequestWaitGroup,
    actor: PullRequestWaitActor,
    reason: PullRequestWaitReason,
  ): PullRequestWaitStatus => ({
    group,
    actor,
    reason,
    checks,
    lastCheckedAt,
    lastChangedAt,
    queuedAt,
    acknowledgedAt,
    stale,
    delayed,
  });

  // A queued wake is the newest fact: the agent has not looked at the news yet.
  if (wake !== undefined && acknowledgedAt === null) {
    return status("working", "t3", delayed ? "wake-delayed" : "wake-queued");
  }
  // The agent took the wake up and is still at it, so it is the one working now.
  if (wake !== undefined && acknowledgedAt !== null && input.agentRunning === true) {
    return status("working", "agent", "agent-running");
  }
  // Without a fresh host read the watch cannot say who acts next, so T3 has to look again.
  if (stale) return status("waiting", "t3", "update-overdue");
  if (watch.failedChecks.length > 0) {
    return status("working", "agent", "checks-failed");
  }
  if (watch.conflicting) return status("working", "agent", "conflict");
  if (watch.rebaseRequired === true) return status("working", "agent", "rebase-required");
  // A review the branch requires is a person's hold. A reviewer is only named when the host
  // names one as asked; an unassigned review stays outside.
  if (watch.review?.decision === "review-required") {
    return watch.review.requested > 0
      ? status("waiting", "reviewer", "review-required")
      : status("waiting", "external", "review-unassigned");
  }
  // A check waiting for a maintainer is a hold outside the thread too.
  if ((watch.awaitingApproval ?? []).length > 0) {
    return status("waiting", "external", "check-approval");
  }
  if (watch.checksPending === true || watch.checksAwaitedSince != null) {
    return status("waiting", "ci", "checks-running");
  }
  if (watch.passed) return status("idle", "t3", "checks-passed");
  return status("idle", "t3", "idle");
}

/**
 * How urgent a wait is: the first one is the one to show.
 *
 * T3's own work and the agent's come first, then the failures and conflicts the agent has to
 * fix, and only then the pulls that wait on somebody else.
 */
const REASON_PRIORITY: Readonly<Record<PullRequestWaitReason, number>> = {
  "agent-running": 0,
  "wake-queued": 1,
  "wake-delayed": 1,
  "update-overdue": 2,
  "checks-failed": 3,
  conflict: 3,
  "rebase-required": 3,
  "review-required": 4,
  "review-unassigned": 4,
  "check-approval": 4,
  "checks-running": 5,
  "checks-passed": 6,
  idle: 7,
};

export function pullRequestWaitPriority(status: PullRequestWaitStatus): number {
  return REASON_PRIORITY[status.reason];
}
