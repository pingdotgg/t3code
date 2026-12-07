import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { cursorUsageResponseToLimits, readCursorUsageLimits } from "./usageLimits.ts";

function jwtWithPayload(payload: unknown, signature = "signature"): string {
  return `header.${Base64Url.encode(JSON.stringify(payload))}.${signature}`;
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
    }),
  );

  it.effect("fingerprints the access token's account so linked environments share one row", () =>
    Effect.gen(function* () {
      const accessTokens: Record<string, string> = {
        "Bearer key-a": jwtWithPayload({ sub: "auth0|same", exp: 4102444800 }, "sig-a"),
        "Bearer key-b": jwtWithPayload({ sub: "auth0|same", exp: 4102449999 }, "sig-b"),
        "Bearer key-other": jwtWithPayload({ sub: "auth0|other" }, "sig-c"),
      };
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              request.url.endsWith("/auth/exchange_user_api_key")
                ? { accessToken: accessTokens[request.headers.authorization ?? ""] }
                : { planUsage: { totalPercentUsed: 85 } },
            ),
          ),
        ),
      );
      const fingerprint = (environment: NodeJS.ProcessEnv) =>
        readCursorUsageLimits({ apiEndpoint: "" }, environment).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provide(NodeCrypto.layer),
          Effect.map((limits) => limits.credentialFingerprint),
        );

      const a = yield* fingerprint({ CURSOR_API_KEY: "key-a" });
      expect(a).toMatch(/^account:[0-9a-f]{64}$/);
      expect(yield* fingerprint({ CURSOR_API_KEY: "key-b" })).toBe(a);
      expect(yield* fingerprint({ CURSOR_API_KEY: "key-other" })).not.toBe(a);
      expect(
        yield* fingerprint({ CURSOR_AUTH_TOKEN: jwtWithPayload({ exp: 4102444800 }) }),
      ).toBeUndefined();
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
