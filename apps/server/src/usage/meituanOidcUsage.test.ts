import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";

import {
  MEITUAN_OIDC_AUDIENCE_CATPAW,
  MEITUAN_OIDC_AUDIENCE_FRIDAY,
  type MeituanOidcServiceShape,
} from "../meituan/MeituanOidcService.ts";
import { readMeituanOidcAccounts } from "./meituanOidcUsage.ts";

it.effect("reads CatPaw and FRIDAY accounts concurrently when both fall back to mtcurl", () =>
  Effect.gen(function* () {
    const bothStarted = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const exchangedAudiences: Array<string> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const oidc: MeituanOidcServiceShape = {
      readStatus: Effect.succeed({ authenticated: true, modifiedAt: null, mis: null }),
      refreshRootSession: Effect.succeed(false),
      tokenExchange: (audience) =>
        Effect.sync(() => {
          exchangedAudiences.push(audience);
          return null;
        }),
      invalidateAudience: () => Effect.void,
      syncMcmToken: Effect.succeed(false),
      startLoginSession: Effect.die("unused"),
      fetchWithMtcurl: (input) =>
        Effect.gen(function* () {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (inFlight === 2) yield* Deferred.succeed(bothStarted, undefined);
          yield* Deferred.await(release);
          inFlight -= 1;
          if (input.url.includes("/api/console/credit-hub/personal/quota")) {
            return {
              status: 200,
              body: JSON.stringify({
                code: 0,
                data: { configured: true, allocatedQuota: 100, usedAmount: 25 },
              }),
            };
          }
          if (input.url.includes("/cockpit/personalTenant/personalInfo")) {
            return { status: 200, body: JSON.stringify({ code: 200, data: { tenantId: "t-1" } }) };
          }
          if (input.url.includes("/cockpit/usage/user/info")) {
            return {
              status: 200,
              body: JSON.stringify({
                code: 200,
                data: [{ productType: 99, initialQuota: 100, usedQuota: 50 }],
              }),
            };
          }
          return null;
        }),
      startKeepalive: Effect.void,
    };

    const unusedHttp = HttpClient.make(() => Effect.die("unused"));
    const fiber = yield* readMeituanOidcAccounts({
      http: unusedHttp,
      oidc,
      catpawBaseUrl: "https://catpaw.test",
      fridayBaseUrl: "https://friday.test",
    }).pipe(Effect.forkChild);

    yield* Deferred.await(bothStarted).pipe(Effect.timeout("2 seconds"));
    yield* Deferred.succeed(release, undefined);
    const accounts = yield* Fiber.join(fiber);

    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(exchangedAudiences).toContain(MEITUAN_OIDC_AUDIENCE_CATPAW);
    expect(exchangedAudiences).toContain(MEITUAN_OIDC_AUDIENCE_FRIDAY);
    expect(accounts.map((account) => account.id)).toEqual(["catpaw-personal", "friday-personal"]);
    expect(accounts[0]?.status).toBe("ok");
    expect(accounts[0]?.windows[0]?.usedPercent).toBe(25);
    expect(accounts[1]?.status).toBe("ok");
    expect(accounts[1]?.windows[0]?.usedPercent).toBe(50);
  }),
);

it.effect("caches FRIDAY tenantId across refreshes and refreshes once on invalid quota", () =>
  Effect.gen(function* () {
    let personalInfoCalls = 0;
    let currentTenant = "t-1";
    const oidc: MeituanOidcServiceShape = {
      readStatus: Effect.succeed({ authenticated: true, modifiedAt: null, mis: null }),
      refreshRootSession: Effect.succeed(false),
      tokenExchange: () => Effect.succeed(null),
      invalidateAudience: () => Effect.void,
      syncMcmToken: Effect.succeed(false),
      startLoginSession: Effect.die("unused"),
      fetchWithMtcurl: (input) =>
        Effect.sync(() => {
          if (input.url.includes("/api/console/credit-hub/personal/quota")) {
            return {
              status: 200,
              body: JSON.stringify({
                code: 0,
                data: { configured: true, allocatedQuota: 100, usedAmount: 10 },
              }),
            };
          }
          if (input.url.includes("/cockpit/personalTenant/personalInfo")) {
            personalInfoCalls += 1;
            return {
              status: 200,
              body: JSON.stringify({ code: 200, data: { tenantId: currentTenant } }),
            };
          }
          if (input.url.includes("/cockpit/usage/user/info")) {
            if (!input.url.includes(`tenantId=${currentTenant}`)) {
              return { status: 200, body: JSON.stringify({ code: 500, data: null }) };
            }
            return {
              status: 200,
              body: JSON.stringify({
                code: 200,
                data: [{ productType: 99, initialQuota: 100, usedQuota: 40 }],
              }),
            };
          }
          return null;
        }),
      startKeepalive: Effect.void,
    };

    const unusedHttp = HttpClient.make(() => Effect.die("unused"));
    const args = {
      http: unusedHttp,
      oidc,
      catpawBaseUrl: "https://catpaw.test",
      fridayBaseUrl: "https://friday.test",
    };

    const first = yield* readMeituanOidcAccounts(args);
    const second = yield* readMeituanOidcAccounts(args);
    expect(first[1]?.status).toBe("ok");
    expect(second[1]?.status).toBe("ok");
    expect(personalInfoCalls).toBe(1);

    currentTenant = "t-2";
    const third = yield* readMeituanOidcAccounts(args);
    expect(third[1]?.status).toBe("ok");
    expect(third[1]?.windows[0]?.usedPercent).toBe(40);
    expect(personalInfoCalls).toBe(2);
  }),
);
