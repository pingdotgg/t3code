import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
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
                    : {
                        planUsage: { totalPercentUsed: 37 },
                        spendLimitUsage: {
                          limitType: "team",
                          pooledLimit: "100000",
                          pooledUsed: 12500,
                          pooledRemaining: "87500",
                          individualUsed: 900,
                        },
                      },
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
      expect(limits.windows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "totalPercentUsed", usedPercent: 37 }),
          expect.objectContaining({
            id: "teamSpend",
            label: "Team spend",
            usedPercent: 12.5,
            spend: { usedCents: 12500, limitCents: 100000 },
          }),
        ]),
      );
    }),
  );

  it("derives team spend from remaining cents and ignores non-team or invalid budgets", () => {
    const fromRemaining = cursorUsageResponseToLimits(
      {
        billingCycleEnd: "1789876386000",
        planUsage: { totalPercentUsed: 20 },
        spendLimitUsage: {
          limitType: "team",
          pooledLimit: "50000",
          pooledRemaining: "12500",
        },
      },
      checkedAt,
    );
    expect(fromRemaining.windows).toEqual(
      expect.arrayContaining([
        {
          id: "teamSpend",
          kind: "monthly",
          label: "Team spend",
          usedPercent: 75,
          resetsAt: "2026-09-20T03:53:06.000Z",
          spend: { usedCents: 37500, limitCents: 50000 },
        },
      ]),
    );

    const overBudget = cursorUsageResponseToLimits(
      {
        spendLimitUsage: {
          limitType: "team",
          pooledLimit: 10000,
          pooledUsed: 12500,
        },
      },
      checkedAt,
    );
    expect(overBudget.windows).toEqual([
      {
        id: "teamSpend",
        kind: "monthly",
        label: "Team spend",
        usedPercent: 100,
        spend: { usedCents: 12500, limitCents: 10000 },
      },
    ]);

    for (const spendLimitUsage of [
      { limitType: "user", pooledLimit: 10000, pooledUsed: 500 },
      { limitType: "team", pooledLimit: 0, pooledUsed: 0 },
      { limitType: "team", pooledLimit: 10000, pooledRemaining: 12000 },
      { limitType: "team", pooledLimit: "bad", pooledUsed: 100 },
      null,
    ]) {
      const limits = cursorUsageResponseToLimits(
        { planUsage: { totalPercentUsed: 42 }, spendLimitUsage },
        checkedAt,
      );
      expect(limits.windows.map((window) => window.id)).toEqual(["totalPercentUsed"]);
    }
  });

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
