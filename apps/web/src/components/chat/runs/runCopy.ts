import { minuteTick } from "@t3tools/client-runtime/clock";
import type { RunRoleRow, RunStatus } from "@t3tools/client-runtime/runs/presentation";
import type { PluginRunFlag, PluginRunRole } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react";
import { useSyncExternalStore } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { usePrimarySettings } from "~/hooks/useSettings";
import {
  formatRelativeTime,
  formatRelativeTimeLabel,
  formatUpcomingTimestamp,
} from "~/timestampFormat";

import type { RunBudget } from "./runView.logic";

const NO_SUBSCRIPTION = () => () => {};

/** The minute clock, subscribed only while `active`, so a Run view without a run starts no ticks. */
export function useRunNowMinute(active: boolean): string {
  return useSyncExternalStore(
    active ? minuteTick.subscribe : NO_SUBSCRIPTION,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
}

function useNowMs(): number {
  return Date.parse(`${useNowMinute()}:00Z`);
}

/** @public */
export function useRunStatusLabel(status: RunStatus | null, environmentLabel: string): string {
  const gt = useGT();
  const now = Date.parse(`${useRunNowMinute(status !== null)}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  if (status === null) return "";
  switch (status.kind) {
    case "running":
      return status.flagCount > 0
        ? gt("Running · {count, plural, one {# flag} other {# flags}}", {
            count: status.flagCount,
          })
        : gt("Running");
    case "needs-you":
      return gt("Waiting on you");
    case "rate-limited":
      return status.resumesAt === null
        ? gt("Rate-limited")
        : gt("Rate-limited · resumes {time}", {
            time: formatUpcomingTimestamp(status.resumesAt, timestampFormat, now),
          });
    case "offline": {
      const seen = status.lastSeenAt === null ? null : formatRelativeTime(status.lastSeenAt, now);
      return seen === null
        ? gt("{environment} offline", { environment: environmentLabel })
        : gt("{environment} offline · last seen {ago}", {
            environment: environmentLabel,
            ago: seen.value,
          });
    }
    case "reconnecting":
      return gt("Reconnecting");
    case "done":
      return gt("Done");
    case "closed":
      return gt("Closed");
    case "degraded":
      return gt("Degraded");
    case "maintenance":
      return gt("Maintenance");
  }
}

/** @public */
export function useRunBudgetText(budget: RunBudget | null): {
  readonly text: string;
  readonly tooltip: string;
} {
  const gt = useGT();
  const tooltip = gt("The supervisor wraps up near the budget; it isn't a hard stop.");
  if (budget === null) return { text: "", tooltip };
  if (budget.kind === "unknown") return { text: gt("Spend unknown"), tooltip };
  const usd = formatUsd(budget.usd);
  if (budget.ceilingUsd === null) {
    return { text: budget.approximate ? gt("~{usd}", { usd }) : usd, tooltip };
  }
  const ceiling = formatUsd(budget.ceilingUsd);
  return {
    text: budget.approximate
      ? gt("~{usd} of ~{ceiling}", { usd, ceiling })
      : gt("{usd} of ~{ceiling}", { usd, ceiling }),
    tooltip,
  };
}

/** @public */
export function useRunActivityText(
  activity: RunRoleRow["activity"],
  checkedInAt: string | null,
): string | null {
  const gt = useGT();
  const now = useNowMs();
  if (activity === null) return null;
  if (activity.kind === "part") {
    return activity.phase === null
      ? gt("part {part}", { part: activity.part })
      : gt("part {part}, {phase}", { part: activity.part, phase: activity.phase });
  }
  return checkedInAt === null
    ? null
    : gt("checked in {ago}", { ago: formatRelativeTimeLabel(checkedInAt, now) });
}

/** @public */
export function useRunRoleLabel(role: PluginRunRole): string {
  const gt = useGT();
  return role === "driver" ? gt("Driver") : gt("Supervisor");
}

export function useRunFlagText(): (flag: PluginRunFlag) => string {
  const gt = useGT();
  return (flag) => {
    switch (flag.kind) {
      case "needs-person":
        return gt("Asks you a question");
      case "driver-waiting":
        return gt("The driver is waiting");
      case "status-stale":
        return gt("The pair's status is out of date");
      case "heartbeat-late":
        return gt("A check-in is late");
      case "spend-near-ceiling":
        return gt("Spend is near the budget");
      case "run-done":
        return gt("The run finished");
      case "arm-missing":
        return gt("The supervisor's check-in timer isn't set");
      case "watch-missing":
        return gt("Nothing is watching the driver");
      case "other":
        return flag.raw;
    }
  };
}
