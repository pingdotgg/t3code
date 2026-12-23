import { describe, expect, it } from "@effect/vitest";

import { classifyEndpointResponse } from "./endpointFailure.ts";

describe("classifyEndpointResponse", () => {
  it.each([
    [530, "error code: 1033", "tunnel_down"],
    [502, "Bad Gateway", "origin_unreachable"],
    [404, "Not Found", "invalid_response"],
  ] as const)("maps HTTP %i with body %j to %s", (status, body, expected) => {
    expect(classifyEndpointResponse(status, body)).toBe(expected);
  });
});
