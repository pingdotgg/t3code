import { PROVIDER_RETRY_BUDGET_MS } from "@t3tools/provider-core/server/failure";

/**
 * When a turn that is still retrying should fail, in epoch milliseconds. A wait announced before
 * the budget ends may run out and its attempt gets a budget to answer. Later retries fail at once:
 * failing hosts announce the next wait immediately, so honoring each one would never end.
 */
export function retryDeadline(
  previous: { readonly attempt: number; readonly deadline: number } | undefined,
  notice: {
    readonly attempt: number;
    readonly windowStart: number;
    readonly now: number;
    readonly retryDelayMs: number;
  },
): number {
  // A reconnect can report the same attempt again.
  if (previous?.attempt === notice.attempt) return previous.deadline;
  const budgetEnd = notice.windowStart + PROVIDER_RETRY_BUDGET_MS;
  if (notice.now >= budgetEnd) return notice.now;
  const nextAttempt = notice.now + notice.retryDelayMs;
  return nextAttempt > budgetEnd ? nextAttempt + PROVIDER_RETRY_BUDGET_MS : budgetEnd;
}
