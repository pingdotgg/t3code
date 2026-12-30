import * as EffectAcpErrors from "effect-acp/errors";
import * as Schema from "effect/Schema";

// ACP added this error in schema-v1.36.0 (unstable), after the pinned schema.
export const ACP_QUOTA_EXCEEDED = -32003;

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

/** The protocol's own error for a spent allowance, whichever agent sends it. */
export const isAcpQuotaExceeded = (cause: unknown) =>
  isAcpRequestError(cause) && cause.code === ACP_QUOTA_EXCEEDED;
