import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

const FINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

/**
 * The server rejects skill changes while a thread has an unfinished run or an open request, so
 * the chips read the same: a thread waiting on an approval or an answer is not "working".
 */
export function threadHasUnfinishedWork(
  thread: Parameters<typeof isThreadWorking>[0] & {
    readonly latestRun: Pick<NonNullable<EnvironmentThreadShell["latestRun"]>, "status"> | null;
  },
): boolean {
  return (
    isThreadWorking(thread) ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.latestRun !== null && !FINAL_RUN_STATUSES.has(thread.latestRun.status))
  );
}

/** How many chips, from the front, fit `available` px; the rest go behind the "+N" button. */
export function chipsThatFit({
  widths,
  moreWidth,
  available,
  gap,
}: {
  widths: ReadonlyArray<number>;
  moreWidth: number;
  available: number;
  gap: number;
}): number {
  const widthOf = (count: number) =>
    widths.slice(0, count).reduce((sum, width) => sum + width + gap, 0);
  if (widthOf(widths.length) - gap <= available) return widths.length;
  let count = widths.length - 1;
  while (count > 0 && widthOf(count) + moreWidth > available) count -= 1;
  return count;
}
