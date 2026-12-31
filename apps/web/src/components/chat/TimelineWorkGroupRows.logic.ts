import { toServerClock } from "@dume/client-runtime/clock";
import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import { formatWholeSecondsDuration } from "@dume/shared/orchestrationTimingCopy";
import type { M } from "gt-react";

export function formatWorkingTimerNow(
  startIso: string,
  environmentId: EnvironmentId,
  m: M,
): string {
  const startedAtMs = Date.parse(startIso);
  return formatWholeSecondsDuration(toServerClock(environmentId, Date.now()) - startedAtMs, m);
}
