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
/** OpenCode's claude-agent passes on Claude's own notice of a spent plan window. */
export const isClaudeLimitNotice = (message: string | undefined): message is string =>
  message !== undefined && /^You've hit your [^\n·]*\blimit\b/.test(message);

export const isServerFault = (body: string | undefined) =>
  Option.exists(decodeUpstreamError(body), ({ error }) => {
    const reasons = [error.type, error.code];
    return (
      reasons.some((reason) => SERVER_FAULTS.has(reason)) &&
      !reasons.some((reason) => typeof reason === "string" && /limit|quota/.test(reason))
    );
  });

const OVERLOADED = "The model service is temporarily busy. Try again shortly.";

/** What to tell the user when text generation fails with this HTTP status. */
export const httpFailureDetail = (status: number, serverFault = false) => {
  switch (status) {
    case 401:
    case 403:
      return "The model provider rejected the credentials. Check the provider's sign-in or API key in OpenCode.";
    case 402:
      return "Your model provider account is out of credits. Add credits or switch models.";
    case 429:
      return serverFault
        ? OVERLOADED
        : "The model provider's rate limit was reached. Try again later.";
    case 503:
    case 529:
      return OVERLOADED;
    default:
      return `The model provider failed the request (HTTP ${status}).`;
  }
};
