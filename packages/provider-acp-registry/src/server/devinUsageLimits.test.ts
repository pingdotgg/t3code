import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";

import {
  devinUserStatusToLimits,
  parseDevinCredentials,
  readDevinUsageLimits,
} from "./devinUsageLimits.ts";

// Redacted from a real GetUserStatus response; irrelevant fields omitted.
const QUOTA_RESPONSE = {
  userStatus: {
    email: "dev@example.com",
    planStatus: {
      planInfo: {
        planName: "Max",
        billingStrategy: "BILLING_STRATEGY_QUOTA",
        hideDailyQuota: true,
        monthlyPromptCredits: -1,
        devinInfo: { webappHost: "app.devin.ai" },
      },
      planStart: "2026-11-20T10:41:55Z",
      planEnd: "2026-12-17T08:00:00Z",
      availablePromptCredits: -1,
      dailyQuotaRemainingPercent: 100,
      weeklyQuotaRemainingPercent: 94,
      overageBalanceMicros: -807325,
      dailyQuotaResetAtUnix: 1796803200,
      weeklyQuotaResetAtUnix: 1797148800,
    },
  },
} as const;

describe("Devin usage limits", () => {
  const checkedAt = "2026-09-16T00:00:00.000Z";

  it("maps a quota plan to a weekly window with its reset", () => {
    const limits = devinUserStatusToLimits(QUOTA_RESPONSE, checkedAt);
    expect(limits.windows).toEqual([
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 6,
        resetsAt: "2026-12-13T08:00:00.000Z",
        windowDurationMins: 10_080,
      },
    ]);
    expect(limits.externalUsage).toEqual({
      label: "Manage usage",
      url: "https://app.devin.ai/settings/usage",
    });
  });

  it("adds the daily window when the plan does not hide it", () => {
    const limits = devinUserStatusToLimits(
      {
        userStatus: {
          planStatus: {
            ...QUOTA_RESPONSE.userStatus.planStatus,
            planInfo: { ...QUOTA_RESPONSE.userStatus.planStatus.planInfo, hideDailyQuota: false },
          },
        },
      },
      checkedAt,
    );
    expect(limits.windows).toEqual([
      {
        id: "daily",
        kind: "session",
        label: "Daily",
        usedPercent: 0,
        resetsAt: "2026-12-09T08:00:00.000Z",
        windowDurationMins: 1_440,
      },
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 6,
        resetsAt: "2026-12-13T08:00:00.000Z",
        windowDurationMins: 10_080,
      },
    ]);
  });

  it("maps a credits plan to the monthly window", () => {
    const limits = devinUserStatusToLimits(
      {
        userStatus: {
          planStatus: {
            planInfo: { monthlyPromptCredits: 1000 },
            planEnd: "2026-12-17T08:00:00Z",
            availablePromptCredits: 250,
          },
        },
      },
      checkedAt,
    );
    expect(limits.windows).toEqual([
      {
        id: "credits",
        kind: "monthly",
        label: "Credits",
        usedPercent: 75,
        resetsAt: "2026-12-17T08:00:00Z",
      },
    ]);
  });

  it("fingerprints the account by userId, then email, then nothing", () => {
    const base = {
      weeklyQuotaRemainingPercent: 94,
      weeklyQuotaResetAtUnix: 1797148800,
    } as const;
    const withUser = (userStatus: object) =>
      devinUserStatusToLimits({ userStatus: { planStatus: base, ...userStatus } }, checkedAt);
    expect(withUser({ userId: "user-123", email: "Dev@Example.com" }).credentialFingerprint).toBe(
      "devin:user-123",
    );
    expect(withUser({ email: "Dev@Example.com" }).credentialFingerprint).toBe(
      "devin:dev@example.com",
    );
    expect(withUser({}).credentialFingerprint).toBeUndefined();
  });

  it("decodes string-encoded protobuf int64 fields", () => {
    const limits = devinUserStatusToLimits(
      {
        userStatus: {
          planStatus: {
            weeklyQuotaRemainingPercent: "94",
            weeklyQuotaResetAtUnix: "1797148800",
          },
        },
      },
      checkedAt,
    );
    expect(limits.windows[0]?.usedPercent).toBe(6);
    expect(limits.windows[0]?.resetsAt).toBe("2026-12-13T08:00:00.000Z");
  });

  it("reports unsupported when nothing is usable", () => {
    expect(devinUserStatusToLimits({}, checkedAt).unavailable?.reason).toBe("unsupported");
    expect(devinUserStatusToLimits({ userStatus: { planStatus: {} } }, checkedAt).windows).toEqual(
      [],
    );
  });

  it("parses the flat credentials file", () => {
    const credentials = parseDevinCredentials(
      [
        'windsurf_api_key = "ws-key-123"',
        'api_server_url = "https://server.codeium.com"',
        'devin_webapp_host = "app.devin.ai"',
        'devin_api_url = "https://api.devin.ai"',
        "",
        "# a comment",
        'unrelated = "x"',
      ].join("\n"),
    );
    expect(credentials).toEqual({
      windsurfApiKey: "ws-key-123",
      apiServerUrl: "https://server.codeium.com",
      devinWebappHost: "app.devin.ai",
      devinApiUrl: "https://api.devin.ai",
    });
    expect(
      parseDevinCredentials('api_server_url = "https://server.codeium.com"').windsurfApiKey,
    ).toBeUndefined();
  });
});

describe("readDevinUsageLimits", () => {
  const noHttp = Effect.provideService(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP request")),
  );

  it.live("reports unsupported with a sign-in message when no credentials exist", () =>
    Effect.gen(function* () {
      const limits = yield* readDevinUsageLimits({ XDG_DATA_HOME: "/nonexistent-t3code-test" });
      expect(limits.unavailable).toEqual({
        reason: "unsupported",
        message: "Sign in to Devin to see usage limits.",
      });
      expect(limits.windows).toEqual([]);
    }).pipe(noHttp, Effect.provide(NodeServices.layer)),
  );
});
