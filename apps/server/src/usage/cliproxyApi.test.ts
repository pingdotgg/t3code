import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeCliproxyApi } from "./cliproxyApi.ts";

const config = {
  kind: "cliproxy",
  url: "http://hub.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;
const accounts = [
  {
    id: "first.json",
    auth_index: "a",
    provider: "codex",
    email: "first@example.com",
    id_token: { chatgpt_account_id: "account-a" },
  },
  {
    id: "second.json",
    auth_index: "b",
    provider: "codex",
    email: "second@example.com",
    id_token: { chatgpt_account_id: "account-b" },
  },
];
const credit = (id: string, expires_at = "2099-01-01T00:00:00Z") => ({
  id,
  expires_at,
  status: "available",
  reset_type: "codex_rate_limits",
});
const RequestBody = Schema.Struct({
  auth_index: Schema.String,
  method: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  header: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  data: Schema.optional(Schema.String),
});
type RequestBody = typeof RequestBody.Type;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestBody));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function fixture(
  options: {
    accounts?: Array<{
      id: string;
      auth_index: string;
      provider: string;
      email?: string;
      disabled?: boolean;
      status?: string | null;
      status_message?: string | null;
      unavailable?: boolean | null;
      last_refresh?: string | number | null;
      modtime?: string | number | null;
      updated_at?: string | number | null;
      project_id?: string;
      id_token?: { chatgpt_account_id: string; plan_type?: string; chatgpt_plan_type?: string };
    }>;
    upstream?: (request: RequestBody) => {
      status: number;
      body: unknown;
      header?: Record<string, unknown> | null;
      delayMs?: number;
      /** Return an HTTP response directly from /v0/management/api-call instead of wrapping in JSON. */
      directHttpStatus?: number;
      directHttpHeaders?: Record<string, string>;
    };
    cooldownStatus?: number;
    models?: (name: string) => Response;
  } = {},
) {
  const requests: Array<{ path: string; body?: RequestBody }> = [];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      expect(request.headers.authorization).toBe("Bearer management-secret");
      const path = new URL(request.url).pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequest(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({ path, ...(body ? { body } : {}) });
      if (path.endsWith("/auth-files/models"))
        return HttpClientResponse.fromWeb(
          request,
          options.models?.(new URL(request.url).searchParams.get("name")!) ??
            Response.json({}, { status: 404 }),
        );
      if (path.endsWith("/auth-files"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ files: options.accounts ?? accounts }),
        );
      if (path.endsWith("/reset-quota"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({}, { status: options.cooldownStatus ?? 200 }),
        );
      expect(path).toMatch(/\/v0\/management\/api-call$/);
      expect(body?.header?.Authorization).toBe("Bearer $TOKEN$");
      const upstream = options.upstream?.(body!) ?? {
        status: 200,
        body: body?.url?.endsWith("/consume")
          ? { code: "reset" }
          : body?.url?.endsWith("/rate-limit-reset-credits")
            ? {
                credits: [
                  credit("later", "2099-02-01T00:00:00Z"),
                  credit("first"),
                  credit("expired", "2000-01-01T00:00:00Z"),
                  { ...credit("used"), status: "redeemed" },
                ],
              }
            : {
                plan_type: "pro",
                rate_limit: {
                  secondary_window: {
                    used_percent: 78,
                    reset_at: 4070908800,
                    reset_after_seconds: 60,
                    limit_window_seconds: 604800,
                  },
                },
              },
      };
      if (upstream.delayMs) yield* Effect.sleep(upstream.delayMs);
      if (upstream.directHttpStatus !== undefined) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(encodeJson(upstream.body), {
            status: upstream.directHttpStatus,
            headers: {
              "Content-Type": "application/json",
              ...upstream.directHttpHeaders,
            },
          }),
        );
      }
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          status_code: upstream.status,
          ...(upstream.header === undefined ? {} : { header: upstream.header }),
          body: encodeJson(upstream.body),
        }),
      );
    }),
  );
  return {
    requests,
    api: makeCliproxyApi.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provide(NodeCrypto.layer),
    ),
  };
}

describe("CLIProxyAPI hub failures", () => {
  it.effect("does not follow a redirect from the hub", () =>
    Effect.gen(function* () {
      const redirectModes: Array<string | undefined> = [];
      // Stands in for fetch: following the hub's redirect would reach a host that answers.
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        redirectModes.push(init?.redirect);
        if (init?.redirect === "error") throw new TypeError("fetch failed");
        return Response.json({ files: [] });
      };
      const api = yield* makeCliproxyApi.pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provide(NodeCrypto.layer),
      );
      yield* Effect.flip(api.readAccounts(config));
      expect(redirectModes).toEqual(["error"]);
    }),
  );
});

describe("CLIProxyAPI built-in management API", () => {
  it.effect(
    "reads both accounts and their earliest unexpired credits without plugin endpoints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        const test = fixture();
        const api = yield* test.api;
        const { accounts: result } = yield* api.readAccounts(config);
        expect(result.map((account) => account.usageLimits.resetCredits)).toEqual([
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
        ]);
        expect(result[0]?.usageLimits.windows).toMatchObject([
          {
            id: "secondary",
            usedPercent: 78,
            kind: "weekly",
            resetsAt: "2099-01-01T00:00:00.000Z",
          },
        ]);
        const calls = test.requests.filter((request) => request.body?.url);
        expect(calls.map((request) => request.body?.auth_index).sort()).toEqual([
          "a",
          "a",
          "b",
          "b",
        ]);
        expect(
          calls.find((request) => request.body?.auth_index === "b")?.body?.header?.[
            "Chatgpt-Account-Id"
          ],
        ).toBe("account-b");
      }),
  );

  it.effect("names the models the hub routes to each account, when the hub lists them", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [...accounts, { ...accounts[1]!, id: "third.json", auth_index: "c" }],
        models: (name) =>
          name === "first.json"
            ? Response.json({ models: [{ id: "gpt-5.6-sol" }, { id: " " }] })
            : name === "third.json"
              ? Response.json({ models: [] })
              : Response.json({}, { status: 404 }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result.map((account) => account.models)).toEqual([["gpt-5.6-sol"], undefined, []]);
      expect(result[1]?.usageLimits.windows).toHaveLength(1);
    }),
  );

  it.effect.each([
    "https://tools.test/cliproxy",
    "https://tools.test/cliproxy/management.html",
    "https://tools.test/cliproxy/management.html?tab=accounts",
  ])("keeps the path of a hub served under a prefix: %s", (url) =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) => request.path.startsWith("/cliproxy/v0/management/")),
      ).toBe(true);
    }),
  );

  it.effect("anchors relative resets to the usage response even when credits fail later", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1788710400000);
      const test = fixture({
        upstream: (request) =>
          request.url?.endsWith("rate-limit-reset-credits")
            ? { status: 503, delayMs: 1500, body: { token: "do-not-publish" } }
            : {
                status: 200,
                delayMs: 375,
                body: {
                  rate_limit: {
                    primary_window: { used_percent: 12, reset_after_seconds: 3600 },
                    secondary_window: {
                      used_percent: 45,
                      reset_at: null,
                      reset_after_seconds: 86400,
                    },
                  },
                },
              },
      });
      const api = yield* test.api;
      const read = yield* Effect.forkChild(api.readAccounts(config));
      yield* TestClock.adjust(1500);
      const { accounts: result } = yield* Fiber.join(read);
      expect(result[0]?.usageLimits.checkedAt).toBe("2026-09-06T16:00:00.000Z");
      expect(result[0]?.usageLimits.windows).toMatchObject([
        { id: "primary", usedPercent: 12, resetsAt: "2026-09-06T17:00:00.375Z" },
        { id: "secondary", usedPercent: 45, resetsAt: "2026-09-07T16:00:00.375Z" },
      ]);
      expect(result[0]?.usageLimits.resetCredits).toBeUndefined();
    }),
  );

  it.effect("isolates a failed account and never publishes upstream error bodies", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.auth_index === "a"
            ? { status: 401, body: { token: "do-not-publish" } }
            : {
                status: 200,
                body: request.url?.endsWith("rate-limit-reset-credits")
                  ? { credits: [] }
                  : {
                      rate_limit: {
                        primary_window: { used_percent: 12, reset_after_seconds: "bad" },
                      },
                    },
              },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toEqual({
        reason: "probeFailed",
        message: "The provider refused the hub request (HTTP 401).",
      });
      expect(result[1]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(result[1]?.usageLimits.windows[0]?.resetsAt).toBeUndefined();
      expect(encodeJson(result)).not.toContain("do-not-publish");
    }),
  );

  it.effect("maps Claude scoped windows without a scheduler plugin", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        // The usage endpoint answers 429 to requests without a Claude Code user agent.
        upstream: (request) => ({
          status: request.header?.["User-Agent"]?.startsWith("claude-code/") ? 200 : 429,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
            limits: [
              {
                kind: "weekly_scoped",
                percent: 80,
                resets_at: null,
                scope: { model: { display_name: "Fable" } },
              },
            ],
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["seven_day", 50],
        ["seven_day_fable", 80],
      ]);
    }),
  );

  it.effect("reads an xAI account as Grok with Grok CLI headers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "xai.json", auth_index: "x", provider: "xai", email: "x@example.com" }],
        upstream: () => ({
          status: 200,
          body: {
            config: {
              creditUsagePercent: 40,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2099-01-01T00:00:00Z" },
            },
          },
        }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ driver: "cursor", email: "x@example.com" });
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "subscription", kind: "weekly", usedPercent: 40 },
      ]);
      const call = test.requests.find((request) => request.body?.url)?.body;
      expect(call?.method).toBe("GET");
      expect(call?.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      expect(call?.header).toMatchObject({
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": expect.any(String),
        "User-Agent": expect.stringMatching(/^grok-cli\//),
      });
    }),
  );

  it.effect("pins redemption to the displayed credit and clears only that account's cooldown", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      const redemptions = test.requests.filter((request) =>
        request.body?.url?.endsWith("/consume"),
      );
      expect(redemptions).toHaveLength(2);
      expect(redemptions[0]?.body?.data).toBe(redemptions[1]?.body?.data);
      expect(redemptions[0]?.body?.data).toBe(
        encodeJson({
          redeem_request_id: "519d5243-011a-5b7b-91f3-44d85f095705",
          credit_id: "credit-b",
        }),
      );
      expect(
        test.requests
          .filter((request) => request.path.endsWith("/reset-quota"))
          .map((request) => request.body?.auth_index),
      ).toEqual(["b", "b"]);
    }),
  );

  it.effect("skips disabled accounts and rejects redemption on them", () =>
    Effect.gen(function* () {
      const test = fixture({ accounts: [{ ...accounts[0]!, disabled: true }] });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({ accounts: [], unreadProviders: [] });
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect("names the providers of enabled accounts it cannot read", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kimi.json", auth_index: "k", provider: "kimi-ai" },
          { id: "gemini.json", auth_index: "g", provider: "antigravity" },
          { id: "other.json", auth_index: "o", provider: "kimi-ai" },
          { id: "off.json", auth_index: "x", provider: "qwen", disabled: true },
        ],
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({
        accounts: [],
        unreadProviders: ["antigravity", "kimi-ai"],
      });
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect(
    "backs off rate-limited accounts using Retry-After or capped fallback without blocking healthy siblings",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-29T06:00:00.000Z"));
        const hubAccounts = [
          { id: "claude-a.json", auth_index: "ca", provider: "claude", email: "a@example.com" },
          { id: "claude-b.json", auth_index: "cb", provider: "claude", email: "b@example.com" },
          { id: "codex-c.json", auth_index: "cc", provider: "codex", email: "c@example.com" },
        ];
        type UpstreamReply = {
          status: number;
          body: unknown;
          header?: Record<string, string | ReadonlyArray<string> | null> | null;
        };
        let claudeAReply: UpstreamReply = {
          status: 429,
          header: { "retry-after": ["3600"], "X-Nil-Slice": null },
          body: { error: { type: "rate_limit_error" } },
        };
        let claudeBReply: UpstreamReply = {
          status: 200,
          body: { five_hour: { utilization: 25, resets_at: null } },
        };
        let codexUsageReply: UpstreamReply = {
          status: 200,
          body: { rate_limit: { primary_window: { used_percent: 15 } } },
        };
        const test = fixture({
          accounts: hubAccounts,
          upstream: (request) => {
            if (request.auth_index === "ca" || request.auth_index === "ca-2") return claudeAReply;
            if (request.auth_index === "cb") return claudeBReply;
            if (request.url?.endsWith("/consume")) return { status: 200, body: { code: "reset" } };
            // Optional Codex credits 429 must not put the account into cooldown when /usage succeeds.
            return request.url?.endsWith("rate-limit-reset-credits")
              ? { status: 429, header: { "Retry-After": ["600"] }, body: {} }
              : codexUsageReply;
          },
        });
        const callsFor = (authIndex: string) =>
          test.requests.filter(
            (request) =>
              request.path.endsWith("/api-call") &&
              request.body?.auth_index === authIndex &&
              !request.body.url?.endsWith("rate-limit-reset-credits") &&
              !request.body.url?.endsWith("/consume"),
          ).length;

        const api = yield* test.api;
        const first = yield* api.readAccounts(config);
        expect(first.accounts[0]?.usageLimits.unavailable).toEqual({
          reason: "probeFailed",
          message:
            "The provider is rate-limiting usage checks for this account. T3 Code will retry after the cooldown.",
        });
        expect(first.accounts[1]?.usageLimits.windows[0]?.usedPercent).toBe(25);
        expect(first.accounts[2]?.usageLimits.windows[0]?.usedPercent).toBe(15);
        expect(callsFor("ca")).toBe(1);
        expect(callsFor("cb")).toBe(1);
        expect(callsFor("cc")).toBe(1);

        // During the 3600s Retry-After window, claude-a is skipped while siblings continue polling.
        yield* TestClock.adjust("59 minutes");
        yield* api.readAccounts(config);
        expect(callsFor("ca")).toBe(1);
        expect(callsFor("cb")).toBe(2);
        expect(callsFor("cc")).toBe(2);

        // At 60m, claude-a retries; a 2nd 429 with Retry-After: 0 falls back to 20m (attempt 2).
        // Meanwhile claude-b receives an IMF-fixdate 15m in the future.
        claudeAReply = { status: 429, header: { "Retry-After": ["0"] }, body: {} };
        claudeBReply = {
          status: 429,
          header: { "Retry-After": ["Tue, 29 Dec 2026 07:15:00 GMT"] },
          body: {},
        };
        yield* TestClock.adjust("1 minute");
        yield* api.readAccounts(config);
        expect(callsFor("ca")).toBe(2);
        expect(callsFor("cb")).toBe(3);

        yield* TestClock.adjust("14 minutes");
        yield* api.readAccounts(config);
        expect(callsFor("ca")).toBe(2);
        expect(callsFor("cb")).toBe(3);

        // At +15m, claude-b retries; test obsolete RFC 850 HTTP-date (+5m -> 07:20 GMT).
        claudeBReply = {
          status: 429,
          header: { "Retry-After": ["Tuesday, 29-Dec-26 07:20:00 GMT"] },
          body: {},
        };
        yield* TestClock.adjust("1 minute");
        yield* api.readAccounts(config);
        expect(callsFor("ca")).toBe(2);
        expect(callsFor("cb")).toBe(4);

        // At +20m (07:20 GMT), both claude-a (20m fallback) and claude-b (RFC 850) retry.
        // claude-a gets 3rd 429 with no header -> 40m fallback; claude-b gets asctime +5m -> 07:25 GMT.
        claudeAReply = { status: 429, header: null, body: {} };
        claudeBReply = {
          status: 429,
          header: { "Retry-After": ["Tue Dec 29 07:25:00 2026"] },
          body: {},
        };
        yield* TestClock.adjust("5 minutes");
        yield* api.readAccounts(config);
        expect(callsFor("ca")).toBe(3);
        expect(callsFor("cb")).toBe(5);

        // At 07:25 GMT, claude-b retries and receives a huge Retry-After (10h), capped at 2h.
        claudeBReply = { status: 429, header: { "Retry-After": ["36000"] }, body: {} };
        yield* TestClock.adjust("5 minutes");
        yield* api.readAccounts(config);
        expect(callsFor("cb")).toBe(6);

        // At 07:59 GMT (39m after 07:20), claude-a is still in its 40m fallback.
        yield* TestClock.adjust("34 minutes");
        yield* api.readAccounts(config);
        expect(callsFor("ca")).toBe(3);

        // At 08:00 GMT (40m), claude-a retries; 4th 429 with past HTTP-date falls back to 60m cap.
        claudeAReply = {
          status: 429,
          header: { "Retry-After": ["Tue, 29 Dec 2026 07:00:00 GMT"] },
          body: {},
        };
        yield* TestClock.adjust("1 minute");
        yield* api.readAccounts(config);
        expect(callsFor("ca")).toBe(4);

        // Rotating auth_index immediately clears claude-a's cooldown and allows recovery.
        hubAccounts[0] = { ...hubAccounts[0]!, auth_index: "ca-2" };
        claudeAReply = { status: 200, body: { five_hour: { utilization: 10, resets_at: null } } };
        const rotated = yield* api.readAccounts(config);
        expect(rotated.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(10);
        expect(callsFor("ca-2")).toBe(1);

        // At 09:24 GMT (119m after 07:25), claude-b is still inside its 2h Retry-After cap.
        yield* TestClock.adjust("84 minutes");
        yield* api.readAccounts(config);
        expect(callsFor("cb")).toBe(6);

        // At 09:25 GMT (120m), claude-b probes again and recovers.
        claudeBReply = { status: 200, body: { five_hour: { utilization: 30, resets_at: null } } };
        yield* TestClock.adjust("1 minute");
        const recovered = yield* api.readAccounts(config);
        expect(recovered.accounts[1]?.usageLimits.windows[0]?.usedPercent).toBe(30);
        expect(callsFor("cb")).toBe(7);

        // Successful Codex credit redemption clears a 429 cooldown for that account immediately.
        codexUsageReply = { status: 429, header: { "Retry-After": ["3600"] }, body: {} };
        const beforeConsume = callsFor("cc");
        yield* api.readAccounts(config);
        expect(callsFor("cc")).toBe(beforeConsume + 1);
        yield* api.readAccounts(config);
        expect(callsFor("cc")).toBe(beforeConsume + 1);
        codexUsageReply = {
          status: 200,
          body: { rate_limit: { primary_window: { used_percent: 0 } } },
        };
        expect(yield* api.consume(config, "codex-c.json", "credit-1")).toEqual({
          outcome: "reset",
        });
        const afterConsume = yield* api.readAccounts(config);
        expect(afterConsume.accounts[2]?.usageLimits.windows[0]?.usedPercent).toBe(0);
        expect(callsFor("cc")).toBe(beforeConsume + 2);
      }),
  );

  it.effect(
    "suppresses invalid-auth accounts without leaking status_message, while still polling quota-cooldown unavailable accounts",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-29T06:00:00.000Z"));
        const hubAccounts: Array<{
          id: string;
          auth_index: string;
          provider: string;
          email?: string;
          status?: string | null;
          status_message?: string | null;
          unavailable?: boolean | null;
          last_refresh?: string | null;
          modtime?: string | null;
        }> = [
          {
            id: "dead-auth.json",
            auth_index: "dead",
            provider: "claude",
            email: "dead@example.com",
            status: "error",
            status_message: "unauthorized (refresh token invalid) secret-rt-12345",
            unavailable: true,
            last_refresh: "2026-12-01T00:00:00Z",
          },
          {
            id: "quota-cooldown.json",
            auth_index: "cool",
            provider: "claude",
            email: "cool@example.com",
            status: "active",
            status_message: "quota cooldown",
            unavailable: true,
          },
          {
            id: "error-non-auth.json",
            auth_index: "nonauth",
            provider: "claude",
            email: "nonauth@example.com",
            status: "error",
            status_message: "upstream timeout",
            unavailable: true,
          },
          {
            id: "stale-401.json",
            auth_index: "s401",
            provider: "claude",
            email: "s401@example.com",
            status: "active",
            last_refresh: "2026-12-28T00:00:00Z",
            modtime: "2026-12-28T00:00:00Z",
          },
        ];
        let s401Status = 401;
        const test = fixture({
          accounts: hubAccounts,
          upstream: (request) => {
            if (request.auth_index === "s401") {
              return s401Status === 200
                ? { status: 200, body: { five_hour: { utilization: 12, resets_at: null } } }
                : { status: 401, body: { error: "secret-upstream-token" } };
            }
            return { status: 200, body: { five_hour: { utilization: 88, resets_at: null } } };
          },
        });
        const callsFor = (authIndex: string) =>
          test.requests.filter((request) => request.body?.auth_index === authIndex).length;

        const api = yield* test.api;
        const first = yield* api.readAccounts(config);
        // Dead-auth account was never polled upstream and never leaks status_message.
        expect(callsFor("dead")).toBe(0);
        expect(first.accounts[0]?.usageLimits.unavailable).toEqual({
          reason: "probeFailed",
          message:
            "The hub account's credentials are invalid or expired. Re-authenticate the account in the hub.",
        });
        expect(encodeJson(first)).not.toContain("secret-rt-12345");

        // Quota-cooldown unavailable account and non-auth error account ARE polled normally.
        expect(callsFor("cool")).toBe(1);
        expect(first.accounts[1]?.usageLimits.windows[0]?.usedPercent).toBe(88);
        expect(callsFor("nonauth")).toBe(1);
        expect(first.accounts[2]?.usageLimits.windows[0]?.usedPercent).toBe(88);

        // Upstream 401 is recorded and suppressed on subsequent polls until auth metadata changes.
        expect(callsFor("s401")).toBe(1);
        expect(first.accounts[3]?.usageLimits.unavailable).toEqual({
          reason: "probeFailed",
          message: "The provider refused the hub request (HTTP 401).",
        });

        yield* TestClock.adjust("2 hours");
        yield* api.readAccounts(config);
        expect(callsFor("dead")).toBe(0);
        expect(callsFor("s401")).toBe(1);
        expect(callsFor("cool")).toBe(2);

        // Updating last_refresh on the 401 account triggers a fresh probe and recovery.
        s401Status = 200;
        hubAccounts[3] = { ...hubAccounts[3]!, last_refresh: "2026-12-29T08:00:00Z" };
        // Clearing status on the previously dead-auth account resumes polling immediately.
        hubAccounts[0] = {
          ...hubAccounts[0]!,
          status: "active",
          status_message: "",
          unavailable: false,
          last_refresh: "2026-12-29T08:00:00Z",
        };
        const recovered = yield* api.readAccounts(config);
        expect(callsFor("dead")).toBe(1);
        expect(recovered.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(88);
        expect(callsFor("s401")).toBe(2);
        expect(recovered.accounts[3]?.usageLimits.windows[0]?.usedPercent).toBe(12);

        // pruneHubs clears cached backoff/suppression state for removed hubs.
        s401Status = 401;
        hubAccounts[3] = { ...hubAccounts[3]!, modtime: "2026-12-29T08:05:00Z" };
        yield* api.readAccounts(config);
        expect(callsFor("s401")).toBe(3);
        // Changing mutable status_message alone must not defeat an active 401 hold.
        hubAccounts[3] = { ...hubAccounts[3]!, status_message: "cooldown 120s" };
        yield* api.readAccounts(config);
        expect(callsFor("s401")).toBe(3);
        api.pruneHubs([]);
        yield* api.readAccounts(config);
        expect(callsFor("s401")).toBe(4);
      }),
  );

  it.effect(
    "handles direct management 429s, edge-case headers/auth codes, timestamp-free 401 recovery, and concurrent 429 preservation",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-29T06:00:00.000Z"));
        const hubAccounts: Array<{
          id: string;
          auth_index: string;
          provider: string;
          email?: string;
          status?: string | null;
          status_message?: string | null;
          unavailable?: boolean | null;
          last_refresh?: string | number | null;
          modtime?: string | number | null;
          updated_at?: string | number | null;
        }> = [
          {
            id: "direct-429.json",
            auth_index: "d429",
            provider: "claude",
            email: "d429@example.com",
            status: null,
            status_message: null,
            unavailable: null,
            last_refresh: 1700000000,
            modtime: null,
            updated_at: null,
          },
          {
            id: "edge-headers.json",
            auth_index: "eh",
            provider: "claude",
            email: "eh@example.com",
          },
          {
            id: "no-ts-401.json",
            auth_index: "nots",
            provider: "claude",
            email: "nots@example.com",
          },
          {
            id: "snake-reused.json",
            auth_index: "sr",
            provider: "claude",
            status: "error",
            status_message: "refresh_token_reused",
          },
          {
            id: "snake-expired.json",
            auth_index: "se",
            provider: "claude",
            status: "error",
            status_message: "token_expired",
          },
          {
            id: "phrase-creds.json",
            auth_index: "pc",
            provider: "claude",
            status: "error",
            status_message: "Invalid authentication credentials",
          },
          {
            id: "openai-reused.json",
            auth_index: "or",
            provider: "codex",
            status: "error",
            status_message: "Your refresh token has already been used.",
          },
          {
            id: "status-unauth.json",
            auth_index: "su",
            provider: "claude",
            status: "unauthorized",
          },
        ];
        let edgeReply: {
          status: number;
          body: unknown;
          header?: Record<string, unknown> | null;
          delayMs?: number;
        } = {
          status: 429,
          header: { "Retry-After": "120", "Content-Length": 123 },
          body: {},
        };
        let noTsStatus = 401;
        let direct429Mode = true;
        let ehConcurrentCalls = 0;
        const test = fixture({
          accounts: hubAccounts,
          upstream: (request) => {
            if (request.auth_index === "d429") {
              return direct429Mode
                ? {
                    status: 429,
                    body: { error: "rate_limited" },
                    directHttpStatus: 429,
                    directHttpHeaders: { "Retry-After": "3600" },
                  }
                : { status: 200, body: { five_hour: { utilization: 10, resets_at: null } } };
            }
            if (request.auth_index === "eh") {
              ehConcurrentCalls += 1;
              if (ehConcurrentCalls === 4) {
                return {
                  status: 200,
                  delayMs: 1000,
                  body: { five_hour: { utilization: 20, resets_at: null } },
                };
              }
              if (ehConcurrentCalls === 5) {
                return {
                  status: 429,
                  delayMs: 100,
                  header: { "Retry-After": ["300"] },
                  body: {},
                };
              }
              return edgeReply;
            }
            if (request.auth_index === "nots") {
              return noTsStatus === 200
                ? { status: 200, body: { five_hour: { utilization: 33, resets_at: null } } }
                : { status: 401, body: {} };
            }
            return { status: 200, body: { five_hour: { utilization: 5, resets_at: null } } };
          },
        });
        const callsFor = (authIndex: string) =>
          test.requests.filter(
            (request) =>
              request.path.endsWith("/api-call") && request.body?.auth_index === authIndex,
          ).length;

        const api = yield* test.api;
        // Opaque non-HTTP(S) hub URLs fail with UsageLimitSourceError instead of throwing a defect.
        const badUrl = yield* Effect.flip(api.readAccounts({ ...config, url: "localhost:8317" }));
        expect(badUrl.detail).toBe("The hub URL is not valid.");

        yield* api.readAccounts(config);
        // Snake_case codes, wording variants, and explicit auth statuses never call upstream.
        expect(callsFor("sr")).toBe(0);
        expect(callsFor("se")).toBe(0);
        expect(callsFor("pc")).toBe(0);
        expect(callsFor("or")).toBe(0);
        expect(callsFor("su")).toBe(0);
        // Direct HTTP 429 from /v0/management/api-call honors Retry-After: 3600.
        expect(callsFor("d429")).toBe(1);
        expect(callsFor("eh")).toBe(1);
        expect(callsFor("nots")).toBe(1);

        // Transient auth-status flap on d429 must not wipe its active 3600s 429 cooldown.
        hubAccounts[0] = { ...hubAccounts[0]!, status: "error", status_message: "token_revoked" };
        yield* api.readAccounts(config);
        hubAccounts[0] = { ...hubAccounts[0]!, status: "active", status_message: "" };
        direct429Mode = false;
        yield* TestClock.adjust("1 minute");
        yield* api.readAccounts(config);
        expect(callsFor("d429")).toBe(1);

        // Plain-string Retry-After: "120" expires at +2m; test null Retry-After + impossible Feb 31 date -> 20m fallback.
        edgeReply = {
          status: 429,
          header: { "Retry-After": null, "retry-after": ["Sun, 31 Feb 2026 07:00:00 GMT"] },
          body: {},
        };
        yield* TestClock.adjust("1 minute");
        yield* api.readAccounts(config);
        expect(callsFor("eh")).toBe(2);

        yield* TestClock.adjust("19 minutes");
        yield* api.readAccounts(config);
        expect(callsFor("eh")).toBe(2);

        // At +22m total, eh recovers (200); at +59m, timestamp-free 401 is still held; at +60m, it retries and recovers.
        edgeReply = { status: 200, body: { five_hour: { utilization: 15, resets_at: null } } };
        yield* TestClock.adjust("1 minute");
        yield* api.readAccounts(config);
        expect(callsFor("eh")).toBe(3);

        // Concurrent late 200 on eh must not clobber a newer 429 from an overlapping read.
        const slowSuccess = yield* Effect.forkChild(api.readAccounts(config));
        const fastRateLimit = yield* Effect.forkChild(api.readAccounts(config));
        yield* TestClock.adjust(1000);
        yield* Fiber.join(fastRateLimit);
        yield* Fiber.join(slowSuccess);
        expect(callsFor("eh")).toBe(5);
        yield* api.readAccounts(config);
        expect(callsFor("eh")).toBe(5);

        // Replacing login email in place under the same id/auth_index clears the old 429 hold.
        hubAccounts[1] = { ...hubAccounts[1]!, email: "eh-new@example.com" };
        edgeReply = { status: 200, body: { five_hour: { utilization: 19, resets_at: null } } };
        const replaced = yield* api.readAccounts(config);
        expect(callsFor("eh")).toBe(6);
        expect(replaced.accounts[1]?.usageLimits.windows[0]?.usedPercent).toBe(19);

        // Timestamp-free 401 account stays suppressed until 60m, then probes and recovers.
        noTsStatus = 200;
        yield* TestClock.adjust("36 minutes");
        yield* api.readAccounts(config);
        expect(callsFor("nots")).toBe(1);
        yield* TestClock.adjust("2 minutes");
        const afterHour = yield* api.readAccounts(config);
        expect(callsFor("nots")).toBe(2);
        expect(afterHour.accounts[2]?.usageLimits.windows[0]?.usedPercent).toBe(33);

        // Concurrent 429 (Retry-After: 7200) followed by a slower 401 preserves the full 2h 429 hold.
        let concurrent401Calls = 0;
        const concurrentTest = fixture({
          accounts: [
            { id: "race.json", auth_index: "race", provider: "claude", email: "race@example.com" },
          ],
          upstream: () => {
            concurrent401Calls += 1;
            return concurrent401Calls === 1
              ? { status: 429, delayMs: 100, header: { "Retry-After": ["7200"] }, body: {} }
              : { status: 401, delayMs: 500, body: {} };
          },
        });
        const concurrentApi = yield* concurrentTest.api;
        const firstRace = yield* Effect.forkChild(concurrentApi.readAccounts(config));
        const secondRace = yield* Effect.forkChild(concurrentApi.readAccounts(config));
        yield* TestClock.adjust(500);
        yield* Fiber.join(firstRace);
        yield* Fiber.join(secondRace);
        expect(concurrent401Calls).toBe(2);
        yield* TestClock.adjust("61 minutes");
        yield* concurrentApi.readAccounts(config);
        expect(concurrent401Calls).toBe(2);
      }),
  );
});
