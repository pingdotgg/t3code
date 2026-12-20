import type { ScheduledTaskClockStatus } from "@t3tools/contracts";
import { mSource, msg, part, plural, select, type M } from "gt-i18n";

export interface ScheduledTaskClockPresentation {
  readonly tone: "ok" | "warning";
  readonly summary: string;
  /** What is wrong, one sentence each. Empty while the clock is in sync. */
  readonly issues: ReadonlyArray<string>;
}

export function presentScheduledTaskClock(
  status: ScheduledTaskClockStatus,
  resolve: M = mSource,
): ScheduledTaskClockPresentation {
  if (status.kind === "local") {
    return { tone: "ok", summary: resolve(msg`Clock: Local`), issues: [] };
  }
  const { owner, connection, lastError, unconfirmedTimers, unboundTasks } = status;
  const issues: string[] = [];
  if (connection === "retrying") {
    issues.push(resolve(msg("Cannot reach the scheduler. Retrying every few seconds.")));
  } else if (lastError !== undefined) issues.push(resolve(msg`Last error: ${{ lastError }}`));
  if (unconfirmedTimers > 0) {
    issues.push(
      resolve(
        msg`${plural(
          { count: unconfirmedTimers },
          {
            one: part`${{ count: unconfirmedTimers }} timer is not confirmed by the scheduler yet.`,
            other: part`${{ count: unconfirmedTimers }} timers are not confirmed by the scheduler yet.`,
          },
        )}`,
      ),
    );
  }
  if (unboundTasks > 0) {
    issues.push(
      resolve(
        msg`${plural(
          { count: unboundTasks },
          {
            one: part`${{ count: unboundTasks }} enabled task has no scheduler timer and will not run.`,
            other: part`${{ count: unboundTasks }} enabled tasks have no scheduler timer and will not run.`,
          },
        )}`,
      ),
    );
  }
  return {
    tone: connection === "retrying" || issues.length > 0 ? "warning" : "ok",
    summary: resolve(
      msg`Clock: Trogon (${{ owner }}) · ${select(
        { connection },
        { connected: "connected", connecting: "connecting", other: "retrying" },
      )}`,
    ),
    issues,
  };
}
