import { expect, it } from "@effect/vitest";

import { acpRequestRefusal } from "./requestRefusal.ts";

const internal = (data: unknown, errorMessage = "Internal error") => ({
  code: -32603,
  errorMessage,
  data,
});

it.each([
  [{ code: -32000, errorMessage: "login required" }, "authentication"],
  [{ code: -32003, errorMessage: "Too many requests" }, "usage_limit"],
  [internal({ message: "API error (status 402 Payment Required): balance exhausted" }), "billing"],
  [internal({ details: "Your credits are exhausted" }), "billing"],
  [internal("You have exceeded your monthly quota"), "usage_limit"],
  [internal(undefined, "Usage limit reached, resets at 5pm"), "usage_limit"],
  [internal("HTTP 401 Unauthorized"), "authentication"],
] as const)("%j is a %s refusal", (error, refusal) => {
  expect(acpRequestRefusal(error)).toBe(refusal);
});

it.each([
  internal("Failed to fetch quota: HTTP 503 Service Unavailable"),
  internal({ message: "Could not read the usage limit: connection reset" }),
  internal(undefined, "Upstream failed; retry after 402 ms"),
  internal({ http_status: 500 }),
  internal(undefined),
])("%j may succeed on a retry", (error) => {
  expect(acpRequestRefusal(error)).toBeUndefined();
});
