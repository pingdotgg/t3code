import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatDuration, formatDurationNumber } from "@t3tools/shared/orchestrationTimingCopy";
import { type M, msg } from "gt-react";

export function formatWorkingTimerNow(
  startIso: string,
  environmentId: EnvironmentId,
  m: M,
  locale?: string,
): string {
  const startedAtMs = Date.parse(startIso);
  if (!Number.isFinite(startedAtMs)) {
    return m(msg`${{ seconds: formatDurationNumber(0, locale) }}s`);
  }

  const elapsedSeconds = Math.max(
    0,
    Math.floor((toServerClock(environmentId, Date.now()) - startedAtMs) / 1000),
  );
  if (elapsedSeconds < 60) {
    return m(msg`${{ seconds: formatDurationNumber(elapsedSeconds, locale) }}s`);
  }

  return formatDuration(elapsedSeconds * 1_000, m, locale);
}
