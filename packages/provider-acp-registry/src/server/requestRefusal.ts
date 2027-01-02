import * as Predicate from "effect/Predicate";

const ACP_AUTH_REQUIRED = -32000;
// ACP added this error in schema-v1.36.0 (unstable), after the pinned schema.
export const ACP_QUOTA_EXCEEDED = -32003;

// A number counts only where it reads as a status, so "retry after 402 ms" does not match.
const status = (code: number) =>
  `(?:^|\\b(?:http(?:\\/[\\d.]+)?|status|code|error)\\W{0,3})${code}\\b`;
const AUTHENTICATION = new RegExp(
  `${status(401)}|\\b(?:unauthori[sz]ed|authentication required|requires authentication)\\b`,
  "imu",
);
const BILLING = new RegExp(
  `${status(402)}|\\b(?:payment required|insufficient (?:balance|credits?|funds)|(?:balance|credits?) (?:(?:is|are|has been|have been) )?(?:exhausted|depleted))\\b`,
  "imu",
);
// Naming a quota is not running out of one: "Failed to fetch quota: HTTP 503" passes by itself.
const USAGE_LIMIT =
  /\b(?:(?:quota|usage limit) (?:(?:is|was|has been) )?(?:exceeded|exhausted|reached|depleted)|(?:exceeded|exhausted|reached|hit|out of|over) (?:\w+ ){0,3}(?:quota|usage limit))\b/iu;

// JSON-RPC leaves `data` open. Agents put the reason behind a generic message there, as a string,
// as `details` (the ACP SDKs) or as `message`.
function dataReason(data: unknown): string {
  if (typeof data === "string") return data;
  for (const key of ["details", "message"] as const) {
    const value = Predicate.hasProperty(data, key) ? data[key] : undefined;
    if (typeof value === "string") return value;
  }
  return "";
}

/**
 * Why an agent will refuse the same request again, or undefined when a retry may succeed.
 * The agent's text only picks the reason: it can hold credentials, so callers never show it.
 */
export function acpRequestRefusal(error: {
  readonly code: number;
  readonly errorMessage: string;
  readonly data?: unknown;
}): "authentication" | "billing" | "usage_limit" | undefined {
  if (error.code === ACP_AUTH_REQUIRED) return "authentication";
  if (error.code === ACP_QUOTA_EXCEEDED) return "usage_limit";
  const text = `${error.errorMessage}\n${dataReason(error.data)}`;
  if (BILLING.test(text)) return "billing";
  if (USAGE_LIMIT.test(text)) return "usage_limit";
  if (AUTHENTICATION.test(text)) return "authentication";
  return undefined;
}
