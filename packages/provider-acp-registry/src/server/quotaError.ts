import * as EffectAcpErrors from "effect-acp/errors";
import * as Schema from "effect/Schema";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

// ACP added this error in schema-v1.36.0 (unstable), after the pinned schema.
const ACP_QUOTA_EXCEEDED = -32003;

export const isAcpQuotaExceeded = (cause: unknown) =>
  isAcpRequestError(cause) && cause.code === ACP_QUOTA_EXCEEDED;
