import { ManagedRelay, relayRequestFailureDetail } from "@t3tools/client-runtime/relay";
import * as Schema from "effect/Schema";
import { type M, msg } from "gt-react";

const isRequestFailed = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);
const isRequestTimeout = Schema.is(ManagedRelay.ManagedRelayRequestTimeoutError);

/** One short line for an error toast saying why a T3 Connect request failed. */
export function relayFailureReason(cause: unknown, m: M): string | null {
  for (let current = cause, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (isRequestTimeout(current)) return m(msg("Cue Connect timed out. Try again."));
    if (isRequestFailed(current)) {
      if (current.transportFailed)
        return m(msg("Could not reach Cue Connect. Check your network."));
      if (current.relayError) {
        return current.relayError._tag === "RelayInternalError"
          ? m(msg("Cue Connect is unavailable. Try again."))
          : relayRequestFailureDetail(current);
      }
      if (current.status === 504) return m(msg("Cue Connect timed out. Try again."));
      if ((current.status ?? 0) >= 500) return m(msg("Cue Connect is unavailable. Try again."));
      return relayRequestFailureDetail(current);
    }
    current = current.cause;
  }
  return null;
}
