import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const decodeErrorData = Schema.decodeUnknownOption(Schema.Struct({ details: Schema.String }));
const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      title: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
    }),
  ),
);

/** Session setup's "Authentication required", the only error Bob sends with this code. */
const BOB_AUTH_REQUIRED_CODE = -32000;

export interface BobError {
  readonly name: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
}

/**
 * Bob reports a failed prompt as -32603 "Internal error" and puts the cause in
 * `data.details` as `<Name>: <JSON>`. The JSON's text follows Bob's display
 * language, so only the name is matched.
 */
export function parseBobError(cause: unknown): BobError | undefined {
  if (!isAcpRequestError(cause)) return undefined;
  const details = Option.getOrUndefined(decodeErrorData(cause.data))?.details;
  const match = details === undefined ? null : /^([A-Za-z]+Error): (\{.*\})$/su.exec(details);
  if (match === null) return undefined;
  const body = Option.getOrUndefined(decodeErrorBody(match[2]));
  return { name: match[1] ?? "", title: body?.title, description: body?.description };
}

const SIGN_IN_ERRORS: ReadonlySet<string> = new Set(["AuthError", "ApiKeyError"]);
const BUDGET_ERRORS: ReadonlySet<string> = new Set(["BudgetExceededError", "TrialExpiredError"]);

export function bobRequiresSignIn(cause: unknown): boolean {
  if (!isAcpRequestError(cause)) return false;
  if (cause.code === BOB_AUTH_REQUIRED_CODE) return true;
  const error = parseBobError(cause);
  return error !== undefined && SIGN_IN_ERRORS.has(error.name);
}

const errorText = (error: BobError) =>
  [error.title, error.description].filter((part) => part && part.trim().length > 0).join(": ");

/** Shows Bob's own account and gateway messages instead of "Internal error". */
export function bobPromptFailure(cause: unknown): OrchestrationV2ProviderFailure | undefined {
  if (!isAcpRequestError(cause)) return undefined;
  const error = parseBobError(cause);
  if (error === undefined) {
    const details = Option.getOrUndefined(decodeErrorData(cause.data))?.details;
    return makeProviderFailure({
      cause,
      message: details ?? cause.errorMessage,
      code: String(cause.code),
      class: "provider_error",
    });
  }
  const message = errorText(error) || undefined;
  if (BUDGET_ERRORS.has(error.name)) {
    return makeProviderFailure({
      cause,
      message: message ?? "IBM Bob's usage budget is used up.",
      code: error.name,
      class: "usage_limit",
      retryable: false,
    });
  }
  if (error.name === "RateLimitError") {
    return makeProviderFailure({
      cause,
      message: message ?? "IBM Bob is rate limited. Try again in a moment.",
      code: error.name,
      class: "usage_limit",
      retryable: true,
    });
  }
  if (SIGN_IN_ERRORS.has(error.name)) {
    return makeProviderFailure({
      cause,
      message:
        "IBM Bob is signed out. Run `bob` and `/login` on the server, or set BOB_API_KEY, then send again.",
      code: error.name,
      class: "permission_error",
      retryable: false,
    });
  }
  return makeProviderFailure({
    cause,
    message: message ?? cause.errorMessage,
    code: error.name,
    class:
      error.name === "ConnectionError"
        ? "transport_error"
        : error.name === "TeamUserNotFoundError"
          ? "permission_error"
          : "provider_error",
    retryable: error.name === "ConnectionError" || error.name === "ServerError" ? true : null,
  });
}
