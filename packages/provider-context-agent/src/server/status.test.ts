import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { ContextAgentSettings } from "../settings.ts";
import { ContextAgentAppUnavailableError } from "./engineApp.ts";
import {
  checkContextAgentProviderStatus,
  checkContextAgentUsageLimits,
  type ContextAgentEngineCatalog,
  ContextAgentExecutableMissingError,
  type ContextAgentEngineModel,
  type ContextAgentSubscriptionQuota,
  contextAgentSubscriptions,
  contextAgentUsageLimits,
  postContextAgentSessionClosed,
} from "./status.ts";

const checkedAt = "2026-12-06T10:43:02.745Z";
const decodeSettings = Schema.decodeSync(ContextAgentSettings);

const window = (name: string, usedPercent: number, windowSeconds: number | null) => ({
  name,
  usedPercent,
  windowSeconds,
  resetsAt: null,
});

const report = (
  ...accounts: ReadonlyArray<{ readonly selected: boolean; readonly quota: object }>
) =>
  Option.some(
    JSON.stringify({
      provider: "anthropic",
      checkedAt,
      accounts: accounts.map((account, index) => ({
        accountId: `profile-${index}`,
        label: `Profile ${index}`,
        ...account,
      })),
    }),
  );

const engineModel = (provider: string): ContextAgentEngineModel => ({
  provider,
  model: "model",
  supportedReasoningEfforts: [],
});

describe("context-agent usage limits", () => {
  it("offers the quota of subscriptions the catalog lists models of, never of an endpoint", () => {
    const catalog: ContextAgentEngineCatalog = new Map([
      ["claude-opus-5-5", engineModel("anthropic")],
      ["local:glm", engineModel("openai-compatible")],
      ["claude-haiku-5-5", engineModel("anthropic")],
    ]);
    assert.deepEqual(contextAgentSubscriptions(catalog), [
      { provider: "anthropic", modelIds: ["claude-opus-5-5", "claude-haiku-5-5"] },
    ]);
    assert.strictEqual(contextAgentUsageLimits({ checkedAt, subscriptions: [] }), undefined);
  });

  it("shows the selected profile's windows of each subscription, scoped to its models", () => {
    const limits = contextAgentUsageLimits({
      checkedAt,
      subscriptions: [
        {
          provider: "openai",
          modelIds: ["gpt-6-luna"],
          answer: report({
            selected: true,
            quota: {
              type: "observed",
              windows: [
                {
                  name: "primary",
                  usedPercent: 9,
                  windowSeconds: 2_592_000,
                  resetsAt: "2026-12-18T07:05:10.000Z",
                },
              ],
              observedAt: checkedAt,
            },
          }),
        },
        {
          provider: "anthropic",
          modelIds: ["claude-opus-5-5"],
          answer: report(
            { selected: false, quota: { type: "observed", windows: [window("five_hour", 99, 1)] } },
            {
              selected: true,
              quota: {
                type: "observed",
                windows: [
                  {
                    name: "five_hour",
                    usedPercent: 14,
                    windowSeconds: 18_000,
                    resetsAt: "2026-12-06T13:19:59.548887+00:00",
                  },
                  window("seven_day", 54, 604_800),
                ],
                observedAt: checkedAt,
              },
            },
          ),
        },
      ],
    });
    assert.deepEqual(limits, {
      checkedAt,
      windows: [
        {
          id: "anthropic.five_hour",
          kind: "session",
          label: "Session · Claude",
          modelIds: ["claude-opus-5-5"],
          usedPercent: 14,
          windowDurationMins: 300,
          resetsAt: "2026-12-06T13:19:59.548Z",
        },
        {
          id: "anthropic.seven_day",
          kind: "weekly",
          label: "Weekly · Claude",
          modelIds: ["claude-opus-5-5"],
          usedPercent: 54,
          windowDurationMins: 10_080,
        },
        {
          id: "openai.primary",
          kind: "monthly",
          label: "Monthly · ChatGPT",
          modelIds: ["gpt-6-luna"],
          usedPercent: 9,
          windowDurationMins: 43_200,
          resetsAt: "2026-12-18T07:05:10.000Z",
        },
      ],
    });
  });

  it("keeps a stale quota's last windows, and names a window of unknown length by itself", () => {
    const limits = contextAgentUsageLimits({
      checkedAt,
      subscriptions: [
        {
          provider: "openai",
          modelIds: ["gpt-6-luna"],
          answer: report({
            selected: true,
            quota: {
              type: "stale",
              windows: [window("primary", 120, null)],
              observedAt: "2026-12-06T10:00:00.000Z",
              failedAt: checkedAt,
            },
          }),
        },
      ],
    });
    assert.deepEqual(limits?.windows, [
      {
        id: "openai.primary",
        kind: "other",
        label: "primary · ChatGPT",
        modelIds: ["gpt-6-luna"],
        usedPercent: 100,
      },
    ]);
  });

  it("reads limits it cannot know as unread, keeping the windows of the other subscription", () => {
    const expired: ContextAgentSubscriptionQuota = {
      provider: "anthropic",
      modelIds: ["claude-opus-5-5"],
      answer: report({
        selected: true,
        quota: { type: "unavailable", reason: "credential_expired" },
      }),
    };
    const unanswered: ContextAgentSubscriptionQuota = {
      provider: "openai",
      modelIds: ["gpt-6-luna"],
      answer: Option.none(),
    };
    assert.deepEqual(contextAgentUsageLimits({ checkedAt, subscriptions: [expired, unanswered] }), {
      checkedAt,
      windows: [],
      unavailable: {
        reason: "probeFailed",
        message:
          "Sign in to Claude again to see its usage limits. The context-agent app could not read the ChatGPT usage limits.",
      },
    });

    const known: ContextAgentSubscriptionQuota = {
      ...unanswered,
      answer: report({
        selected: true,
        quota: { type: "observed", windows: [window("primary", 9, 18_000)] },
      }),
    };
    const limits = contextAgentUsageLimits({ checkedAt, subscriptions: [expired, known] });
    assert.strictEqual(limits?.unavailable, undefined);
    assert.deepEqual(
      limits?.windows.map((usage) => usage.id),
      ["openai.primary"],
    );
  });

  it("shows nothing for a subscription without a selected profile", () => {
    assert.strictEqual(
      contextAgentUsageLimits({
        checkedAt,
        subscriptions: [{ provider: "anthropic", modelIds: ["claude-opus-5-5"], answer: report() }],
      }),
      undefined,
    );
  });
});

describe("context-agent status", () => {
  /**
   * An app on a compatible endpoint, with Claude signed in and ChatGPT signed out. Without a
   * release it is an app older than `/api/version`; `current` is the provider it runs on.
   */
  const app = (
    quota: { readonly status: number; readonly body: object },
    release?: string,
    current = "openai-compatible",
  ) => {
    const asked: Array<string> = [];
    const client = HttpClient.make((request) => {
      const url = new URL(request.url);
      asked.push(`${url.pathname}${url.search}`);
      const json = (body: object, status = 200) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
      const provider = url.searchParams.get("provider");
      return Match.value(url.pathname).pipe(
        Match.when("/api/auth", () => json({ type: "signed-in", provider: current })),
        Match.when("/api/accounts", () =>
          json({ type: "compatible-endpoint", accounts: [{ id: "local", label: "Local" }] }),
        ),
        Match.when("/api/accounts/quota", () => json(quota.body, quota.status)),
        Match.when("/api/version", () =>
          release === undefined ? json({}, 404) : json({ release }),
        ),
        Match.when("/api/models", () =>
          provider === "anthropic"
            ? json({
                models: [
                  { id: "claude-opus-5-5", displayName: "Claude Opus 5.5", provider: "anthropic" },
                ],
                selected: null,
              })
            : provider === "openai-compatible"
              ? json({
                  models: [{ id: "glm", displayName: "GLM", provider: "openai-compatible" }],
                  selected: {
                    provider: "openai-compatible",
                    account: "local",
                    model: "glm",
                    reasoningEffort: "default",
                  },
                })
              : json({ error: "login_required" }, 401),
        ),
        Match.orElse(() => json({}, 404)),
      );
    });
    return { client, asked };
  };

  const settings = decodeSettings({ enabled: true });
  const check = (
    client: HttpClient.HttpClient,
    findExecutable: Effect.Effect<string, ContextAgentExecutableMissingError> = Effect.succeed(
      "/usr/local/bin/context-agent",
    ),
    appUrl: Effect.Effect<string, ContextAgentAppUnavailableError> = Effect.succeed(
      "http://127.0.0.1:5173",
    ),
    pinnedVersion: Option.Option<string> = Option.none(),
  ) =>
    Effect.gen(function* () {
      const catalog = yield* Ref.make<ContextAgentEngineCatalog>(new Map());
      return yield* checkContextAgentProviderStatus(
        settings,
        client,
        catalog,
        findExecutable,
        appUrl,
        Effect.succeedNone,
        pinnedVersion,
      );
    });

  it.effect("is not installed without the engine's executable, and asks the app nothing", () =>
    Effect.gen(function* () {
      const { client, asked } = app({ status: 200, body: {} }, "1.2.3");
      const provider = yield* check(
        client,
        Effect.fail(new ContextAgentExecutableMissingError({ command: "context-agent" })),
      );
      assert.isFalse(provider.installed);
      assert.strictEqual(provider.status, "error");
      assert.strictEqual(
        provider.message,
        "The context-agent executable `context-agent` was not found. Install context-agent, or set its path in the provider settings.",
      );
      assert.deepEqual(asked, []);
    }),
  );

  it.effect("says why no app could be found or started, and asks no app", () =>
    Effect.gen(function* () {
      const { client, asked } = app({ status: 200, body: {} }, "1.2.3");
      const provider = yield* check(
        client,
        undefined,
        Effect.fail(
          new ContextAgentAppUnavailableError({
            detail: "The context-agent app did not answer within 1m.",
          }),
        ),
      );
      assert.isTrue(provider.installed);
      assert.strictEqual(provider.status, "error");
      assert.strictEqual(provider.message, "The context-agent app did not answer within 1m.");
      assert.deepEqual(asked, []);
    }),
  );

  it.effect("names the URL of an app that stopped answering", () =>
    Effect.gen(function* () {
      const provider = yield* check(
        HttpClient.make((request) =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: "connection refused",
              }),
            }),
          ),
        ),
      );
      assert.isTrue(provider.installed);
      assert.strictEqual(provider.status, "error");
      assert.strictEqual(
        provider.message,
        "The context-agent app at http://127.0.0.1:5173 does not answer.",
      );
    }),
  );

  it.effect("shows the quota of a signed-in subscription the app is not running on", () =>
    Effect.gen(function* () {
      const { client, asked } = app(
        {
          status: 200,
          body: {
            provider: "anthropic",
            checkedAt,
            accounts: [
              {
                accountId: "profile",
                label: "Profile",
                selected: true,
                quota: {
                  type: "observed",
                  windows: [window("five_hour", 14, 18_000)],
                  observedAt: checkedAt,
                },
              },
            ],
          },
        },
        "1.2.3",
      );
      const provider = yield* check(client);
      assert.strictEqual(provider.status, "ready");
      assert.strictEqual(provider.version, "1.2.3");
      assert.deepEqual(
        provider.usageLimits?.windows.map((usage) => [usage.id, usage.modelIds]),
        [["anthropic.five_hour", ["claude-opus-5-5"]]],
      );
      assert.deepEqual(
        asked.filter((path) => path.startsWith("/api/accounts/quota")),
        ["/api/accounts/quota?provider=anthropic"],
      );
    }),
  );

  it.effect("offers to sign out of the subscription the app runs on", () =>
    Effect.gen(function* () {
      const { client } = app({ status: 503, body: {} }, "1.2.3", "anthropic");
      assert.isTrue((yield* check(client)).auth.canLogout);
    }),
  );

  it.effect("stays ready when the app cannot answer the quota", () =>
    Effect.gen(function* () {
      const { client } = app({ status: 503, body: { error: "quota_status_unavailable" } });
      const provider = yield* check(client);
      assert.strictEqual(provider.status, "ready");
      assert.strictEqual(provider.auth.status, "authenticated");
      // An endpoint has no sign-in to end; accounts are still added from T3.
      assert.isFalse(provider.auth.canLogout);
      assert.deepEqual(provider.setup, { canAuthenticate: true, canInstall: false });
      assert.strictEqual(provider.message, undefined);
      // An app that does not name its release still runs.
      assert.strictEqual(provider.version, null);
      assert.deepEqual(provider.usageLimits?.unavailable, {
        reason: "probeFailed",
        message: "The context-agent app could not read the Claude usage limits.",
      });
    }),
  );

  it.effect("falls back to the pinned version when a pinned engine reports 0.0.0-dev", () =>
    Effect.gen(function* () {
      const { client } = app({ status: 503, body: {} }, "0.0.0-dev");
      const provider = yield* check(client, undefined, undefined, Option.some("0.5.1"));
      assert.strictEqual(provider.version, "0.5.1");

      // A non-pinned (dev/custom) engine keeps 0.0.0-dev as reported.
      const unpinned = yield* check(client, undefined, undefined, Option.none());
      assert.strictEqual(unpinned.version, "0.0.0-dev");
    }),
  );

  it.effect("hides and removes legacy T3 Providers bridge endpoints from the catalog", () =>
    Effect.gen(function* () {
      const removed: Array<unknown> = [];
      const client = HttpClient.make((request) => {
        const url = new URL(request.url);
        const json = (body: object, status = 200) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
        if (url.pathname === "/api/accounts" && request.method === "POST") {
          const text = Predicate.isTagged(request.body, "Uint8Array")
            ? new TextDecoder().decode(request.body.body)
            : "";
          removed.push(JSON.parse(text));
          return json({ ok: true });
        }
        if (url.pathname === "/api/accounts") {
          return json({
            type: "compatible-endpoint",
            accounts: [
              { id: "local", label: "Local", baseUrl: "http://127.0.0.1:8080/v1" },
              {
                id: "bridge-1",
                label: "T3 Providers",
                baseUrl: "http://127.0.0.1:3774/api/context-agent/bridge/v1",
              },
            ],
          });
        }
        if (url.pathname === "/api/auth") {
          return json({ type: "signed-in", provider: "openai-compatible" });
        }
        if (url.pathname === "/api/version") {
          return json({ release: "0.5.1" });
        }
        if (url.pathname === "/api/models") {
          const account = url.searchParams.get("account");
          if (account === "local") {
            return json({
              models: [{ id: "glm", displayName: "GLM", provider: "openai-compatible" }],
              selected: null,
            });
          }
          return json({ error: "login_required" }, 401);
        }
        return json({}, 404);
      });

      const provider = yield* check(client);
      assert.deepEqual(removed, [
        { provider: "openai-compatible", intent: "remove", accountId: "bridge-1" },
      ]);
      assert.deepEqual(
        provider.models.map((model) => model.slug),
        ["local:glm"],
      );
    }),
  );

  it.effect("shows onboarding guidance when signed out with no models configured", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) => {
        const url = new URL(request.url);
        const json = (body: object, status = 200) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
        if (url.pathname === "/api/auth") {
          return json({ type: "signed-out", provider: "openai" });
        }
        if (url.pathname === "/api/accounts") {
          return json({ type: "compatible-endpoint", accounts: [] });
        }
        if (url.pathname === "/api/version") {
          return json({ release: "0.5.1" });
        }
        return json({ error: "login_required" }, 401);
      });

      const provider = yield* check(client);
      assert.strictEqual(provider.auth.status, "unauthenticated");
      assert.strictEqual(
        provider.message,
        "Connect a ChatGPT or Claude account, or register an OpenAI-compatible endpoint in Accounts below to start using context-agent.",
      );
    }),
  );

  it.effect("skips /api/models for compatible endpoints with no configured models", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const client = HttpClient.make((request) => {
        const url = new URL(request.url);
        asked.push(`${url.pathname}${url.search}`);
        const json = (body: object, status = 200) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
        if (url.pathname === "/api/accounts") {
          return json({
            type: "compatible-endpoint",
            accounts: [
              {
                id: "empty-endpoint",
                label: "Empty",
                baseUrl: "http://127.0.0.1:8080/v1",
                models: [],
              },
              {
                id: "local",
                label: "Local",
                baseUrl: "http://127.0.0.1:8081/v1",
                models: [{ id: "glm" }],
              },
            ],
          });
        }
        if (url.pathname === "/api/auth") {
          return json({ type: "signed-in", provider: "openai-compatible" });
        }
        if (url.pathname === "/api/version") {
          return json({ release: "0.5.2" });
        }
        if (url.pathname === "/api/models" && url.searchParams.get("account") === "local") {
          return json({
            models: [{ id: "glm", displayName: "GLM", provider: "openai-compatible" }],
            selected: null,
          });
        }
        return json({ error: "login_required" }, 401);
      });

      const provider = yield* check(client);
      assert.deepEqual(
        provider.models.map((model) => model.slug),
        ["local:glm"],
      );
      assert.notInclude(asked, "/api/models?provider=openai-compatible&account=empty-endpoint");
      assert.include(asked, "/api/models?provider=openai-compatible&account=local");
    }),
  );

  it.effect(
    "refreshes usage limits from cached subscriptions without re-probing models or auth",
    () =>
      Effect.gen(function* () {
        const { client, asked } = app(
          {
            status: 200,
            body: {
              provider: "anthropic",
              checkedAt,
              accounts: [
                {
                  accountId: "profile",
                  label: "Profile",
                  selected: true,
                  quota: {
                    type: "observed",
                    windows: [window("five_hour", 22, 18_000)],
                    observedAt: checkedAt,
                  },
                },
              ],
            },
          },
          "0.5.2",
        );
        const catalog = yield* Ref.make<ContextAgentEngineCatalog>(
          new Map([["claude-opus-5-5", engineModel("anthropic")]]),
        );
        const limits = yield* checkContextAgentUsageLimits(
          client,
          Effect.succeed("http://127.0.0.1:5173"),
          catalog,
        );
        assert.deepEqual(asked, ["/api/accounts/quota?provider=anthropic"]);
        assert.deepEqual(
          limits?.windows.map((usage) => [usage.id, usage.usedPercent]),
          [["anthropic.five_hour", 22]],
        );

        // Returns undefined without calling the app when only compatible models are present.
        const compatibleCatalog = yield* Ref.make<ContextAgentEngineCatalog>(
          new Map([["local:glm", engineModel("openai-compatible")]]),
        );
        assert.isUndefined(
          yield* checkContextAgentUsageLimits(
            client,
            Effect.succeed("http://127.0.0.1:5173"),
            compatibleCatalog,
          ),
        );
        assert.deepEqual(asked, ["/api/accounts/quota?provider=anthropic"]);
      }),
  );
});

/** A Goal stop as the app takes it. */
const isStopRequest = Schema.is(Schema.Struct({ type: Schema.Literal("Control") }));

describe("closing a context-agent conversation", () => {
  /** An app that answers a Goal stop with `stop` and takes every archive; `sent` gets each body. */
  const app = (stop: { readonly status: number; readonly body: object }) => {
    const sent: Array<unknown> = [];
    const client = HttpClient.make((request) => {
      const body: unknown = Predicate.isTagged(request.body, "Uint8Array")
        ? JSON.parse(new TextDecoder().decode(request.body.body))
        : null;
      sent.push(body);
      const answer = isStopRequest(body) ? stop : { status: 200, body: {} };
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json(answer.body, { status: answer.status })),
      );
    });
    return { client, sent };
  };
  const close = (client: HttpClient.HttpClient) =>
    postContextAgentSessionClosed(client, "http://engine.test", "session-1");
  const stopRequest = { type: "Control", workflowAction: "stop" };
  const archiveRequest = { type: "Archive", archived: true };

  it.effect(
    "archives once no Goal runs: stopped now, ended before, never set, or no conversation",
    () =>
      Effect.forEach(
        [
          { status: 200, body: { phase: "goal" } },
          { status: 409, body: { error: "goal_terminal" } },
          { status: 409, body: { error: "goal_missing" } },
          { status: 404, body: { error: "session_not_found" } },
        ],
        (stop) =>
          Effect.gen(function* () {
            const { client, sent } = app(stop);
            yield* close(client);
            assert.deepEqual(sent, [stopRequest, archiveRequest]);
          }),
        { discard: true },
      ),
  );

  it.effect("fails without archiving when the app does not stop the Goal", () =>
    Effect.gen(function* () {
      const failed = (stop: { readonly status: number; readonly body: object }) =>
        Effect.gen(function* () {
          const { client, sent } = app(stop);
          const error = yield* Effect.flip(close(client));
          // The Goal may run on, so the conversation stays as it is until a stop is taken.
          assert.deepEqual(sent, [stopRequest]);
          return error.message;
        });
      assert.strictEqual(
        yield* failed({ status: 500, body: {} }),
        "The context-agent app did not stop the conversation's Goal (500).",
      );
      assert.strictEqual(
        yield* failed({ status: 409, body: { error: "run_in_progress" } }),
        "The context-agent app did not stop the conversation's Goal (409 run_in_progress).",
      );
    }),
  );
});
