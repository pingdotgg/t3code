import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { cursorUsageResponseToLimits, readCursorUsageLimits } from "./usageLimits.ts";

function jwtWithPayload(payload: unknown, signature = "signature"): string {
  return `header.${Base64Url.encode(JSON.stringify(payload))}.${signature}`;
}

function cursorProvider(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("cursor"),
    driver: ProviderDriverKind.make("cursor"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", type: "browser", label: "Grok Build account" },
    checkedAt: usageLimits.checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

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
        Effect.provide(NodeCrypto.layer),
      );
      expect(requests).toEqual([
        ["https://api2.cursor.sh/auth/exchange_user_api_key", "Bearer api-key"],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          "Bearer api-key-access-token",
        ],
      ]);
      expect(limits.windows[0]?.usedPercent).toBe(37);
      expect(limits.credentialFingerprint).toBeUndefined();
    }),
  );

  it.effect(
    "fingerprints the JWT subject so linked environments sharing a Cursor account without an email collapse into one row",
    () =>
      Effect.gen(function* () {
        const exchangedTokens: Record<string, string> = {
          "Bearer key-env-a": jwtWithPayload({ sub: "auth0|user-same", exp: 4102444800 }, "sig-a"),
          "Bearer key-env-b": jwtWithPayload({ sub: "auth0|user-same", exp: 4102449999 }, "sig-b"),
          "Bearer key-other": jwtWithPayload({ sub: "auth0|user-other", exp: 4102444800 }, "sig-c"),
        };
        const client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                request.url.endsWith("/auth/exchange_user_api_key")
                  ? { accessToken: exchangedTokens[request.headers.authorization ?? ""] }
                  : {
                      billingCycleEnd: "1789876386000",
                      planUsage: { totalPercentUsed: 85 },
                    },
              ),
            ),
          ),
        );
        const read = (environment: NodeJS.ProcessEnv) =>
          readCursorUsageLimits({ apiEndpoint: "" }, environment).pipe(
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.provide(NodeCrypto.layer),
          );

        const envALimits = yield* read({ CURSOR_API_KEY: "key-env-a" });
        const envBLimits = yield* read({ CURSOR_API_KEY: "key-env-b" });
        const authTokenLimits = yield* read({
          CURSOR_AUTH_TOKEN: jwtWithPayload({ sub: "auth0|user-same" }, "sig-direct"),
        });
        const otherAccountLimits = yield* read({ CURSOR_API_KEY: "key-other" });
        const missingSubLimits = yield* read({
          CURSOR_AUTH_TOKEN: jwtWithPayload({ exp: 4102444800 }),
        });

        expect(envALimits.credentialFingerprint).toMatch(/^account:[0-9a-f]{64}$/);
        expect(envALimits.credentialFingerprint).not.toContain("auth0|user-same");
        expect(envBLimits.credentialFingerprint).toBe(envALimits.credentialFingerprint);
        expect(authTokenLimits.credentialFingerprint).toBe(envALimits.credentialFingerprint);
        expect(otherAccountLimits.credentialFingerprint).toMatch(/^account:[0-9a-f]{64}$/);
        expect(otherAccountLimits.credentialFingerprint).not.toBe(envALimits.credentialFingerprint);
        expect(missingSubLimits.credentialFingerprint).toBeUndefined();
        expect(missingSubLimits.windows[0]?.usedPercent).toBe(85);

        const sameAccount = collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: [cursorProvider(envALimits)] },
              },
            ],
            [
              EnvironmentId.make("env-b"),
              {
                entry: { target: { label: "Desktop" } },
                serverConfig: { providers: [cursorProvider(envBLimits)] },
              },
            ],
          ]),
        );
        expect(sameAccount).toHaveLength(1);
        expect(sameAccount[0]?.environments).toEqual([
          { environmentId: EnvironmentId.make("env-a"), label: "Laptop" },
          { environmentId: EnvironmentId.make("env-b"), label: "Desktop" },
        ]);

        const differentAccounts = collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                entry: { target: { label: "Laptop" } },
                serverConfig: { providers: [cursorProvider(envALimits)] },
              },
            ],
            [
              EnvironmentId.make("env-b"),
              {
                entry: { target: { label: "Desktop" } },
                serverConfig: { providers: [cursorProvider(otherAccountLimits)] },
              },
            ],
          ]),
        );
        expect(differentAccounts).toHaveLength(2);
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
          Effect.provide(NodeCrypto.layer),
        );
        expect(limits.unavailable?.reason).toBe("unsupported");
        expect(limits.unavailable?.message).toContain("default Cursor endpoint");
      }
    }),
  );
});
