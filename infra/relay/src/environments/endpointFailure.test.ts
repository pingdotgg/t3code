import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import { classifyEndpointResponse, diagnoseEndpointFailure } from "./endpointFailure.ts";

const statusError = (status: number, body: string) => {
  const request = HttpClientRequest.get("https://host.example/api/connect/mint");
  const response = HttpClientResponse.fromWeb(request, new Response(body, { status }));
  return new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({ request, response }),
  });
};

describe("classifyEndpointResponse", () => {
  it.each([
    [530, "error code: 1033", "tunnel_down"],
    [502, "Bad Gateway", "origin_unreachable"],
    [404, "Not Found", "invalid_response"],
  ] as const)("maps HTTP %i with body %j to %s", (status, body, expected) => {
    expect(classifyEndpointResponse(status, body)).toBe(expected);
  });
});

describe("diagnoseEndpointFailure", () => {
  it.effect("passes on a starting host's own status, and nothing else a 503 carries", () =>
    Effect.gen(function* () {
      expect(
        yield* diagnoseEndpointFailure(
          statusError(503, '{"status":"starting","migration":{"current":3,"total":5}}'),
        ),
      ).toEqual({
        endpointFailure: "origin_unreachable",
        endpointStatus: 503,
        endpointStartup: { status: "starting", migration: { current: 3, total: 5 } },
      });
      expect(yield* diagnoseEndpointFailure(statusError(503, "<html>upstream</html>"))).toEqual({
        endpointFailure: "origin_unreachable",
        endpointStatus: 503,
      });
    }),
  );
});
