import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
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

  it("reports the billing-cycle length so pace can be computed", () => {
    const planUsage = { totalPercentUsed: 40, autoPercentUsed: 30, apiPercentUsed: 20 };
    const durations = (billingCycleStart: string | number | undefined, billingCycleEnd: string) =>
      cursorUsageResponseToLimits(
        { billingCycleStart, billingCycleEnd, planUsage },
        checkedAt,
      ).windows.map((window) => window.windowDurationMins);
    expect(durations("1794045847072", "1796637847072")).toEqual([43_200, 43_200, 43_200]);
    expect(durations(1_796_637_847_072, "1799316247072")).toEqual([44_640, 44_640, 44_640]);
  });

  it("recognizes a weekly allowance from millisecond string bounds, not a rounded duration", () => {
    const billingCycleStart = "1789516800000";
    const end = Number(billingCycleStart) + 7 * 24 * 60 * 60_000;
    const weeklyUsage = (billingCycleEnd: string) =>
      cursorUsageResponseToLimits(
        {
          billingCycleStart,
          billingCycleEnd,
          planUsage: { totalPercentUsed: 17, autoPercentUsed: 17, apiPercentUsed: 0 },
        },
        checkedAt,
      ).windows;
    expect(weeklyUsage(String(end))).toEqual([
      expect.objectContaining({
        id: "apiPercentUsed",
        kind: "weekly",
        windowDurationMins: 10_080,
      }),
      expect.objectContaining({
        id: "autoPercentUsed",
        kind: "weekly",
        windowDurationMins: 10_080,
      }),
      expect.objectContaining({
        id: "totalPercentUsed",
        kind: "weekly",
        windowDurationMins: 10_080,
      }),
    ]);
    expect(weeklyUsage(String(end + 1)).map((window) => window.kind)).toEqual([
      "monthly",
      "monthly",
      "monthly",
    ]);
  });

  it("uses the published plan cadence, rather than the separate billing-cycle clocks", () => {
    const response = {
      billingCycleStart: String(Date.parse("2026-09-01T00:00:00.000Z")),
      billingCycleEnd: String(Date.parse("2026-10-01T00:00:00.000Z")),
      planUsage: { totalPercentUsed: 17, autoPercentUsed: 17, apiPercentUsed: 0 },
    };
    const includedReset = "2026-09-20T00:00:00.000Z";
    for (const includedUsagePeriod of ["WEEKLY", "INCLUDED_USAGE_PERIOD_WEEKLY", 2]) {
      const limits = cursorUsageResponseToLimits(response, checkedAt, {
        planName: "Premium",
        includedUsagePeriod,
        includedUsageResetsAt: String(Date.parse(includedReset)),
      });
      expect(limits.plan).toBe("Premium");
      expect(limits.windows.find((window) => window.id === "totalPercentUsed")).toMatchObject({
        kind: "weekly",
        resetsAt: includedReset,
        windowDurationMins: 10_080,
      });
      expect(limits.windows.find((window) => window.id === "apiPercentUsed")).toMatchObject({
        kind: "monthly",
        resetsAt: "2026-10-01T00:00:00.000Z",
        windowDurationMins: 43_200,
      });
    }
    const missingClock = cursorUsageResponseToLimits(response, checkedAt, {
      includedUsagePeriod: "WEEKLY",
      includedUsageResetsAt: "invalid",
    }).windows.find((window) => window.id === "totalPercentUsed");
    expect(missingClock?.kind).toBe("weekly");
    expect(missingClock?.resetsAt).toBeUndefined();
    expect(missingClock?.windowDurationMins).toBeUndefined();

    const shortBillingPeriod = {
      ...response,
      billingCycleEnd: String(Date.parse("2026-09-08T00:00:00.000Z")),
    };
    for (const includedUsagePeriod of ["MONTHLY", "INCLUDED_USAGE_PERIOD_MONTHLY", 1]) {
      expect(
        cursorUsageResponseToLimits(shortBillingPeriod, checkedAt, {
          includedUsagePeriod,
        }).windows.find((window) => window.id === "totalPercentUsed")?.kind,
      ).toBe("monthly");
    }
  });

  it("omits the cycle length when the start is missing or invalid", () => {
    for (const billingCycleStart of [undefined, "", "0", "not-a-number", "1796637847072"]) {
      expect(
        cursorUsageResponseToLimits(
          {
            billingCycleStart,
            billingCycleEnd: "1796637847072",
            planUsage: { totalPercentUsed: 40 },
          },
          checkedAt,
        ).windows,
      ).toEqual([
        {
          id: "totalPercentUsed",
          kind: "monthly",
          label: "Overall",
          usedPercent: 40,
          resetsAt: "2026-12-07T10:04:07.072Z",
        },
      ]);
    }
  });

  it("retains unified totals for account aggregation", () => {
    const windows = cursorUsageResponseToLimits(
      { planUsage: { totalPercentUsed: 1.77, autoPercentUsed: 1.77 } },
      checkedAt,
    ).windows;
    expect(windows.map((window) => window.id)).toEqual(["autoPercentUsed", "totalPercentUsed"]);
    expect(
      cursorUsageResponseToLimits(
        { planUsage: { totalPercentUsed: 100, apiPercentUsed: 100 } },
        checkedAt,
      ).windows.map((window) => window.id),
    ).toEqual(["apiPercentUsed", "totalPercentUsed"]);
  });

  it("does not invent unused allowance for absent buckets", () => {
    expect(cursorUsageResponseToLimits({ planUsage: {} }, checkedAt).unavailable?.reason).toBe(
      "unsupported",
    );
    expect(
      cursorUsageResponseToLimits({ planUsage: { totalPercentUsed: 0 } }, checkedAt).windows,
    ).toEqual([{ id: "totalPercentUsed", kind: "monthly", label: "Overall", usedPercent: 0 }]);
    expect(
      cursorUsageResponseToLimits({ planUsage: { totalPercentUsed: 150 } }, checkedAt).windows,
    ).toEqual([{ id: "totalPercentUsed", kind: "monthly", label: "Overall", usedPercent: 100 }]);
  });

  it.effect("requires explicit credentials and accepts an auth token", () =>
    Effect.gen(function* () {
      for (const token of [undefined, "explicit-token"]) {
        const limits = yield* readCursorUsageLimits(
          { apiEndpoint: "" },
          token ? { CURSOR_AUTH_TOKEN: token } : {},
        ).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              expect(token).toBe("explicit-token");
              expect(request.headers.authorization).toBe("Bearer explicit-token");
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ planUsage: { totalPercentUsed: 10 } }),
                ),
              );
            }),
          ),
        );
        if (token) expect(limits.windows[0]?.usedPercent).toBe(10);
        else expect(limits.unavailable?.reason).toBe("unsupported");
      }
    }),
  );

  it.effect("reports failed requests without exposing credentials or response bodies", () =>
    Effect.gen(function* () {
      const limits = yield* readCursorUsageLimits(
        { apiEndpoint: "" },
        { CURSOR_AUTH_TOKEN: "private-token" },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("private response", { status: 401 }),
              ),
            ),
          ),
        ),
      );
      expect(limits.unavailable).toEqual({
        reason: "probeFailed",
        message: "Cursor could not read usage limits.",
      });
    }),
  );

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
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo",
          "Bearer api-key-access-token",
        ],
      ]);
      expect(limits.windows[0]?.usedPercent).toBe(37);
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

  it.effect("reads the prefixed wire cadence and plan name, and tolerates a slow plan lookup", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const reset = DateTime.toEpochMillis(yield* DateTime.now) + 3_600_000;
      const limits = yield* readCursorUsageLimits(
        { apiEndpoint: "" },
        { CURSOR_AUTH_TOKEN: "token" },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requests.push(request.url);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/GetPlanInfo")
                  ? Response.json({
                      planInfo: {
                        planName: "Super",
                        includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
                        includedUsageResetsAt: String(reset),
                      },
                    })
                  : Response.json({ planUsage: { totalPercentUsed: 12 } }),
              ),
            );
          }),
        ),
      );
      expect(requests).toEqual([
        "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
        "https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo",
      ]);
      expect(limits.windows[0]?.usedPercent).toBe(12);
      expect(limits.plan).toBe("Super");
      expect(limits.windows[0]).toMatchObject({
        kind: "weekly",
        resetsAt: DateTime.formatIso(DateTime.makeUnsafe(reset)),
        windowDurationMins: 10_080,
      });

      const degraded = yield* readCursorUsageLimits(
        { apiEndpoint: "" },
        { CURSOR_AUTH_TOKEN: "token" },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            request.url.endsWith("/GetPlanInfo")
              ? Effect.never
              : Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({ planUsage: { totalPercentUsed: 12 } }),
                  ),
                ),
          ),
        ),
        Effect.forkChild,
        Effect.tap(() => TestClock.adjust("5 seconds")),
        Effect.flatMap(Fiber.join),
      );
      expect(degraded.windows[0]?.usedPercent).toBe(12);
      expect(degraded.plan).toBeUndefined();
    }),
  );
  it.effect("keeps usage after a slow API-key exchange and a stalled optional plan lookup", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const read = readCursorUsageLimits({ apiEndpoint: "" }, { CURSOR_API_KEY: "api-key" }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const method = request.url.split("/").at(-1) ?? "";
            requests.push(method);
            if (method === "exchange_user_api_key") {
              return Effect.sleep("6 seconds").pipe(
                Effect.as(
                  HttpClientResponse.fromWeb(request, Response.json({ accessToken: "token" })),
                ),
              );
            }
            if (method === "GetPlanInfo") return Effect.never;
            expect(method).toBe("GetCurrentPeriodUsage");
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ planUsage: { totalPercentUsed: 37 } }),
              ),
            );
          }),
        ),
      );
      const fiber = yield* Effect.forkChild(read);
      yield* TestClock.adjust("10 seconds");
      const limits = yield* Fiber.join(fiber);
      expect(requests).toEqual(["exchange_user_api_key", "GetCurrentPeriodUsage", "GetPlanInfo"]);
      expect(limits.windows[0]?.usedPercent).toBe(37);
      expect(limits.plan).toBeUndefined();
      expect(limits.unavailable).toBeUndefined();
    }),
  );
});
