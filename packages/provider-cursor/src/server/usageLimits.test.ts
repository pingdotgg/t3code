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
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetSandUsageStatus",
          "Bearer api-key-access-token",
        ],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          "Bearer api-key-access-token",
        ],
      ]);
      expect(limits.windows[0]?.usedPercent).toBe(37);
    }),
  );

  it.effect.each([{ usagePercent: 33.4 }, {}])(
    "uses the unified weekly window before the legacy billing buckets ($usagePercent)",
    ({ usagePercent }) =>
      readCursorUsageLimits({ apiEndpoint: "" }, { CURSOR_AUTH_TOKEN: "auth-token" }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json(
                  request.url.endsWith("/GetSandUsageStatus")
                    ? {
                        isUnified: true,
                        hasNonZeroIncludedLimit: true,
                        currentPeriodStart: "2026-12-01T21:06:33.363Z",
                        nextResetTimestampUtc: "2026-12-08T21:06:33.363Z",
                        usagePercent,
                      }
                    : { planUsage: { autoPercentUsed: 33.4, totalPercentUsed: 33.4 } },
                ),
              ),
            ),
          ),
        ),
        Effect.tap((limits) =>
          Effect.sync(() =>
            expect(limits.windows).toEqual([
              {
                id: "weeklyIncluded",
                kind: "weekly",
                label: "Weekly included usage",
                usedPercent: usagePercent ?? 0,
                resetsAt: "2026-12-08T21:06:33.363Z",
                windowDurationMins: 10080,
              },
            ]),
          ),
        ),
      ),
  );

  it.effect("keeps the legacy budget when key exchange and the unified probe take time", () =>
    Effect.gen(function* () {
      const fiber = yield* readCursorUsageLimits(
        { apiEndpoint: "" },
        { CURSOR_API_KEY: "api-key" },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            if (request.url.endsWith("/GetSandUsageStatus")) return Effect.never;
            const isExchange = request.url.endsWith("/exchange_user_api_key");
            return Effect.sleep(isExchange ? "1 second" : "8 seconds").pipe(
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    isExchange
                      ? { accessToken: "access-token" }
                      : { planUsage: { totalPercentUsed: 42 } },
                  ),
                ),
              ),
            );
          }),
        ),
        Effect.forkChild,
      );

      yield* TestClock.adjust("12 seconds");
      const limits = yield* Fiber.join(fiber);

      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows).toMatchObject([
        { id: "totalPercentUsed", kind: "monthly", usedPercent: 42 },
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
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
