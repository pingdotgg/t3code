import { ManagedRelay, relayRequestFailureDetail } from "@t3tools/client-runtime/relay";
import * as Schema from "effect/Schema";
import { type M, mSource, msg } from "gt-react";

const isRequestFailed = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);
const isRequestTimeout = Schema.is(ManagedRelay.ManagedRelayRequestTimeoutError);

/** One short line for an error toast saying why a OpenConnect request failed. */
export function relayFailureReason(cause: unknown, m: M = mSource): string | null {
  for (let current = cause, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (isRequestTimeout(current)) return m(msg("OpenConnect timed out. Try again."));
    if (isRequestFailed(current)) {
      if (current.transportFailed)
        return m(msg("Could not reach OpenConnect. Check your network."));
      if (current.relayError) {
        return current.relayError._tag === "RelayInternalError"
          ? m(msg("OpenConnect is unavailable. Try again."))
          : relayRequestFailureDetail(current, m);
      }
      if (current.status === 504) return m(msg("OpenConnect timed out. Try again."));
      if ((current.status ?? 0) >= 500) return m(msg("OpenConnect is unavailable. Try again."));
      return relayRequestFailureDetail(current, m);
    }
    current = current.cause;
  }
  return null;
}
