import {
  type ClientErrorSource,
  type ServerTelemetryStatus,
  sendingTelemetryTier,
} from "@t3tools/contracts/server";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import { extractAppStackFrames, scrubErrorTag } from "@t3tools/shared/telemetryScrub";

const MAX_REPORTED = 50;

/**
 * What a report says about an error: its class and app frames. Undefined when there is no error
 * value, as in the `error` event browsers fire for a ResizeObserver loop.
 */
export function describeClientError(error: unknown) {
  if (error === null || error === undefined) return undefined;
  return {
    errorTag: scrubErrorTag(error instanceof Error ? error.name : typeof error),
    appFrames: extractAppStackFrames(error),
  };
}

/**
 * Whether a report may leave: only when this device and its primary host are both at Full, so a
 * Minimal host never receives one. Unknown until both have loaded.
 */
export function clientErrorReportAllowed(
  deviceTier: TelemetryTier | null,
  hostStatus: ServerTelemetryStatus | undefined,
): boolean {
  return (
    deviceTier === "full" && hostStatus !== undefined && sendingTelemetryTier(hostStatus) === "full"
  );
}

/**
 * One report per error class and place in a session, up to a cap; the server throttles across
 * sessions. The returned function says whether an error is new, and remembers it.
 */
export function makeClientErrorDedupe() {
  const reported = new Set<string>();
  return (
    source: ClientErrorSource,
    described: NonNullable<ReturnType<typeof describeClientError>>,
  ): boolean => {
    const key = `${source}|${described.errorTag}|${described.appFrames[0] ?? ""}`;
    if (reported.has(key) || reported.size >= MAX_REPORTED) return false;
    reported.add(key);
    return true;
  };
}
