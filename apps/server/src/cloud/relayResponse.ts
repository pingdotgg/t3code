import { RelayProtectedError } from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpClientError from "effect/http/HttpClientError";

/** Only unavailable is retryable. Descriptions expose relay explanations and trace IDs, never request details. */
export class RelayRequestError extends Schema.TaggedError<RelayRequestError>()(
  "RelayRequestError",
  {
    /** `key_mismatch`: the relay holds a different signing key for this environment. */
    rejection: Schema.Literals([
      "unauthorized",
      "key_mismatch",
      "forbidden",
      "rejected",
      "unavailable",
    ]),
    description: Schema.String,
    /** How long the relay asked callers to wait (`Retry-After`) before retrying. */
    retryAfterMillis: Schema.optionalKey(Schema.Number),
  },
) {
  override get message(): string {
    return this.description;
  }
}

const isRelayRequestError = Schema.is(RelayRequestError);

export function relayRequestError(cause: unknown): RelayRequestError {
  return isRelayRequestError(cause)
    ? cause
    : new RelayRequestError({
        rejection: "unavailable",
        description: `Could not complete the Cue Connect relay request. ${relayFailureReason(cause)} Check this machine's network connection and relay availability, then retry.`,
      });
}

function relayFailureReason(cause: unknown): string {
  if (HttpClientError.isHttpClientError(cause))
    return `The relay request failed (${cause.reason._tag}).`;
  if (Cause.isTimeoutError(cause)) return "The relay did not respond in time.";
  return "The relay returned an unexpected response.";
}

export const shouldRetryRelayRequest = (error: unknown): boolean =>
  !isRelayRequestError(error) || error.rejection === "unavailable";

/** The relay answered and asked to be retried later; nothing local is wrong. */
export const isRelayUnavailable = (error: unknown): boolean =>
  isRelayRequestError(error) && error.rejection === "unavailable";

// Retry-After is either delay-seconds or an HTTP date (RFC 9110 §10.2.3).
const MAX_RELAY_RETRY_AFTER_MILLIS = 15 * 60 * 1000;
function parseRetryAfterMillis(value: string | undefined, nowMillis: number): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  const millis = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - nowMillis;
  if (!Number.isFinite(millis) || millis <= 0) return undefined;
  return Math.min(millis, MAX_RELAY_RETRY_AFTER_MILLIS);
}

/** The relay's requested wait, found anywhere in a failure's cause chain. */
export function relayRetryAfterMillis(error: unknown): number | undefined {
  for (let current = error, depth = 0; depth < 8; depth++) {
    if (isRelayRequestError(current)) return current.retryAfterMillis;
    if (typeof current !== "object" || current === null || !("cause" in current)) return undefined;
    current = current.cause;
  }
  return undefined;
}

function recoveryHint(error: RelayProtectedError): string {
  switch (error._tag) {
    case "RelayEnvironmentLinkLimitExceededError":
      return "Unlink an unused environment in Cue Connect, then restart Cue on this machine.";
    case "RelayAuthInvalidError":
      return "Run `cue connect login` to check this machine's authorization. If the stored credential was revoked, sign out with `cue connect logout`, then run `cue connect` again. Restart Cue after signing in.";
    case "RelayEnvironmentLinkProofInvalidError":
      if (error.reason === "environment_key_mismatch") {
        return "Cue Connect already has this environment linked with a different key. Unlink it in Cue Connect, then restart Cue on this machine.";
      }
      return "Check this machine's date and time, update Cue, then restart it.";
    case "RelayEnvironmentLinkProofExpiredError":
      return "Check this machine's date and time, update Cue, then restart it.";
    case "RelayEnvironmentKeyMismatchError":
      return "Link this machine again: turn Cue Connect off and on in Settings, Sharing & access, or run `cue connect`.";
    default:
      return "Retry when the relay is available. If this continues, include the trace ID when reporting it.";
  }
}

export const filterRelayResponse = Effect.fn("cloud.filter_relay_response")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  if (response.status >= 200 && response.status < 300) return response;
  const decoded = yield* HttpClientResponse.schemaBodyJson(RelayProtectedError)(response).pipe(
    Effect.option,
  );
  const ray = response.headers["cf-ray"];
  const requestId = ray && /^[a-zA-Z0-9-]{1,128}$/.test(ray) ? ` Cloudflare Ray ID: ${ray}.` : "";
  const description = Option.isSome(decoded)
    ? `Cue Connect: ${decoded.value.message}. ${recoveryHint(decoded.value)} Trace ID: ${decoded.value.traceId}.`
    : `Cue Connect relay returned HTTP ${response.status} without a recognized error response. Check relay access and any proxy or firewall restrictions, then restart Cue.${requestId}`;

  // Only a schema-decoded expired-proof 401 is retryable for clock skew; every other 401 is permanent.
  if (
    response.status === 401 &&
    Option.isSome(decoded) &&
    decoded.value._tag === "RelayEnvironmentLinkProofExpiredError"
  ) {
    return yield* new RelayRequestError({ rejection: "unavailable", description });
  }
  if (response.status === 401) {
    const keyMismatch =
      Option.isSome(decoded) && decoded.value._tag === "RelayEnvironmentKeyMismatchError";
    return yield* new RelayRequestError({
      rejection: keyMismatch ? "key_mismatch" : "unauthorized",
      description,
    });
  }
  if (response.status === 403) {
    return yield* new RelayRequestError({ rejection: "forbidden", description });
  }
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408 &&
    response.status !== 429
  ) {
    return yield* new RelayRequestError({ rejection: "rejected", description });
  }
  const retryAfterMillis = parseRetryAfterMillis(
    response.headers["retry-after"],
    yield* Clock.currentTimeMillis,
  );
  return yield* new RelayRequestError({
    rejection: "unavailable",
    description,
    ...(retryAfterMillis === undefined ? {} : { retryAfterMillis }),
  });
});
