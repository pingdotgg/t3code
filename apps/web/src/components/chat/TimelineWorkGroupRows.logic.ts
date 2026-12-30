import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import type { M } from "gt-react";

export function formatWorkingTimerNow(
  startIso: string,
  environmentId: EnvironmentId,
  m: M,
  locale?: string,
): string {
  const startedAtMs = Date.parse(startIso);
  return formatWholeSecondsDuration(
    toServerClock(environmentId, Date.now()) - startedAtMs,
    m,
    locale,
  );
}
