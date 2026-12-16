import { describe, expect, it } from "@effect/vitest";

import { classifyResponse } from "./LinearAgentApi.ts";

const NOW = 1_800_000_000_000;
const ok = { status: 200, errorCodes: [], hasData: true, now: NOW };

describe("classifyResponse", () => {
  it.each([
    ["usable data", ok, null],
    [
      "Retry-After seconds",
      { ...ok, status: 429, retryAfter: "30" },
      { reason: "rate-limited", retryAt: NOW + 30_000 },
    ],
    [
      "a reset header in epoch ms",
      {
        ...ok,
        status: 400,
        errorCodes: ["RATELIMITED"],
        hasData: false,
        rateLimitReset: String(NOW + 5_000),
      },
      { reason: "rate-limited", retryAt: NOW + 5_000 },
    ],
    [
      "RATELIMITED without a hint",
      { ...ok, errorCodes: ["RATELIMITED"], hasData: false },
      { reason: "rate-limited" },
    ],
    [
      "AUTHENTICATION_ERROR",
      { ...ok, status: 400, errorCodes: ["AUTHENTICATION_ERROR"], hasData: false },
      { reason: "unauthenticated" },
    ],
    ["HTTP 401", { ...ok, status: 401, hasData: false }, { reason: "unauthenticated" }],
    ["HTTP 403 keeps the token", { ...ok, status: 403, hasData: false }, { reason: "failed" }],
    [
      "HTTP 400",
      { ...ok, status: 400, errorCodes: ["INVALID_INPUT"], hasData: false },
      { reason: "permanent" },
    ],
    [
      "a validation error",
      { ...ok, errorCodes: ["GRAPHQL_VALIDATION_FAILED"], hasData: false },
      { reason: "permanent" },
    ],
    ["HTTP 502", { ...ok, status: 502, hasData: false }, { reason: "failed" }],
  ] as const)("%s", (_name, input, expected) => {
    expect(classifyResponse(input)).toEqual(expected);
  });
});
