import * as Predicate from "effect/Predicate";

/**
 * JSON-RPC leaves an error's `data` open. The ACP SDKs put the reason behind a generic message
 * there, as a string or as `details`. Empty when the agent sent neither.
 */
export const requestErrorDetails = (data: unknown): string =>
  typeof data === "string"
    ? data.trim()
    : Predicate.hasProperty(data, "details") && typeof data.details === "string"
      ? data.details.trim()
      : "";
