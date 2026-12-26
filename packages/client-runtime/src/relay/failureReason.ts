import * as Schema from "effect/Schema";
import { type M, msg } from "gt-i18n";

import { type MarkedText, resolveMarkedText } from "../errors/translatable.ts";
import { relayRequestFailureText } from "./errorPresentation.ts";
import * as ManagedRelay from "./managedRelay.ts";

const isRequestFailed = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);
const isRequestTimeout = Schema.is(ManagedRelay.ManagedRelayRequestTimeoutError);

/** One short line saying why a T3 Connect request failed, untranslated. */
export function relayFailureText(cause: unknown): MarkedText | null {
  for (let current = cause, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (isRequestTimeout(current)) return [msg("T3 Connect timed out. Try again.")];
    if (isRequestFailed(current)) {
      if (current.transportFailed) return [msg("Could not reach T3 Connect. Check your network.")];
      if (current.relayError) {
        return current.relayError._tag === "RelayInternalError"
          ? [msg("T3 Connect is unavailable. Try again.")]
          : relayRequestFailureText(current);
      }
      if (current.status === 504) return [msg("T3 Connect timed out. Try again.")];
      if ((current.status ?? 0) >= 500) return [msg("T3 Connect is unavailable. Try again.")];
      return relayRequestFailureText(current);
    }
    current = current.cause;
  }
  return null;
}

/** One short line for an error toast saying why a T3 Connect request failed. */
export function relayFailureReason(cause: unknown, m: M): string | null {
  const text = relayFailureText(cause);
  return text === null ? null : resolveMarkedText(text, m);
}
