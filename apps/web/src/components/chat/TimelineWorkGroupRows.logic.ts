import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { m } from "~/i18n/messages";

export function formatWorkingTimerNow(startIso: string, environmentId: EnvironmentId): string {
  return formatWholeSecondsDuration(
    toServerClock(environmentId, Date.now()) - Date.parse(startIso),
    m,
  );
}
