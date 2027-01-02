import * as Predicate from "effect/Predicate";

// ACP added this error in schema-v1.36.0 (unstable), after the pinned schema.
export const ACP_QUOTA_EXCEEDED = -32003;

// JSON-RPC leaves `data` open. Agents put the reason behind a generic message there, as a string,
// as `details` (the ACP SDKs) or as `message`.
// Only for classifying a failure: the text can hold credentials, so never show it.
export function requestErrorReason(data: unknown): string {
  if (typeof data === "string") return data.trim();
  for (const key of ["details", "message"] as const) {
    const value = Predicate.hasProperty(data, key) ? data[key] : undefined;
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}
