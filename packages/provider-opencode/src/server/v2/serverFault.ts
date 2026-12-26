import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Gateways can answer an overload with HTTP 429, which OpenCode types as provider.rate-limit.
// Only the upstream error's own type or code in the body tells it from a limit.
const decodeUpstreamError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        type: Schema.optional(Schema.Unknown),
        code: Schema.optional(Schema.Unknown),
      }),
    }),
  ),
);

const SERVER_FAULTS = new Set<unknown>([
  "server_error",
  "overloaded_error",
  "server_is_overloaded",
]);

export const isServerFault = (body: string | undefined) =>
  Option.exists(decodeUpstreamError(body), ({ error }) => {
    const reasons = [error.type, error.code];
    return (
      reasons.some((reason) => SERVER_FAULTS.has(reason)) &&
      !reasons.some((reason) => typeof reason === "string" && /limit|quota/.test(reason))
    );
  });
