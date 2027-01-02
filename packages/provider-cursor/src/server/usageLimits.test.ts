import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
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
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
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
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("merges one Cursor login across linked environments without an email", () =>
    Effect.gen(function* () {
      const users: Record<string, string> = {
        "duke-key": "auth0|user_shared",
        "miniplex-key": "auth0|user_shared",
        "other-key": "auth0|user_other",
      };
      const read = (apiKey: string, environment: Record<string, string> = {}) =>
        readCursorUsageLimits({ apiEndpoint: "" }, { CURSOR_API_KEY: apiKey, ...environment }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              const key = request.headers.authorization?.replace("Bearer ", "") ?? "";
              const claims = Buffer.from(JSON.stringify({ sub: users[key], key })).toString(
                "base64url",
              );
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    request.url.endsWith("/auth/exchange_user_api_key")
                      ? { accessToken: `header.${claims}.signature` }
                      : { planUsage: { totalPercentUsed: 96 } },
                  ),
                ),
              );
            }),
          ),
        );
      const [duke, miniplex, other] = yield* Effect.all([
        read("duke-key"),
        read("miniplex-key"),
        read("other-key"),
      ]);
      expect(duke.credentialFingerprint).toMatch(/^account:[0-9a-f]{64}$/);
      const otherToken = `header.${Buffer.from(JSON.stringify({ sub: users["other-key"] })).toString("base64url")}.signature`;
      const mixed = yield* read("duke-key", { CURSOR_AUTH_TOKEN: otherToken });
      expect(mixed.credentialFingerprint).toBeUndefined();
      expect(JSON.stringify([duke, other])).not.toContain("user_");

      const provider = (usageLimits: ServerProviderUsageLimits, email?: string) => ({
        instanceId: ProviderInstanceId.make("grok_build_2"),
        driver: ProviderDriverKind.make("cursor"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready" as const,
        auth: { status: "authenticated" as const, ...(email ? { email } : {}) },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits,
      });
      const accounts = (
        second: ServerProviderUsageLimits,
        emails: { duke?: string; miniplex?: string } = {},
      ) =>
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("duke"),
              {
                entry: { target: { label: "Duke" } },
                serverConfig: { providers: [provider(duke, emails.duke)] },
              },
            ],
            [
              EnvironmentId.make("miniplex"),
              {
                entry: { target: { label: "Miniplex" } },
                serverConfig: { providers: [provider(second, emails.miniplex)] },
              },
            ],
          ]),
        );
      expect(accounts(miniplex)).toHaveLength(1);
      expect(accounts(miniplex, { duke: "alice@example.com" })).toHaveLength(1);
      expect(accounts(miniplex, { miniplex: "alice@example.com" })).toHaveLength(1);
      expect(accounts(other, { duke: "alice@example.com" })).toHaveLength(2);
      expect(accounts(other)).toHaveLength(2);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});
