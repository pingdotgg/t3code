import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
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
      project_id?: string;
      id_token?: { chatgpt_account_id: string; plan_type?: string; chatgpt_plan_type?: string };
    }>;
    upstream?: (request: RequestBody) => { status: number; body: unknown; delayMs?: number };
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
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ status_code: upstream.status, body: encodeJson(upstream.body) }),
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
    "caches routedModels per (endpoint, account) for 15 minutes and skips caching 404s",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        let firstModels = ["gpt-5.6-sol"];
        let secondAvailable = false;
        const test = fixture({
          models: (name) =>
            name === "first.json"
              ? Response.json({ models: firstModels.map((id) => ({ id })) })
              : secondAvailable
                ? Response.json({ models: [{ id: "gpt-5.6-luna" }] })
                : Response.json({}, { status: 404 }),
        });
        const api = yield* test.api;

        const countModelCalls = () =>
          test.requests.filter((request) => request.path.endsWith("/auth-files/models")).length;

        const firstRead = yield* api.readAccounts(config);
        expect(firstRead.accounts.map((account) => account.models)).toEqual([
          ["gpt-5.6-sol"],
          undefined,
        ]);
        expect(countModelCalls()).toBe(2);

        // Within 15 minutes, cached first.json skips /auth-files/models while previously-404 second.json retries.
        firstModels = ["gpt-5.7-updated"];
        secondAvailable = true;
        yield* TestClock.adjust("10 minutes");
        const cachedRead = yield* api.readAccounts(config);
        expect(cachedRead.accounts.map((account) => account.models)).toEqual([
          ["gpt-5.6-sol"],
          ["gpt-5.6-luna"],
        ]);
        expect(countModelCalls()).toBe(3);

        // Explicit fresh: true bypasses the 15-minute routedModels cache.
        const freshRead = yield* api.readAccounts(config, { fresh: true });
        expect(freshRead.accounts.map((account) => account.models)).toEqual([
          ["gpt-5.7-updated"],
          ["gpt-5.6-luna"],
        ]);
        expect(countModelCalls()).toBe(5);

        // After 15 minutes, first.json expires and refreshes automatically too.
        firstModels = ["gpt-5.8-expired"];
        yield* TestClock.adjust("16 minutes");
        const expiredRead = yield* api.readAccounts(config);
        expect(expiredRead.accounts.map((account) => account.models)).toEqual([
          ["gpt-5.8-expired"],
          ["gpt-5.6-luna"],
        ]);
        expect(countModelCalls()).toBe(7);
      }),
  );

  it.effect(
    "does not reuse cached routedModels when an auth file name is reused by another account",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        let activeEmail = "old@example.com";
        let activeModels = ["gpt-old"];
        const http = HttpClient.make((request) => {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/auth-files")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  files: [
                    {
                      id: "reused.json",
                      auth_index: "a",
                      provider: "codex",
                      email: activeEmail,
                    },
                  ],
                }),
              ),
            );
          }
          if (path.endsWith("/auth-files/models")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ models: activeModels.map((id) => ({ id })) }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                status_code: 200,
                body: JSON.stringify({
                  plan_type: "pro",
                  rate_limit: { primary_window: { used_percent: 10 } },
                }),
              }),
            ),
          );
        });
        const api = yield* makeCliproxyApi.pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provide(NodeCrypto.layer),
        );
        const first = yield* api.readAccounts(config);
        expect(first.accounts[0]?.models).toEqual(["gpt-old"]);

        activeEmail = "new@example.com";
        activeModels = ["gpt-new"];
        const second = yield* api.readAccounts(config);
        expect(second.accounts[0]?.models).toEqual(["gpt-new"]);
      }),
  );

  it.effect("caps routedModels lookup concurrency to 8", () =>
    Effect.gen(function* () {
      const manyAccounts = Array.from({ length: 12 }, (_, index) => ({
        id: `acc-${index}.json`,
        auth_index: `idx-${index}`,
        provider: "codex",
        email: `user-${index}@example.com`,
      }));
      let inFlight = 0;
      let maxInFlight = 0;
      const reachedCap = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/auth-files/models")) {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            if (inFlight === 8) {
              yield* Deferred.succeed(reachedCap, undefined);
            }
            yield* Deferred.await(release);
            inFlight -= 1;
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ models: [{ id: "gpt-5.6-sol" }] }),
            );
          }
          if (path.endsWith("/auth-files")) {
            return HttpClientResponse.fromWeb(request, Response.json({ files: manyAccounts }));
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              status_code: 200,
              body: encodeJson({ rate_limit: null }),
            }),
          );
        }),
      );
      const api = yield* makeCliproxyApi.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(NodeCrypto.layer),
      );
      const readFiber = yield* Effect.forkChild(api.readAccounts(config));
      yield* Deferred.await(reachedCap);
      yield* Effect.yieldNow;
      expect(maxInFlight).toBe(8);
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(readFiber);
      expect(result.accounts).toHaveLength(12);
      expect(result.accounts.every((account) => account.models?.[0] === "gpt-5.6-sol")).toBe(true);
    }),
  );

  it.effect("evicts oldest routedModels cache entries beyond 512 entries", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1788710400000);
      const batch = (start: number, count: number) =>
        Array.from({ length: count }, (_, index) => ({
          id: `acc-${start + index}.json`,
          auth_index: `idx-${start + index}`,
          provider: "codex",
          email: `u${start + index}@example.com`,
        }));
      let currentAccounts = batch(0, 513);
      const modelCalls: string[] = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const url = new URL(request.url);
          if (url.pathname.endsWith("/auth-files/models")) {
            const name = url.searchParams.get("name")!;
            modelCalls.push(name);
            return HttpClientResponse.fromWeb(request, Response.json({ models: [{ id: name }] }));
          }
          if (url.pathname.endsWith("/auth-files")) {
            return HttpClientResponse.fromWeb(request, Response.json({ files: currentAccounts }));
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ status_code: 200, body: encodeJson({ rate_limit: null }) }),
          );
        }),
      );
      const api = yield* makeCliproxyApi.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(NodeCrypto.layer),
      );
      yield* api.readAccounts(config);
      expect(modelCalls).toHaveLength(513);
      const evictedName = modelCalls[0]!;
      const retainedName = modelCalls[modelCalls.length - 1]!;
      const evictedAccount = currentAccounts.find((account) => account.id === evictedName)!;
      const retainedAccount = currentAccounts.find((account) => account.id === retainedName)!;
      modelCalls.length = 0;

      currentAccounts = [evictedAccount, retainedAccount];
      yield* api.readAccounts(config);
      expect(modelCalls).toEqual([evictedName]);
    }),
  );
});
