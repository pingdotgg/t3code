import { beforeEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import {
  clearCursorExchangeTokenCache,
  cursorUsageResponseToLimits,
  readCursorUsageLimits,
} from "./usageLimits.ts";

describe("Cursor usage limits", () => {
  const checkedAt = "2026-09-16T00:00:00.000Z";

  beforeEach(() => {
    clearCursorExchangeTokenCache();
  });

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

  it.effect("exchanges an API key to read its account limits", () =>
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
      ]);
      expect(limits.windows[0]?.usedPercent).toBe(37);
    }),
  );

  it.effect("caches the exchanged token for 5 minutes and retries once on 401/403", () =>
    Effect.gen(function* () {
      const requests: Array<readonly [string, string | undefined]> = [];
      let exchangeCount = 0;
      let rejectNextUsageStatus: number | undefined;
      const client = HttpClient.make((request) => {
        requests.push([request.url, request.headers.authorization]);
        if (request.url.endsWith("/auth/exchange_user_api_key")) {
          exchangeCount += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ accessToken: `token-${exchangeCount}` }),
            ),
          );
        }
        const status = rejectNextUsageStatus ?? 200;
        rejectNextUsageStatus = undefined;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              status === 200 ? { planUsage: { totalPercentUsed: 42 } } : { error: "unauthorized" },
              { status },
            ),
          ),
        );
      });

      const read = () =>
        readCursorUsageLimits({ apiEndpoint: "" }, { CURSOR_API_KEY: "cached-api-key" }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );

      expect((yield* read()).windows[0]?.usedPercent).toBe(42);
      yield* TestClock.adjust("299 seconds");
      expect((yield* read()).windows[0]?.usedPercent).toBe(42);
      expect(requests).toEqual([
        ["https://api2.cursor.sh/auth/exchange_user_api_key", "Bearer cached-api-key"],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          "Bearer token-1",
        ],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          "Bearer token-1",
        ],
      ]);

      // A 401 on a cached token invalidates immediately and retries once with a fresh exchange.
      requests.length = 0;
      rejectNextUsageStatus = 401;
      expect((yield* read()).windows[0]?.usedPercent).toBe(42);
      expect(requests).toEqual([
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          "Bearer token-1",
        ],
        ["https://api2.cursor.sh/auth/exchange_user_api_key", "Bearer cached-api-key"],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          "Bearer token-2",
        ],
      ]);

      // After 5 minutes TTL expires, the next read exchanges again.
      requests.length = 0;
      yield* TestClock.adjust("5 minutes");
      expect((yield* read()).windows[0]?.usedPercent).toBe(42);
      expect(requests).toEqual([
        ["https://api2.cursor.sh/auth/exchange_user_api_key", "Bearer cached-api-key"],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          "Bearer token-3",
        ],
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
