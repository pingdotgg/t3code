import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import { cursorUsageResponseToLimits, readCursorUsageLimits } from "./usageLimits.ts";

describe("Cursor usage limits", () => {
  const checkedAt = "2026-09-16T00:00:00.000Z";

  it("uses the advertised percentages and billing-cycle reset", () => {
    const limits = cursorUsageResponseToLimits(
      {
        billingCycleEnd: "1789876386000",
        planUsage: { totalPercentUsed: 72.4, autoPercentUsed: 69.5, apiPercentUsed: 100 },
      },
      checkedAt,
    );
    expect(limits.windows).toEqual(
      expect.arrayContaining([
        {
          id: "totalPercentUsed",
          kind: "monthly",
          label: "Overall",
          usedPercent: 72.4,
          resetsAt: "2026-09-20T03:53:06.000Z",
        },
        {
          id: "autoPercentUsed",
          kind: "monthly",
          label: "Cursor Models",
          usedPercent: 69.5,
          resetsAt: "2026-09-20T03:53:06.000Z",
        },
        {
          id: "apiPercentUsed",
          kind: "monthly",
          label: "Other Models",
          usedPercent: 100,
          resetsAt: "2026-09-20T03:53:06.000Z",
        },
      ]),
    );
  });

  it("includes active credit grants alongside plan limits", () => {
    const limits = cursorUsageResponseToLimits(
      {
        billingCycleStart: "1789271586000",
        billingCycleEnd: "1789876386000",
        planUsage: { totalPercentUsed: 53.57, autoPercentUsed: 53.57 },
      },
      checkedAt,
      {
        grants: [
          {
            displayName: "Third-Party Model Credits",
            percentUsed: 2,
            totalCents: "5000",
            remainingCents: "4900",
            expiresAtMs: "1798761600000",
          },
          {
            displayName: "Third-Party Model Credits",
            totalCents: "1000",
            remainingCents: "250",
            expiresAtMs: "1798848000000",
          },
          {
            displayName: "Third-Party Model Credits 2",
            percentUsed: 40,
            expiresAtMs: "1798848000000",
          },
          {
            displayName: "Exhausted Credits",
            totalCents: "1000",
            expiresAtMs: "1798848000000",
          },
          {
            displayName: "Expired Credits",
            percentUsed: 10,
            totalCents: "1000",
            remainingCents: "900",
            expiresAtMs: String(Date.parse(checkedAt) - 1000),
          },
        ],
      },
    );
    expect(limits.windows).toEqual([
      {
        id: "autoPercentUsed",
        kind: "monthly",
        label: "Cursor Models",
        usedPercent: 53.57,
        resetsAt: "2026-09-20T03:53:06.000Z",
        windowDurationMins: 10080,
      },
      {
        id: "totalPercentUsed",
        kind: "monthly",
        label: "Overall",
        usedPercent: 53.57,
        resetsAt: "2026-09-20T03:53:06.000Z",
        windowDurationMins: 10080,
      },
      {
        id: "creditGrant:exhausted-credits",
        kind: "other",
        label: "Exhausted Credits",
        usedPercent: 100,
      },
      {
        id: "creditGrant:third-party-model-credits",
        kind: "other",
        label: "Third-Party Model Credits",
        usedPercent: 2,
      },
      {
        id: "creditGrant:third-party-model-credits-2",
        kind: "other",
        label: "Third-Party Model Credits",
        usedPercent: 75,
      },
      {
        id: "creditGrant:third-party-model-credits-2-2",
        kind: "other",
        label: "Third-Party Model Credits 2",
        usedPercent: 40,
      },
    ]);
  });

  it.effect("exchanges an API key to read its account limits and credit grants", () =>
    Effect.gen(function* () {
      const requests: Array<readonly [string, string | undefined]> = [];
      const limits = yield* readCursorUsageLimits(
        { apiEndpoint: "" },
        { CURSOR_API_KEY: "api-key" },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requests.push([request.url, request.headers.authorization]);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json(
                  request.url.endsWith("/auth/exchange_user_api_key")
                    ? { accessToken: "api-key-access-token" }
                    : request.url.endsWith("/GetClientVisibleCreditGrants")
                      ? {
                          grants: [
                            {
                              displayName: "Third-Party Model Credits",
                              percentUsed: 2,
                              totalCents: "5000",
                              remainingCents: "4900",
                              expiresAtMs: "1798761600000",
                            },
                          ],
                        }
                      : { planUsage: { totalPercentUsed: 37 } },
                ),
              ),
            );
          }),
        ),
      );
      expect(requests).toEqual([
        ["https://api2.cursor.sh/auth/exchange_user_api_key", "Bearer api-key"],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          "Bearer api-key-access-token",
        ],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetClientVisibleCreditGrants",
          "Bearer api-key-access-token",
        ],
      ]);
      expect(limits.windows.map((window) => [window.id, window.usedPercent])).toEqual([
        ["totalPercentUsed", 37],
        ["creditGrant:third-party-model-credits", 2],
      ]);
    }),
  );

  it.effect("keeps plan limits when credit grant reads fail", () =>
    Effect.gen(function* () {
      const limits = yield* readCursorUsageLimits(
        { apiEndpoint: "" },
        { CURSOR_AUTH_TOKEN: "token" },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/GetClientVisibleCreditGrants")
                  ? new Response("unavailable", { status: 500 })
                  : Response.json({ planUsage: { totalPercentUsed: 54, autoPercentUsed: 54 } }),
              ),
            ),
          ),
        ),
      );
      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows.map((window) => [window.id, window.usedPercent])).toEqual([
        ["autoPercentUsed", 54],
        ["totalPercentUsed", 54],
      ]);
    }),
  );

  it.effect("preserves plan limits when credit grant reads stall after a slow key exchange", () =>
    Effect.gen(function* () {
      const fiber = yield* readCursorUsageLimits(
        { apiEndpoint: "" },
        { CURSOR_API_KEY: "api-key" },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            if (request.url.endsWith("/auth/exchange_user_api_key")) {
              return Effect.sleep("7 seconds").pipe(
                Effect.as(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({ accessToken: "api-key-access-token" }),
                  ),
                ),
              );
            }
            if (request.url.endsWith("/GetClientVisibleCreditGrants")) {
              return Effect.never;
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ planUsage: { totalPercentUsed: 54, autoPercentUsed: 54 } }),
              ),
            );
          }),
        ),
        Effect.forkChild,
      );
      yield* TestClock.adjust("7 seconds");
      yield* TestClock.adjust("2500 millis");
      const limits = yield* Fiber.join(fiber);
      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows.map((window) => [window.id, window.usedPercent])).toEqual([
        ["autoPercentUsed", 54],
        ["totalPercentUsed", 54],
      ]);
    }),
  );

  it.effect("does not send an API key to a custom endpoint", () =>
    Effect.gen(function* () {
      for (const [apiEndpoint, environment] of [
        ["http://localhost:3000", { CURSOR_API_KEY: "api-key" }],
        ["", { CURSOR_API_ENDPOINT: "http://localhost:3000", CURSOR_API_KEY: "api-key" }],
        ["", { CURSOR_API_ENDPOINT: "https://cursor-proxy.example", CURSOR_API_KEY: "api-key" }],
        ["https://cursor-proxy.example", { CURSOR_API_KEY: "api-key" }],
      ] as const) {
        const limits = yield* readCursorUsageLimits({ apiEndpoint }, environment).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("must not send an API key to a proxy")),
          ),
        );
        expect(limits.unavailable?.reason).toBe("unsupported");
        expect(limits.unavailable?.message).toContain("default Cursor endpoint");
      }
    }),
  );
});
