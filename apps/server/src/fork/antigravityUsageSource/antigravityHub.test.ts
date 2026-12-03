import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerResponse,
} from "effect/http";

import { makeCliproxyApi } from "../../usage/cliproxyApi.ts";
import { hubPoolResetAt } from "../../usage/UsageLimitSources.ts";
import { hasAntigravityUsageHub } from "./antigravityHub.ts";

const snapshotHub = {
  kind: "cliproxy",
  url: "http://snapshot.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;

const passthroughHub = {
  kind: "cliproxy",
  url: "http://passthrough.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;

const OPT_IN_ENV: NodeJS.ProcessEnv = {
  T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "http://snapshot.test:8317/management.html",
};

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

interface HubAccountInput {
  readonly id: string;
  readonly auth_index: string;
  readonly provider: string;
  readonly label?: string;
  readonly email?: string;
  readonly disabled?: boolean;
  readonly project_id?: unknown;
}

function fixture(options: {
  readonly accounts: ReadonlyArray<HubAccountInput>;
  readonly upstream?: (request: RequestBody) => { status: number; body: unknown };
}) {
  const requests: Array<{ origin: string; path: string; body?: RequestBody }> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const parsedUrl = new URL(request.url);
      const path = parsedUrl.pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequest(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({ origin: parsedUrl.origin, path, ...(body ? { body } : {}) });
      if (path.endsWith("/auth-files")) {
        return HttpClientResponse.fromWeb(request, Response.json({ files: options.accounts }));
      }
      if (path.endsWith("/auth-files/models")) {
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
      }
      const upstream = options.upstream?.(body!) ?? { status: 200, body: {} };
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

describe("Antigravity through endpoint-scoped CLIProxyAPI usage sources", () => {
  it.each([
    { name: "unset", env: {}, expected: false },
    { name: "empty", env: { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "" }, expected: false },
    {
      name: "whitespace only",
      env: { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: " ,  " },
      expected: false,
    },
    { name: "non-URL value", env: { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "1" }, expected: false },
    { name: "wildcard", env: { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "*" }, expected: false },
    {
      name: "non-HTTP scheme",
      env: { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "ftp://snapshot.test:8317" },
      expected: false,
    },
    {
      name: "single HTTP hub URL",
      env: { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "http://snapshot.test:8317" },
      expected: true,
    },
    {
      name: "HTTPS management URL",
      env: { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "https://snapshot.test/management.html" },
      expected: true,
    },
    {
      name: "comma-separated list with valid entry",
      env: {
        T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: " , not-a-url , http://snapshot.test:8317/team/ ",
      },
      expected: true,
    },
  ])("hasAntigravityUsageHub returns $expected when allow-list is $name", ({ env, expected }) => {
    expect(hasAntigravityUsageHub(env)).toBe(expected);
  });
  it.effect.each([
    { name: "unset", env: {} },
    { name: "non-URL value", env: { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "1" } },
    { name: "wildcard", env: { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "*" } },
  ])("skips Antigravity when opt-in URLs are $name", ({ env }) =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "ag-1",
            auth_index: "ag-1",
            provider: "antigravity",
            email: "user@example.com",
            project_id: "project-1",
          },
        ],
      });
      const result = yield* (yield* test.api).readAccounts(snapshotHub);
      expect(result).toEqual({ accounts: [], unreadProviders: ["antigravity"] });
      expect(test.requests.some((request) => request.path.endsWith("/api-call"))).toBe(false);
    }).pipe(Effect.provideService(HostProcess.Environment, env)),
  );

  it.effect(
    "reads only allow-listed hubs matching the resolved management path and skips other hubs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-29T00:20:00Z"));
        const test = fixture({
          accounts: [
            {
              id: "ag-1",
              auth_index: "ag-1",
              provider: "antigravity",
              label: "ag-1",
              email: "user@example.com",
              project_id: "project-1",
            },
          ],
          upstream: () => ({
            status: 200,
            body: {
              buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.75 }],
            },
          }),
        });
        const api = yield* test.api;
        const snapshotResult = yield* api.readAccounts({
          ...snapshotHub,
          url: "http://snapshot.test:8317/team",
        });
        const doubleSlashResult = yield* api.readAccounts({
          ...snapshotHub,
          url: "http://snapshot.test:8317/team//",
        });
        const passthroughResult = yield* api.readAccounts(passthroughHub);

        expect(snapshotResult.unreadProviders).toEqual([]);
        expect(snapshotResult.accounts).toHaveLength(1);
        expect(snapshotResult.accounts[0]?.usageLimits.windows).toMatchObject([
          { id: "gemini-5h", usedPercent: 25 },
        ]);
        expect(doubleSlashResult).toEqual({ accounts: [], unreadProviders: ["antigravity"] });
        expect(passthroughResult).toEqual({ accounts: [], unreadProviders: ["antigravity"] });

        const apiCalls = test.requests.filter((request) => request.path.endsWith("/api-call"));
        expect(apiCalls.map((request) => `${request.origin}${request.path}`)).toEqual([
          "http://snapshot.test:8317/team/v0/management/api-call",
        ]);
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: "http://snapshot.test:8317/team/",
        }),
      ),
  );

  it.effect(
    "rejects HTTP redirects on Antigravity quota calls so unlisted targets stay untouched",
    () =>
      Effect.gen(function* () {
        let redirectTargetHits = 0;
        const routes = Layer.mergeAll(
          HttpRouter.add(
            "GET",
            "/v0/management/auth-files",
            HttpServerResponse.jsonUnsafe({
              files: [
                {
                  id: "ag-1",
                  auth_index: "ag-1",
                  provider: "antigravity",
                  project_id: "project-1",
                },
              ],
            }),
          ),
          HttpRouter.add(
            "POST",
            "/v0/management/api-call",
            HttpServerResponse.empty({
              status: 307,
              headers: { location: "/unlisted/v0/management/api-call" },
            }),
          ),
          HttpRouter.add("POST", "/unlisted/v0/management/api-call", () =>
            Effect.sync(() => {
              redirectTargetHits += 1;
              return HttpServerResponse.jsonUnsafe({
                status_code: 200,
                body: encodeJson({
                  buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5 }],
                }),
              });
            }),
          ),
        );
        const services = yield* Layer.build(
          HttpRouter.serve(routes, { disableListenLog: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const url = `http://${Context.get(services, HttpServer.HttpServer).address}`;
        const result = yield* Effect.gen(function* () {
          const api = yield* makeCliproxyApi;
          return yield* api.readAccounts({ url, managementKey: "management-secret" });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Environment, { T3CODE_HUB_ANTIGRAVITY_USAGE_URLS: url }),
              FetchHttpClient.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        expect(result.unreadProviders).toEqual([]);
        expect(result.accounts).toHaveLength(1);
        expect(result.accounts[0]?.usageLimits.unavailable?.reason).toBe("probeFailed");
        expect(redirectTargetHits).toBe(0);
      }),
  );

  it.effect(
    "reads cached summaries when opted in, strips untouched resets relative to fetched_at, and skips userinfo",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-29T00:20:00Z"));
        const test = fixture({
          accounts: [
            {
              id: "ag-1",
              auth_index: "ag-1",
              provider: "antigravity",
              label: "ag-1",
              email: "user@example.com",
              project_id: "project-1",
            },
          ],
          upstream: () => ({
            status: 200,
            body: {
              fetched_at: "2026-11-29T00:17:18Z",
              groups: [
                {
                  displayName: "Gemini Models",
                  buckets: [
                    {
                      bucketId: "gemini-weekly",
                      window: "weekly",
                      remainingFraction: 0.5,
                      resetTime: "2026-12-03T07:01:49Z",
                      displayName: "Weekly Limit Remaining",
                      description: "Used half of weekly limit.",
                    },
                    {
                      bucketId: "gemini-5h",
                      window: "5h",
                      remainingFraction: 1,
                      // Rolling 5h reset anchored to fetched_at (2m42s before TestClock).
                      resetTime: "2026-11-29T05:17:18Z",
                      displayName: "Five Hour Limit Remaining",
                    },
                    {
                      bucketId: "gemini-disabled",
                      window: "5h",
                      remainingFraction: 0,
                      disabled: true,
                    },
                  ],
                },
                {
                  displayName: "Claude and GPT models",
                  buckets: [
                    {
                      bucketId: "3p-5h",
                      window: "5h",
                      remainingFraction: 0.25,
                      resetTime: "2026-11-29T03:00:00Z",
                    },
                  ],
                },
              ],
            },
          }),
        });

        const result = yield* (yield* test.api).readAccounts(snapshotHub);
        expect(result.unreadProviders).toEqual([]);
        expect(result.accounts).toHaveLength(1);
        const [account] = result.accounts;
        expect(account).toMatchObject({
          id: "ag-1",
          driver: "antigravity",
          label: "ag-1",
          email: "user@example.com",
        });
        expect(account?.usageLimits.unavailable).toBeUndefined();
        expect(account?.usageLimits.windows).toEqual([
          {
            id: "3p-5h",
            label: "Claude & GPT (shared) · 5-hour",
            kind: "session",
            usedPercent: 75,
            resetsAt: "2026-11-29T03:00:00.000Z",
            windowDurationMins: 5 * 60,
            readAt: "2026-11-29T00:17:18.000Z",
          },
          {
            id: "gemini-5h",
            label: "Gemini · 5-hour",
            kind: "session",
            usedPercent: 0,
            windowDurationMins: 5 * 60,
            readAt: "2026-11-29T00:17:18.000Z",
          },
          {
            id: "gemini-weekly",
            label: "Gemini · Weekly",
            kind: "weekly",
            usedPercent: 50,
            resetsAt: "2026-12-03T07:01:49.000Z",
            windowDurationMins: 7 * 24 * 60,
            readAt: "2026-11-29T00:17:18.000Z",
          },
        ]);

        const apiCalls = test.requests.filter((request) => request.path.endsWith("/api-call"));
        expect(apiCalls).toHaveLength(1);
        expect(apiCalls[0]?.body).toMatchObject({
          auth_index: "ag-1",
          method: "POST",
          url: "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
          data: encodeJson({ project: "project-1" }),
          header: {
            Authorization: "Bearer $TOKEN$",
            "Content-Type": "application/json",
          },
        });
      }).pipe(Effect.provideService(HostProcess.Environment, OPT_IN_ENV)),
  );

  it.effect("reads top-level buckets and separate Gemini Argon and Carbon families", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-29T00:20:00Z"));
      const test = fixture({
        accounts: [
          {
            id: "ag-2",
            auth_index: "ag-2",
            provider: "antigravity",
            project_id: "project-2",
          },
        ],
        upstream: () => ({
          status: 200,
          body: {
            buckets: [
              { bucketId: "gemini-argon-5h", window: "5h", remainingFraction: 1.5 },
              { bucketId: "gemini-carbon-weekly", window: "weekly", remainingFraction: -0.2 },
            ],
          },
        }),
      });

      const { accounts } = yield* (yield* test.api).readAccounts(snapshotHub);
      expect(accounts[0]?.usageLimits.windows).toEqual([
        {
          id: "gemini-argon-5h",
          label: "Gemini Argon · 5-hour",
          kind: "session",
          usedPercent: 0,
          windowDurationMins: 300,
        },
        {
          id: "gemini-carbon-weekly",
          label: "Gemini Carbon · Weekly",
          kind: "weekly",
          usedPercent: 100,
          windowDurationMins: 10080,
        },
      ]);
    }).pipe(Effect.provideService(HostProcess.Environment, OPT_IN_ENV)),
  );

  it.effect(
    "isolates null or non-string project_id values without rejecting the account list",
    () =>
      Effect.gen(function* () {
        const test = fixture({
          accounts: [
            {
              id: "claude-1",
              auth_index: "c1",
              provider: "claude",
              project_id: null,
            },
            {
              id: "disabled-1",
              auth_index: "d1",
              provider: "antigravity",
              disabled: true,
              project_id: 42,
            },
            {
              id: "ag-bad",
              auth_index: "g1",
              provider: "antigravity",
              project_id: 123,
            },
          ],
          upstream: () => ({
            status: 200,
            body: { five_hour: { utilization: 10, resets_at: null } },
          }),
        });

        const { accounts } = yield* (yield* test.api).readAccounts(snapshotHub);
        expect(accounts).toHaveLength(2);
        expect(accounts.find((account) => account.id === "claude-1")?.usageLimits.unavailable).toBe(
          undefined,
        );
        expect(
          accounts.find((account) => account.id === "ag-bad")?.usageLimits.unavailable,
        ).toEqual({
          reason: "probeFailed",
          message: "No Antigravity project reported.",
        });
      }).pipe(Effect.provideService(HostProcess.Environment, OPT_IN_ENV)),
  );

  it.effect.each([undefined, "", "   ", null])(
    "rejects a missing or blank project_id (%s) without calling api-call",
    (project_id) =>
      Effect.gen(function* () {
        const test = fixture({
          accounts: [
            {
              id: "ag-missing",
              auth_index: "ag-missing",
              provider: "antigravity",
              ...(project_id === undefined ? {} : { project_id }),
            },
          ],
        });
        const { accounts } = yield* (yield* test.api).readAccounts(snapshotHub);
        expect(accounts[0]?.usageLimits.unavailable).toEqual({
          reason: "probeFailed",
          message: "No Antigravity project reported.",
        });
        expect(test.requests.some((request) => request.path.endsWith("/api-call"))).toBe(false);
      }).pipe(Effect.provideService(HostProcess.Environment, OPT_IN_ENV)),
  );

  it.effect.each([
    { name: "refused hub call", status: 401, body: {} },
    { name: "malformed summary", status: 200, body: [] },
    { name: "empty summary", status: 200, body: {} },
  ])("reports $name as probeFailed", ({ status, body }) =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "ag-fail",
            auth_index: "ag-fail",
            provider: "antigravity",
            project_id: "project-fail",
          },
        ],
        upstream: () => ({ status, body }),
      });
      const { accounts } = yield* (yield* test.api).readAccounts(snapshotHub);
      expect(accounts[0]?.usageLimits.unavailable?.reason).toBe("probeFailed");
    }).pipe(Effect.provideService(HostProcess.Environment, OPT_IN_ENV)),
  );

  it("filters hubPoolResetAt by Antigravity model family, including thinking and [1m] suffixes", () => {
    const now = Date.parse("2026-11-29T00:00:00.000Z");
    const claudeReset = "2026-11-29T02:00:00.000Z";
    const geminiReset = "2026-11-29T06:00:00.000Z";
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "hub",
      checkedAt: "2026-11-29T00:00:00.000Z",
      accounts: [
        {
          id: "ag-1",
          driver: ProviderDriverKind.make("antigravity"),
          models: [
            "claude-sonnet-4-6",
            "claude-opus-4-6",
            "gemini-3.1-pro",
            "gemini-4-carbon",
            "gemini-4-argon",
            "carbon",
          ],
          usageLimits: {
            checkedAt: "2026-11-29T00:00:00.000Z",
            windows: [
              {
                id: "3p-5h",
                kind: "session",
                label: "Claude & GPT (shared) · 5-hour",
                usedPercent: 100,
                resetsAt: claudeReset,
              },
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini · 5-hour",
                usedPercent: 100,
                resetsAt: geminiReset,
              },
              {
                id: "gemini-carbon-5h",
                kind: "session",
                label: "Gemini Carbon · 5-hour",
                usedPercent: 20,
                resetsAt: geminiReset,
              },
              {
                id: "gemini-argon-5h",
                kind: "session",
                label: "Gemini Argon · 5-hour",
                usedPercent: 10,
                resetsAt: geminiReset,
              },
            ],
          },
        },
      ],
    };

    // A Claude run must not inherit the later reset time of an exhausted Gemini window.
    expect(
      hubPoolResetAt([source], ProviderDriverKind.make("claudeAgent"), "claude-sonnet-4-6", now),
    ).toBe(claudeReset);
    expect(
      hubPoolResetAt([source], ProviderDriverKind.make("claudeAgent"), "claude-opus-4-6[1m]", now),
    ).toBe(claudeReset);
    expect(
      hubPoolResetAt([source], ProviderDriverKind.make("antigravity"), "gemini-3.1-pro", now),
    ).toBe(geminiReset);
    expect(
      hubPoolResetAt(
        [source],
        ProviderDriverKind.make("antigravity"),
        "gemini-4-carbon(high)",
        now,
      ),
    ).toBeNull();
    expect(
      hubPoolResetAt([source], ProviderDriverKind.make("antigravity"), "gemini-4-carbon[1m]", now),
    ).toBeNull();
    expect(
      hubPoolResetAt([source], ProviderDriverKind.make("antigravity"), "gemini-4-argon(high)", now),
    ).toBeNull();
    expect(
      hubPoolResetAt([source], ProviderDriverKind.make("antigravity"), "carbon(high)", now),
    ).toBeNull();
  });
});
