import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  filterRelayResponse,
  relayRequestError,
  shouldRetryRelayRequest,
} from "./relayResponse.ts";

const response = (
  status: number,
  body: string | Record<string, unknown>,
  headers?: Record<string, string>,
) =>
  HttpClientResponse.fromWeb(
    HttpClientRequest.post("https://relay.example.test/v1/client/environment-links"),
    typeof body === "string"
      ? new Response(body, { status, ...(headers ? { headers } : {}) })
      : Response.json(body, { status, ...(headers ? { headers } : {}) }),
  );

it("explains a possible system proxy mismatch only on desktop and keeps request details private", () => {
  const cause = new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request: HttpClientRequest.post("https://relay.example.test/link?token=private-token"),
      description: "private transport details",
      cause: new Error("private cause details"),
    }),
  });

  const desktop = relayRequestError(cause, "desktop");
  const web = relayRequestError(cause, "web");
  expect(desktop.message).toContain("system proxy");
  expect(desktop.message).toContain("desktop server");
  expect(desktop.message).toContain("network connection");
  expect(web.message).toContain("network connection");
  expect(web.message).not.toContain("system proxy");
  for (const error of [desktop, web]) {
    expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
    expect(error.message).toContain("TransportError");
    expect(error.message).not.toContain("relay.example.test");
    expect(error.message).not.toContain("private");
    expect(shouldRetryRelayRequest(error)).toBe(true);
  }
});

it.effect(
  "reports a relay request that hit its deadline as a timeout, not an unexpected response",
  () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.never.pipe(
        Effect.timeout("10 seconds"),
        Effect.mapError((cause) => relayRequestError(cause, "desktop")),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      const error = yield* Fiber.join(fiber);

      expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
      expect(error.message).not.toContain("system proxy");
      expect(error.message).not.toContain("unexpected response");
      expect(error.message).toMatch(/timed out|did not respond/i);
    }),
);

it.effect("retries an expired link proof but not a revoked bearer, both 401", () =>
  Effect.gen(function* () {
    const expired = yield* filterRelayResponse(
      response(401, {
        _tag: "RelayEnvironmentLinkProofExpiredError",
        code: "environment_link_proof_expired",
        traceId: "trace-expired",
      }),
    ).pipe(
      Effect.mapError((cause) => relayRequestError(cause, "desktop")),
      Effect.flip,
    );
    const revoked = yield* filterRelayResponse(
      response(401, {
        _tag: "RelayAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_bearer",
        traceId: "trace-auth",
      }),
    ).pipe(
      Effect.mapError((cause) => relayRequestError(cause, "desktop")),
      Effect.flip,
    );

    expect(expired).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
    expect(expired.message).toContain("Relay environment link proof expired");
    expect(expired.message).toContain("date and time");
    expect(expired.message).toContain("Trace ID: trace-expired");
    expect(shouldRetryRelayRequest(expired)).toBe(true);
    expect(revoked).toMatchObject({ rejection: "unauthorized" });
    expect(revoked.message).not.toContain("system proxy");
    expect(shouldRetryRelayRequest(revoked)).toBe(false);
  }),
);

it.effect.each([
  { status: 403, attempts: 1 },
  { status: 429, attempts: 2 },
  { status: 503, attempts: 2 },
])("stops rejected startup links but retries temporary failures: $status", ({ status, attempts }) =>
  Effect.gen(function* () {
    let requests = 0;
    const result = yield* Effect.suspend(() => {
      requests++;
      return filterRelayResponse(response(requests === 1 ? status : 200, "{}"));
    }).pipe(
      Effect.mapError(relayRequestError),
      Effect.retry({ while: shouldRetryRelayRequest, times: 1 }),
      Effect.result,
    );
    expect(requests).toBe(attempts);
    expect(result._tag).toBe(attempts === 1 ? "Failure" : "Success");
  }),
);
