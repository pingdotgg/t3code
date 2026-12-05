import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  SecretProviderId,
  ServerConfigStreamEvent,
  UsageLimitSourceId,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

it.effect("keeps malformed source URLs encodable for config subscribers", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(snapshots.map((source) => source.label)).toEqual([
      "local-hub",
      "opaque-hub",
      "Named hub",
      "hub.test:8317",
      "Usage limit source",
    ]);
    // Only an http(s) hub URL names an endpoint an agent can be sent to.
    expect(snapshots.map((source) => source.origin)).toEqual([
      undefined,
      undefined,
      undefined,
      "https://hub.test:8317",
      undefined,
    ]);
    expect(snapshots[3]?.endpoint).toBe("https://hub.test:8317/team-a");
    expect(() =>
      encodeConfigEvent({
        version: 1,
        type: "usageLimitSourcesUpdated",
        payload: { sources: snapshots },
      }),
    ).not.toThrow();
    expect(snapshots.every((source) => source.error === "No management key configured.")).toBe(
      true,
    );
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("local-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("opaque-hub")]: {
            kind: "cliproxy",
            url: "file:///tmp/hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("named-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            label: "Named hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("valid-hub")]: {
            kind: "cliproxy",
            url: "https://hub.test:8317/team-a/management.html",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make(" ")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
      NodeCrypto.layer,
    ]),
  ),
);

it.effect("publishes validated HTTP quotas as display-only accounts", () => {
  const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 };
  const accounts = [
    { id: "account", label: "External plan", providerInstanceId: "work-codex", windows: [window] },
  ];
  let usedPercent = 35;
  let oversized = false;
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      expect(url.href).toBe("https://quota.test/v1");
      expect(request.headers.authorization).toBe("Bearer test-token");
      return HttpClientResponse.fromWeb(
        request,
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    version: 1,
                    accounts: [{ ...accounts[0], windows: [{ ...window, usedPercent }] }],
                  }),
                ),
              );
              if (oversized) controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
              controller.close();
            },
          }),
        ),
      );
    }),
  );
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const [snapshot] = yield* sources.current;
    expect(snapshot).toMatchObject({ kind: "http", accounts: [], quotaAccounts: accounts });
    expect(snapshot?.origin).toBeUndefined();
    usedPercent = 101;
    yield* sources.refresh;
    const [failed] = yield* sources.current;
    expect(failed).toMatchObject({ accounts: [], error: "Could not read the HTTP quota source." });
    expect(failed?.quotaAccounts).toBeUndefined();
    usedPercent = 35;
    oversized = true;
    yield* sources.refresh;
    expect((yield* sources.current)[0]).toMatchObject({
      accounts: [],
      error: "Could not read the HTTP quota source.",
    });
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("quota")]: {
            kind: "http",
            url: "https://quota.test/v1",
            managementKey: "test-token",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("reads a management key from its secret provider", () => {
  const authorizations: Array<string | undefined> = [];
  const keySource = (reference: string) => ({
    provider: SecretProviderId.make("homelab"),
    reference,
  });
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    const snapshots = yield* sources.streamChanges.pipe(
      Stream.filter((next) => next.length > 0),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(snapshots.map(({ id, error }) => ({ id, error }))).toEqual([
      { id: "resolved-hub", error: undefined },
      {
        id: "unresolved-hub",
        error: "Could not read the management key from its secret provider.",
      },
    ]);
    expect(authorizations).toEqual(["Bearer resolved-key"]);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("resolved-hub")]: {
            kind: "cliproxy",
            url: "https://resolved.test",
            managementKey: keySource("cliproxy#key"),
            enabled: true,
          },
          [UsageLimitSourceId.make("unresolved-hub")]: {
            kind: "cliproxy",
            url: "https://unresolved.test",
            managementKey: keySource("missing#key"),
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) =>
          Effect.succeed(
            references.map((reference) =>
              reference.reference === "cliproxy#key" ? "resolved-key" : undefined,
            ),
          ),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            authorizations.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
          }),
        ),
      ),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("keeps an account's last good reading when the hub's next read of it is refused", () => {
  let refused = true;
  let workspace = "account-a";
  let listsIdentity = true;
  const readAccount = Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    return Effect.gen(function* () {
      yield* sources.refresh;
      const [source] = yield* sources.current;
      return source?.accounts[0]?.usageLimits;
    });
  });
  return Effect.gen(function* () {
    const read = yield* readAccount;
    // Nothing to keep yet: the account stays listed as unreadable.
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    refused = false;
    const good = yield* read;
    expect(good?.windows.map((window) => window.usedPercent)).toEqual([78]);
    expect(good?.unavailable).toBeUndefined();
    refused = true;
    expect(yield* read).toEqual(good);
    // The same auth file now holds another login, whose reading is unknown.
    workspace = "account-b";
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    // A file that lists no login cannot show whether the next one is the same.
    listsIdentity = false;
    refused = false;
    yield* read;
    refused = true;
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("hub")]: {
            kind: "cliproxy",
            url: "http://hub.test:8317",
            managementKey: "management-secret",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            if (new URL(request.url).pathname.endsWith("/auth-files")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  files: [
                    {
                      id: "first.json",
                      auth_index: "a",
                      provider: "codex",
                      ...(listsIdentity
                        ? {
                            email: "first@example.com",
                            id_token: { chatgpt_account_id: workspace },
                          }
                        : {}),
                    },
                  ],
                }),
              );
            }
            const usage = {
              plan_type: "pro",
              rate_limit: {
                secondary_window: {
                  used_percent: 78,
                  reset_at: 4070908800,
                  limit_window_seconds: 604800,
                },
              },
            };
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                refused
                  ? { status_code: 429, body: "{}" }
                  : { status_code: 200, body: JSON.stringify(usage) },
              ),
            );
          }),
        ),
      ),
      NodeCrypto.layer,
    ]),
  );
});

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 3_600_000));
const spent = (id: string, hours: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent: 100,
  resetsAt: at(hours),
});
const hub = (
  accounts: ReadonlyArray<{
    driver?: string;
    models?: ReadonlyArray<string>;
    windows?: ReadonlyArray<ServerProviderUsageWindow>;
    unavailable?: true;
  }>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "hub",
  checkedAt: at(0),
  accounts: accounts.map((account, index) => ({
    id: `account-${index}`,
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    ...(account.models ? { models: account.models } : {}),
    usageLimits: {
      checkedAt: at(0),
      windows: account.windows ?? [],
      ...(account.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  })),
});

it.each([
  {
    name: "earliest refill when every account is spent, each at its latest spent window",
    accounts: [
      { windows: [spent("five_hour", 1), spent("seven_day", 3)] },
      { windows: [spent("five_hour", 2)] },
      { driver: "codex", windows: [] },
    ],
    model: "claude-haiku-5-5",
    expected: at(2),
  },
  {
    name: "unknown while an account still has room",
    accounts: [{ windows: [spent("five_hour", 1)] }, { windows: [] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown while an account could not be read",
    accounts: [{ windows: [spent("five_hour", 1)] }, { unavailable: true as const }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown when a spent window has no reset or already reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks only its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-fable-5-2",
    expected: at(5),
  },
  {
    name: "no account of the driver",
    accounts: [{ driver: "codex", windows: [spent("five_hour", 1)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  // regression: #30778 only the accounts the hub routes the model to can refill it
  {
    name: "an account of another driver the hub routes the model to counts",
    accounts: [
      { driver: "codex", models: ["gpt-5.6-sol"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.6-sol",
    expected: at(3),
  },
  {
    name: "an account that lists no models is left out of an alias",
    accounts: [{ windows: [spent("five_hour", 1)] }, { models: [], windows: [] }],
    model: "opus",
    expected: at(1),
  },
  {
    name: "a hub thinking suffix routes by its base model",
    accounts: [
      { driver: "codex", models: ["gpt-5.2"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.2(high)",
    expected: at(3),
  },
  {
    name: "an own-driver account whose model list was unread still counts",
    accounts: [
      { windows: [spent("five_hour", 1)] },
      {
        driver: "antigravity",
        models: ["claude-sonnet-4-6"],
        windows: [spent("3p-5h", 8)],
      },
    ],
    model: "claude-sonnet-4-6",
    expected: at(1),
  },
])("hub pool reset: $name", ({ accounts, model, expected }) => {
  expect(
    UsageLimitSources.hubPoolResetAt(
      [hub(accounts)],
      ProviderDriverKind.make("claudeAgent"),
      model,
      NOW,
    ),
  ).toBe(expected);
});

it.effect("the reset fallback refreshes its hub, and a stalled hub cannot hold the failure", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const roomLeft = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: "http://hub.test" };
    const cached = {
      ...roomLeft,
      accounts: roomLeft.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          windows: account.usageLimits.windows.map((window) => ({ ...window, usedPercent: 99 })),
        },
      })),
    };
    let current: ReadonlyArray<UsageLimitSourceSnapshot> = [cached];
    let refresh: Effect.Effect<void> = Effect.sync(() => {
      current = [roomLeft];
    });
    let cooldowns: Effect.Effect<string | null> = Effect.succeed(null);
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt(ProviderDriverKind.make("claudeAgent"), "http://hub.test", null),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.sync(() => current),
              refresh: Effect.suspend(() => refresh),
              cooldownResetAt: () => Effect.suspend(() => cooldowns),
            }),
          ),
          Layer.provide(ServerSettings.layerTest({})),
        ),
      ),
    );
    // The last poll saw room; the account was spent after it.
    expect(yield* lookup).toBe(at(2));
    current = [cached];
    refresh = Effect.never;
    cooldowns = Effect.never;
    // Each hub read gets its own five seconds, then the failure is recorded without it.
    const stalled = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stalled)).toBeNull();
  }),
);

it.effect.each([
  { setting: true, expected: true },
  { setting: false, expected: false },
])("the reset fallback reports Auto-resume as $setting from settings", ({ setting, expected }) =>
  UsageLimitSources.UsageLimitResetFallback.pipe(
    Effect.flatMap((fallback) => fallback.autoResume),
    Effect.map((autoResume) => expect(autoResume).toBe(expected)),
    Effect.provide(
      UsageLimitSources.layerResetFallback.pipe(
        Layer.provide(Layer.mock(UsageLimitSources.UsageLimitSources)({})),
        Layer.provide(ServerSettings.layerTest({ autoResumeLimitedThreads: setting })),
      ),
    ),
  ),
);

const cooling = (retryAt: string, modelKey?: string) =>
  modelKey === undefined
    ? { scope: "credential", retry_at: retryAt }
    : { scope: "model", model_key: modelKey, retry_at: retryAt };

it.each([
  {
    name: "the first account to clear all its cooldowns refills the pool",
    cooldowns: [[cooling(at(1)), cooling(at(3), "claude-fable-5-2")], [cooling(at(2))]],
    expected: at(2),
  },
  {
    name: "a model cooldown blocks only its model",
    cooldowns: [[cooling(at(1), "claude-opus-5-5")], [cooling(at(2))]],
    expected: null,
  },
  {
    name: "a 1M-context selection matches the hub's model key",
    model: "claude-fable-5-2[1m]",
    cooldowns: [[cooling(at(0.5), "claude-fable-5-2")], [cooling(at(2))]],
    expected: at(0.5),
  },
  {
    name: "an account with no cooldown could have served the turn",
    cooldowns: [[cooling(at(1))], []],
    expected: null,
  },
  {
    name: "an expired cooldown leaves the account free",
    cooldowns: [[cooling(at(-1))], [cooling(at(2))]],
    expected: null,
  },
  {
    name: "an unreadable retry time is not guessed",
    cooldowns: [[cooling("soon")], [cooling(at(2))]],
    expected: null,
  },
  {
    name: "a cooldown about to end resumes after a short floor",
    cooldowns: [[cooling(DateTime.formatIso(DateTime.makeUnsafe(NOW + 2_000)))], [cooling(at(1))]],
    expected: DateTime.formatIso(DateTime.makeUnsafe(NOW + 10_000)),
  },
  {
    name: "an account refused for payment or permission is not the one that recovers",
    cooldowns: [[{ ...cooling(at(0.5), "claude-fable-5-2"), http_status: 403 }], [cooling(at(2))]],
    expected: at(2),
  },
  {
    name: "an expired refusal no longer marks the account refused",
    cooldowns: [[{ ...cooling(at(-1)), http_status: 403 }], [cooling(at(2))]],
    expected: null,
  },
  {
    name: "a refusal with no readable retry time still marks the account refused",
    cooldowns: [[{ scope: "credential", retry_at: null, http_status: 401 }], [cooling(at(2))]],
    expected: at(2),
  },
  {
    name: "a thinking-suffix selection matches the hub's base model key",
    model: "gpt-5.2(high)",
    drivers: ["codex", "codex"],
    driver: "codex",
    cooldowns: [[cooling(at(0.5), "gpt-5.2")], [cooling(at(2))]],
    expected: at(0.5),
  },
  {
    name: "a pool refused only for payment or permission has no reset",
    cooldowns: [
      [{ ...cooling(at(0.5)), http_status: 402 }],
      [{ ...cooling(at(1)), http_status: 401 }],
    ],
    expected: null,
  },
  {
    name: "a hub that nulls an account's cooldowns leaves it free",
    cooldowns: [null, [cooling(at(1))]],
    expected: null,
  },
  {
    name: "an account the hub did not report is not guessed",
    cooldowns: [[cooling(at(1))]],
    expected: null,
  },
  {
    name: "another driver's free account does not hold the pool",
    drivers: ["claudeAgent", "claudeAgent", "codex"],
    cooldowns: [[cooling(at(1))], [cooling(at(2))], []],
    expected: at(1),
  },
])("hub pool cooldown reset: $name", ({ cooldowns, drivers, driver, model, expected }) => {
  const snapshot = hub(
    (drivers ?? ["claudeAgent", "claudeAgent"]).map((driver) => ({ driver, windows: [] })),
  );
  expect(
    UsageLimitSources.hubPoolCooldownResetAt(
      [
        {
          snapshot,
          cooldowns: new Map(cooldowns.map((list, index) => [`account-${index}`, list])),
        },
      ],
      ProviderDriverKind.make(driver ?? "claudeAgent"),
      model ?? "claude-fable-5-2",
      NOW,
    ),
  ).toBe(expected);
});

it.effect("the reset fallback asks the hub's cooldowns only when usage windows name no reset", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    let current: ReadonlyArray<UsageLimitSourceSnapshot> = [
      { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: "http://hub.test" },
    ];
    const asked: Array<string | null> = [];
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt(ProviderDriverKind.make("claudeAgent"), "http://hub.test", "claude-x"),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.sync(() => current),
              refresh: Effect.void,
              cooldownResetAt: (_endpoint, _driver, model) =>
                Effect.sync(() => {
                  asked.push(model);
                  return at(0.25);
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest({})),
        ),
      ),
    );
    expect(yield* lookup).toBe(at(2));
    expect(asked).toEqual([]);
    current = [{ ...hub([{ windows: [] }]), origin: "http://hub.test" }];
    expect(yield* lookup).toBe(at(0.25));
    expect(asked).toEqual(["claude-x"]);
  }),
);

it.effect(
  "reads the cooldowns of the configured hub at the endpoint with its management key",
  () => {
    const authorizations = new Set<string | undefined>();
    let secondAccountCooling = true;
    const client = HttpClient.make((request, url) =>
      Effect.sync(() => {
        authorizations.add(request.headers.authorization);
        const files = [
          {
            id: "a.json",
            auth_index: "a",
            provider: "claude",
            cooldowns: [{ scope: "credential", reason: "credential_quota", retry_at: at(1) }],
          },
          {
            id: "b.json",
            auth_index: "b",
            provider: "claude",
            cooldowns: secondAccountCooling
              ? [{ scope: "model", model_key: "claude-x", reason: "quota", retry_at: at(2) }]
              : null,
          },
        ];
        const body = url.pathname.endsWith("/auth-files")
          ? { files }
          : url.pathname.endsWith("/api-call")
            ? {
                status_code: 200,
                body: JSON.stringify({ five_hour: { utilization: 12, resets_at: at(4) } }),
              }
            : null;
        return HttpClientResponse.fromWeb(
          request,
          body === null ? Response.json({}, { status: 404 }) : Response.json(body),
        );
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      const claude = ProviderDriverKind.make("claudeAgent");
      expect(yield* sources.cooldownResetAt("http://hub.test:8317", claude, "claude-x")).toBe(
        at(1),
      );
      expect(
        yield* sources.cooldownResetAt("http://elsewhere.test", claude, "claude-x"),
      ).toBeNull();
      secondAccountCooling = false;
      expect(yield* sources.cooldownResetAt("http://hub.test:8317", claude, "claude-x")).toBeNull();
      expect([...authorizations]).toEqual(["Bearer hub-key"]);
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("hub")]: {
              kind: "cliproxy",
              url: "http://hub.test:8317",
              managementKey: "hub-key",
              enabled: true,
            },
            [UsageLimitSourceId.make("disabled-hub")]: {
              kind: "cliproxy",
              url: "http://hub.test:8317",
              managementKey: "other-key",
              enabled: false,
            },
          },
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
        }),
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect("does not read a moved hub's cooldowns into the old hub's accounts", () => {
  const hosts: Array<string> = [];
  const client = HttpClient.make((request, url) => {
    hosts.push(`${url.host}${url.pathname}`);
    // The new hub's first usage read stalls, so the old hub's snapshot stays cached.
    if (url.host === "new-hub.test" && url.pathname.endsWith("/api-call")) return Effect.never;
    const files = [
      {
        id: "a.json",
        auth_index: "a",
        provider: "claude",
        cooldowns: [{ scope: "credential", retry_at: at(url.host === "new-hub.test" ? 2 : 1) }],
      },
    ];
    const body = url.pathname.endsWith("/auth-files")
      ? { files }
      : url.pathname.endsWith("/api-call")
        ? {
            status_code: 200,
            body: JSON.stringify({ five_hour: { utilization: 1, resets_at: at(4) } }),
          }
        : null;
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        body === null ? Response.json({}, { status: 404 }) : Response.json(body),
      ),
    );
  });
  const hubAt = (url: string) => ({
    [UsageLimitSourceId.make("hub")]: {
      kind: "cliproxy" as const,
      url,
      managementKey: "key",
      enabled: true,
    },
  });
  return Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const settings = yield* ServerSettings.ServerSettingsService;
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const claude = ProviderDriverKind.make("claudeAgent");
    expect(yield* sources.cooldownResetAt("http://old-hub.test", claude, "claude-x")).toBe(at(1));
    yield* settings.updateSettings({ usageLimitSources: hubAt("http://new-hub.test") });
    yield* Effect.forkChild(sources.refresh);
    yield* TestClock.adjust("1 second");
    expect((yield* sources.current)[0]?.origin).toBe("http://old-hub.test");
    const before = hosts.length;
    expect(yield* sources.cooldownResetAt("http://old-hub.test", claude, "claude-x")).toBeNull();
    expect(hosts.slice(before)).toEqual([]);
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({ usageLimitSources: hubAt("http://old-hub.test") }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});
