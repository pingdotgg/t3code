import type { ScheduledTaskClockStatus } from "@t3tools/contracts/scheduledTask";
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

export interface ScheduledTaskServicePresentation {
  readonly name: string;
  readonly description: string;
  readonly connectionLabel: string;
  readonly tone: "ok" | "warning" | "neutral";
  readonly summary: string;
  readonly issues: ReadonlyArray<string>;
  readonly details: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly lastSyncedAt?: string;
  readonly configurationAvailable: boolean;
}

export function presentScheduledTaskService(
  status: ScheduledTaskClockStatus,
  resolve: M = mSource,
): ScheduledTaskServicePresentation {
  if (status.kind === "local") {
    return {
      name: resolve(msg("Local task clock")),
      description: resolve(msg("Starts scheduled tasks on this server.")),
      connectionLabel: resolve(msg("Local")),
      tone: "ok",
      summary: resolve(msg("This server must be running for scheduled tasks to start.")),
      issues: [],
      details: [{ label: resolve(msg("Clock mode")), value: resolve(msg("Local")) }],
      configurationAvailable: true,
    };
  }

  const { connection, configuration } = status;
  const clock = presentScheduledTaskClock(status, resolve);
  const issues =
    connection === "retrying" && status.lastError !== undefined
      ? [...clock.issues, resolve(msg`Last error: ${{ lastError: status.lastError }}`)]
      : clock.issues;
  const synchronized = connection === "connected" && status.lastSyncedAt !== undefined;
  const details = [
    { label: resolve(msg("Owner")), value: status.owner },
    { label: resolve(msg("Clock mode")), value: "Trogon" },
    { label: resolve(msg("Unconfirmed timers")), value: String(status.unconfirmedTimers) },
    { label: resolve(msg("Tasks without timers")), value: String(status.unboundTasks) },
  ];
  if (configuration !== undefined) {
    const authentication =
      configuration.authentication === "secret-provider"
        ? "provider"
        : configuration.authentication;
    details.push(
      {
        label: resolve(msg("Endpoint")),
        value: configuration.endpoint ?? resolve(msg("Not configured or invalid")),
      },
      {
        label: resolve(msg("Authentication")),
        value: resolve(
          msg`${select(
            { authentication },
            {
              provider: "Secret provider",
              none: "Not required for loopback",
              other: "Not configured or incomplete",
            },
          )}`,
        ),
      },
    );
    if (configuration.credentialProvider !== undefined) {
      details.push({
        label: resolve(msg("Credential provider")),
        value: configuration.credentialProvider,
      });
    }
  }

  return {
    name: resolve(msg("Trogon scheduler")),
    description: resolve(msg("Keeps scheduled task timers in sync with Trogon.")),
    connectionLabel: resolve(
      msg`${select(
        { connection },
        { connected: "Connected", connecting: "Connecting", other: "Retrying" },
      )}`,
    ),
    tone: issues.length > 0 ? "warning" : synchronized ? "ok" : "neutral",
    summary:
      issues.length > 0
        ? resolve(msg("The scheduler needs attention."))
        : synchronized
          ? resolve(msg("Timers are in sync."))
          : connection === "connecting"
            ? resolve(msg("Waiting for the scheduler connection."))
            : resolve(msg("Waiting for the first timer sync.")),
    issues,
    details,
    ...(status.lastSyncedAt !== undefined ? { lastSyncedAt: status.lastSyncedAt } : {}),
    configurationAvailable: configuration !== undefined,
  };
}
