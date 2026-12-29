import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, RpcClientId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  ServerConfigStreamEvent,
  applyUsageLimitSourceCheckStamps,
  usageLimitSourceCheckStamps,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

const layerEmptySecretResolver = Layer.succeed(
  SecretResolver.SecretResolver,
  SecretResolver.SecretResolver.of({
    label: (provider) => Effect.succeed(provider),
    read: (references) => Effect.succeed(references.map(() => undefined)),
    invalidate: () => Effect.void,
  }),
);

const layerBackgroundPolicy = BackgroundPolicy.layer.pipe(
  Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
);

const layerUsageTestEnv = (
  overrides: Parameters<typeof ServerSettings.layerTest>[0],
  httpClient: HttpClient.HttpClient,
  secretResolver: Layer.Layer<SecretResolver.SecretResolver> = layerEmptySecretResolver,
) =>
  Layer.mergeAll(
    layerBackgroundPolicy,
    secretResolver,
    Layer.succeed(HttpClient.HttpClient, httpClient),
    NodeCrypto.layer,
  ).pipe(Layer.provideMerge(ServerSettings.layerTest(overrides)));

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
    Effect.provide(
      layerUsageTestEnv(
        {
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
        },
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
    ),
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
    // The token may scope the dataset, so this source is never shared across environments.
    expect(snapshot?.endpoint).toBeUndefined();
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
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("quota")]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        },
        client,
      ),
    ),
  );
});

const countHttpQuotaReadsAfterProfileSwitch = (
  from: "performance" | "battery-saver",
  to: "performance" | "battery-saver",
) => {
  let requests = 0;
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests += 1;
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          version: 1,
          accounts: [
            {
              id: "account",
              label: "External plan",
              windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 }],
            },
          ],
        }),
      );
    }),
  );
  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    yield* backgroundPolicy.reportClientActivity(
      AuthSessionId.make("session-1"),
      RpcClientId.make(1),
      {
        clientId: "test-client",
        clientKind: "web",
        visible: true,
        focused: true,
        recentlyInteracted: true,
        scopes: [{ type: "provider-status" }],
        ttlMs: 120_000,
        observedAt: yield* DateTime.now,
      },
    );
    const updates = yield* Queue.unbounded<ServerSettingsValue>();
    const seen = yield* Queue.unbounded<void>();
    const select = (profile: "performance" | "battery-saver") =>
      settings.updateSettings({ backgroundActivity: { profile, schemaVersion: 1, overrides: {} } });
    yield* select(from);
    const sources = yield* UsageLimitSources.make.pipe(
      Effect.provideService(
        ServerSettings.ServerSettingsService,
        ServerSettings.ServerSettingsService.of({
          ...settings,
          subscribeChanges: Effect.succeed(
            Stream.fromQueue(updates).pipe(Stream.tap(() => Queue.offer(seen, undefined))),
          ),
        }),
      ),
    );
    yield* sources.streamChanges.pipe(
      Stream.filter((rows) => rows.length > 0),
      Stream.runHead,
    );
    yield* TestClock.adjust("10 seconds");
    yield* Queue.offer(updates, yield* select(to));
    yield* Queue.take(seen);
    yield* TestClock.adjust("65 seconds");
    return requests;
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("quota")]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        },
        client,
      ),
    ),
  );
};

it.effect.each([
  {
    name: "moves to the shorter interval when the profile speeds up",
    // Battery Saver (15 min) to Performance (1 min) at 10s: the next read lands by 75s.
    from: "battery-saver" as const,
    to: "performance" as const,
    expected: 2,
  },
  {
    name: "drops the old shorter timer when the profile slows down",
    // Performance to Battery Saver at 10s: the old one-minute timer must not read at 60s.
    from: "performance" as const,
    to: "battery-saver" as const,
    expected: 1,
  },
])("an HTTP quota refresh $name", ({ from, to, expected }) =>
  Effect.gen(function* () {
    expect(yield* countHttpQuotaReadsAfterProfileSwitch(from, to)).toBe(expected);
  }),
);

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
    Effect.provide(
      layerUsageTestEnv(
        {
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
        },
        HttpClient.make((request) =>
          Effect.sync(() => {
            authorizations.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
          }),
        ),
        Layer.succeed(
          SecretResolver.SecretResolver,
          SecretResolver.SecretResolver.of({
            label: (provider) => Effect.succeed(provider),
            read: (references) =>
              Effect.succeed(
                references.map((reference) =>
                  reference.reference === "cliproxy#key" ? "resolved-key" : undefined,
                ),
              ),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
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
    name: "unknown when a spent window has no reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window does not block another model",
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
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt(ProviderDriverKind.make("claudeAgent"), "http://hub.test", null),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            Layer.succeed(
              UsageLimitSources.UsageLimitSources,
              UsageLimitSources.UsageLimitSources.of({
                current: Effect.sync(() => current),
                refresh: Effect.suspend(() => refresh),
                streamChanges: Stream.empty,
                consumeResetCredit: () => Effect.die("unused"),
              }),
            ),
          ),
        ),
      ),
    );
    // The last poll saw room; the account was spent after it.
    expect(yield* lookup).toBe(at(2));
    current = [cached];
    refresh = Effect.never;
    const stalled = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stalled)).toBeNull();
  }),
);

it.effect(
  "keeps checkedAt fresh for pooled multi-environment limits on unchanged polls while ignoring unrelated settings edits",
  () => {
    let usedPercent = 35;
    let pollCount = 0;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          pollCount += 1;
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              files: [
                {
                  id: "first.json",
                  auth_index: "a",
                  provider: "codex",
                  email: "first@example.com",
                  id_token: { chatgpt_account_id: "account-a" },
                },
              ],
            }),
          );
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            status_code: 200,
            body: JSON.stringify({
              plan_type: "pro",
              rate_limit: {
                secondary_window: {
                  used_percent: usedPercent,
                  reset_at: 4070908800,
                  limit_window_seconds: 604800,
                },
              },
            }),
          }),
        );
      }),
    );
    const usageLimitSources = {
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy" as const,
        url: "http://hub.test:8317",
        managementKey: "management-secret",
        enabled: true,
      },
    };
    const otherEnvironmentProvider = (checkedAt: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "first@example.com", label: "Pro" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 60 }],
      },
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const hubSettings = yield* settings.getSettings;
        const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
        const settingsPulled = yield* Queue.unbounded<void>();
        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              subscribeChanges: Effect.succeed(
                Stream.fromQueue(settingsChanges).pipe(
                  Stream.tap(() => Queue.offer(settingsPulled, undefined)),
                ),
              ),
            }),
          ),
        );

        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );
        // Wait for the startup refresh to settle before exercising subsequent refreshes and settings edits.
        const initial = yield* Queue.take(emissions);
        expect(initial[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(35);
        const initialCheckedAt = initial[0]!.checkedAt;
        const peerCheckedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW + 60_000));
        const expectedRefreshedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW + 120_000));

        const hubEnv = EnvironmentId.make("env-hub");
        const peerEnv = EnvironmentId.make("env-peer");
        const pooledFor = (hubSources: ReadonlyArray<UsageLimitSourceSnapshot>) =>
          collectLimitAccounts(
            new Map([
              [
                hubEnv,
                {
                  entry: { target: { label: "Hub" } },
                  serverConfig: { providers: [], usageLimitSources: hubSources },
                },
              ],
              [
                peerEnv,
                {
                  entry: { target: { label: "Peer" } },
                  serverConfig: { providers: [otherEnvironmentProvider(peerCheckedAt)] },
                },
              ],
            ]),
          );

        // Before the hub re-polls, the peer's newer reading wins.
        expect(pooledFor(initial)[0]?.limits.windows[0]?.usedPercent).toBe(60);

        // A successful hub poll with unchanged quota advances checkedAt so the hub wins again.
        yield* TestClock.adjust("2 minutes");
        yield* sources.refresh;
        const refreshed = yield* Queue.take(emissions);
        const refreshedCheckedAt = refreshed[0]!.checkedAt;
        expect(refreshedCheckedAt).toBe(expectedRefreshedAt);
        expect(refreshedCheckedAt > initialCheckedAt).toBe(true);
        expect((yield* sources.current)[0]?.checkedAt).toBe(refreshedCheckedAt);

        // Applying only the compact check-stamp delta keeps the pooled hub reading freshest.
        const stamps = usageLimitSourceCheckStamps(initial, refreshed);
        const clientSources = applyUsageLimitSourceCheckStamps(initial, stamps);
        expect(pooledFor(clientSources)[0]?.limits.checkedAt).toBe(expectedRefreshedAt);
        expect(pooledFor(clientSources)[0]?.limits.windows[0]?.usedPercent).toBe(35);

        // Unrelated settings edits with structurally identical usageLimitSources do not trigger a poll.
        const pollsBeforeSettingsEdit = pollCount;
        const toggled = yield* settings.updateSettings({
          defaultAutoPull: !hubSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...toggled,
          usageLimitSources: structuredClone(toggled.usageLimitSources),
        });
        yield* Queue.take(settingsPulled);
        const restored = yield* settings.updateSettings({
          defaultAutoPull: hubSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...restored,
          usageLimitSources: structuredClone(restored.usageLimitSources),
        });
        yield* Queue.take(settingsPulled);
        yield* Effect.yieldNow;
        expect(pollCount).toBe(pollsBeforeSettingsEdit);

        // A real quota change publishes immediately as the very next stream item.
        usedPercent = 52;
        yield* TestClock.adjust("1 minute");
        yield* sources.refresh;
        const updated = yield* Queue.take(emissions);
        expect(updated[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(52);
      }).pipe(Effect.provide(layerUsageTestEnv({ usageLimitSources }, client)));
    });
  },
);

it.effect(
  "subscribes to settings changes before the initial getSettings read so edits in flight are not missed",
  () => {
    const addedSettings: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      usageLimitSources: {
        [UsageLimitSourceId.make("late-hub")]: {
          kind: "cliproxy",
          url: "http://late-hub.test:8317",
          managementKey: "management-secret",
          enabled: true,
        },
      },
    };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
        }
        return HttpClientResponse.fromWeb(request, Response.json({ status_code: 200, body: "{}" }));
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const changesPubSub = yield* PubSub.unbounded<ServerSettingsValue>();
        const releaseInitialReads = yield* Deferred.make<void>();
        const allInitialReadsStarted = yield* Deferred.make<void>();
        let initialPhase = true;
        let waitingInitialReads = 0;
        let currentSettings: ServerSettingsValue = DEFAULT_SERVER_SETTINGS;

        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              getSettings: Effect.suspend(() => {
                // Hold startup getSettings reads (watcher, interval, initial refresh) while an edit lands.
                if (initialPhase) {
                  waitingInitialReads += 1;
                  const notify =
                    waitingInitialReads === 3
                      ? Deferred.succeed(allInitialReadsStarted, undefined)
                      : Effect.void;
                  return notify.pipe(
                    Effect.andThen(Deferred.await(releaseInitialReads)),
                    Effect.as(DEFAULT_SERVER_SETTINGS),
                  );
                }
                return Effect.sync(() => currentSettings);
              }),
              subscribeChanges: PubSub.subscribe(changesPubSub).pipe(
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            }),
          ),
        );
        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );

        yield* Deferred.await(allInitialReadsStarted);
        // Publish the new source while the watcher's initial getSettings is still in flight.
        initialPhase = false;
        currentSettings = addedSettings;
        yield* PubSub.publish(changesPubSub, addedSettings);
        yield* Deferred.succeed(releaseInitialReads, undefined);

        const snapshots = yield* Queue.take(emissions);
        expect(snapshots.map((source) => source.id)).toEqual(["late-hub"]);
      }).pipe(Effect.provide(layerUsageTestEnv({}, client)));
    });
  },
);

it.effect(
  "re-polls secret-backed usage limit sources when secretProviders changes without polling on unrelated settings",
  () => {
    let secretReady = false;
    let pollCount = 0;
    const providerId = SecretProviderId.make("homelab");
    const usageLimitSources = {
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy" as const,
        url: "http://hub.test:8317",
        managementKey: { provider: providerId, reference: "hub-key" },
        enabled: true,
      },
    };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          pollCount += 1;
          return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
        }
        return HttpClientResponse.fromWeb(request, Response.json({ status_code: 200, body: "{}" }));
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
        const settingsPulled = yield* Queue.unbounded<void>();
        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              subscribeChanges: Effect.succeed(
                Stream.fromQueue(settingsChanges).pipe(
                  Stream.tap(() => Queue.offer(settingsPulled, undefined)),
                ),
              ),
            }),
          ),
        );

        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );
        const initial = yield* Queue.take(emissions);
        expect(initial[0]?.error).toBe(
          "Could not read the management key from its secret provider.",
        );
        expect(pollCount).toBe(0);

        const currentSettings = yield* settings.getSettings;
        const unrelated = yield* settings.updateSettings({
          defaultAutoPull: !currentSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...unrelated,
          usageLimitSources: structuredClone(unrelated.usageLimitSources),
          secretProviders: structuredClone(unrelated.secretProviders),
        });
        yield* Queue.take(settingsPulled);
        yield* Effect.yieldNow;
        expect(pollCount).toBe(0);

        secretReady = true;
        const withProvider = yield* settings.updateSettings({
          secretProviders: {
            [providerId]: {
              kind: SecretProviderKind.make("vault"),
              label: "Homelab",
              config: { url: "https://vault.test" },
            },
          },
        });
        yield* Queue.offer(settingsChanges, withProvider);
        yield* Queue.take(settingsPulled);
        const recovered = yield* Queue.take(emissions);
        expect(recovered[0]?.error).toBeUndefined();
        expect(pollCount).toBe(1);
      }).pipe(
        Effect.provide(
          layerUsageTestEnv(
            { usageLimitSources },
            client,
            Layer.succeed(
              SecretResolver.SecretResolver,
              SecretResolver.SecretResolver.of({
                label: (provider) => Effect.succeed(provider),
                read: (references) =>
                  Effect.succeed(
                    references.map(() => (secretReady ? "resolved-secret" : undefined)),
                  ),
                invalidate: () => Effect.void,
              }),
            ),
          ),
        ),
      );
    });
  },
);

it.effect(
  "preserves last good readings during 429 Retry-After cooldowns across refreshes, skips invalid-auth accounts, and prunes removed hubs",
  () => {
    const hubId = UsageLimitSourceId.make("hub");
    const hubConfig = {
      kind: "cliproxy" as const,
      url: "http://hub.test:8317",
      managementKey: "management-secret",
      enabled: true,
    };
    const usageLimitSources = {
      [hubId]: hubConfig,
    };
    const apiCalls = new Map<string, number>();
    let claudeAResponse: {
      status_code: number;
      header?: Record<string, ReadonlyArray<string>>;
      body: string;
    } = {
      status_code: 200,
      body: JSON.stringify({ five_hour: { utilization: 42, resets_at: null } }),
    };
    let deadAuthStatus: { status: string; status_message: string; unavailable: boolean } = {
      status: "error",
      status_message: "unauthorized (refresh token invalid) token=secret-do-not-expose",
      unavailable: true,
    };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/auth-files/models")) {
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }));
        }
        if (path.endsWith("/auth-files")) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              files: [
                {
                  id: "claude-a.json",
                  auth_index: "ca",
                  provider: "claude",
                  email: "a@example.com",
                },
                {
                  id: "claude-dead.json",
                  auth_index: "cd",
                  provider: "claude",
                  email: "dead@example.com",
                  ...deadAuthStatus,
                },
              ],
            }),
          );
        }
        const rawBody =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
        const parsed = JSON.parse(rawBody) as { auth_index: string };
        apiCalls.set(parsed.auth_index, (apiCalls.get(parsed.auth_index) ?? 0) + 1);
        if (parsed.auth_index === "ca") {
          return HttpClientResponse.fromWeb(request, Response.json(claudeAResponse));
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            status_code: 200,
            body: JSON.stringify({ five_hour: { utilization: 11, resets_at: null } }),
          }),
        );
      }),
    );

    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
        const sources = yield* UsageLimitSources.make;
        yield* backgroundPolicy.reportClientActivity(
          AuthSessionId.make("session-1"),
          RpcClientId.make(1),
          {
            clientId: "test-client",
            clientKind: "web",
            visible: true,
            focused: true,
            recentlyInteracted: true,
            scopes: [{ type: "provider-status" }],
            ttlMs: 120_000,
            observedAt: yield* DateTime.now,
          },
        );

        const initial = yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length > 0),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        );
        expect(initial[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(42);
        expect(initial[0]?.accounts[1]?.usageLimits.unavailable).toEqual({
          reason: "probeFailed",
          message:
            "The hub account's credentials are invalid or expired. Re-authenticate the account in the hub.",
        });
        expect(JSON.stringify(initial)).not.toContain("secret-do-not-expose");
        expect(apiCalls.get("ca")).toBe(1);
        expect(apiCalls.get("cd") ?? 0).toBe(0);

        // Next refresh hits Cloudflare 429 with Retry-After: 3600; last good 42% reading is kept.
        claudeAResponse = {
          status_code: 429,
          header: { "Retry-After": ["3600"] },
          body: JSON.stringify({ error: { type: "rate_limit_error" } }),
        };
        yield* TestClock.adjust("5 minutes");
        yield* sources.refresh;
        const rateLimited = yield* sources.current;
        expect(rateLimited[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(42);
        expect(apiCalls.get("ca")).toBe(2);

        // Subsequent manual and reset-fallback refreshes inside the 1-hour Retry-After window do not re-hit upstream.
        yield* TestClock.adjust("10 minutes");
        yield* sources.refresh;
        yield* sources.refresh;
        expect(apiCalls.get("ca")).toBe(2);
        expect(apiCalls.get("cd") ?? 0).toBe(0);
        expect((yield* sources.current)[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(
          42,
        );

        // Once the 60-minute Retry-After expires, the next refresh probes and updates to 18%.
        claudeAResponse = {
          status_code: 200,
          body: JSON.stringify({ five_hour: { utilization: 18, resets_at: null } }),
        };
        yield* TestClock.adjust("50 minutes");
        yield* sources.refresh;
        expect(apiCalls.get("ca")).toBe(3);
        expect((yield* sources.current)[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(
          18,
        );

        // Trigger another 429 cooldown, then disable and re-enable the hub: pruning clears its cooldown.
        claudeAResponse = {
          status_code: 429,
          header: { "Retry-After": ["3600"] },
          body: JSON.stringify({ error: { type: "rate_limit_error" } }),
        };
        yield* sources.refresh;
        expect(apiCalls.get("ca")).toBe(4);
        yield* settings.updateSettings({
          usageLimitSources: {
            [hubId]: { ...hubConfig, enabled: false },
          },
        });
        yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length === 0),
          Stream.runHead,
        );
        expect(yield* sources.current).toEqual([]);

        // Re-enabling the hub triggers the settings-change refresh; pruning cleared the 429 cooldown.
        claudeAResponse = {
          status_code: 200,
          body: JSON.stringify({ five_hour: { utilization: 27, resets_at: null } }),
        };
        deadAuthStatus = { status: "active", status_message: "", unavailable: false };
        yield* settings.updateSettings({ usageLimitSources });
        const reenabled = yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length > 0),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        );
        expect(apiCalls.get("ca")).toBe(5);
        expect(apiCalls.get("cd")).toBe(1);
        expect(reenabled[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(27);
        expect(reenabled[0]?.accounts[1]?.usageLimits.windows[0]?.usedPercent).toBe(11);

        // When a previously healthy account hits upstream 401, surface the 401 error instead of stale bars.
        claudeAResponse = {
          status_code: 401,
          body: JSON.stringify({ error: "unauthorized" }),
        };
        yield* sources.refresh;
        const after401 = yield* sources.current;
        expect(apiCalls.get("ca")).toBe(6);
        expect(after401[0]?.accounts[0]?.usageLimits.windows).toEqual([]);
        expect(after401[0]?.accounts[0]?.usageLimits.unavailable).toEqual({
          reason: "probeFailed",
          message: "The provider refused the hub request (HTTP 401).",
        });
        // Subsequent refresh during active 401 hold keeps showing the 401 error without re-polling.
        yield* sources.refresh;
        expect(apiCalls.get("ca")).toBe(6);
        expect((yield* sources.current)[0]?.accounts[0]?.usageLimits.unavailable?.message).toBe(
          "The provider refused the hub request (HTTP 401).",
        );

        // When a previously healthy account's credentials later fail in auth-files, surface the
        // re-authentication error instead of masking it behind the stale 11% bar.
        deadAuthStatus = {
          status: "error",
          status_message: "unauthorized (refresh token invalid)",
          unavailable: true,
        };
        yield* sources.refresh;
        const afterExpiry = yield* sources.current;
        expect(apiCalls.get("cd")).toBe(3);
        expect(afterExpiry[0]?.accounts[1]?.usageLimits.windows).toEqual([]);
        expect(afterExpiry[0]?.accounts[1]?.usageLimits.unavailable).toEqual({
          reason: "probeFailed",
          message:
            "The hub account's credentials are invalid or expired. Re-authenticate the account in the hub.",
        });
      }).pipe(Effect.provide(layerUsageTestEnv({ usageLimitSources }, client)));
    });
  },
);

it.effect(
  "isolates malformed hub URLs with keys, respects 429 cooldowns during UsageLimitResetFallback, and keeps cooling siblings across credit redemptions",
  () => {
    const healthyHubId = UsageLimitSourceId.make("healthy-hub");
    const badHubId = UsageLimitSourceId.make("bad-hub");
    const usageLimitSources = {
      [healthyHubId]: {
        kind: "cliproxy" as const,
        url: "http://hub.test:8317",
        managementKey: "management-secret",
        enabled: true,
      },
      [badHubId]: {
        kind: "cliproxy" as const,
        url: "localhost:8317",
        managementKey: "management-secret",
        enabled: true,
      },
    };
    const apiCalls = new Map<string, number>();
    let claudeStatus = 200;
    let codexStatus = 200;
    let failAuthFilesAfterReset = false;
    let failNextAuthFiles = false;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/auth-files/models")) {
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }));
        }
        if (path.endsWith("/auth-files")) {
          if (failNextAuthFiles) {
            failNextAuthFiles = false;
            return HttpClientResponse.fromWeb(request, Response.json({}, { status: 503 }));
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              files: [
                {
                  id: "claude-a.json",
                  auth_index: "ca",
                  provider: "claude",
                  email: "a@example.com",
                },
                {
                  id: "codex-b.json",
                  auth_index: "cb",
                  provider: "codex",
                  email: "b@example.com",
                  id_token: { chatgpt_account_id: "acct-b" },
                },
              ],
            }),
          );
        }
        if (path.endsWith("/reset-quota")) {
          if (failAuthFilesAfterReset) {
            failAuthFilesAfterReset = false;
            failNextAuthFiles = true;
          }
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 200 }));
        }
        const rawBody =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
        const parsed = JSON.parse(rawBody) as { auth_index: string; url?: string };
        if (
          !parsed.url?.endsWith("rate-limit-reset-credits") &&
          !parsed.url?.endsWith("/consume")
        ) {
          apiCalls.set(parsed.auth_index, (apiCalls.get(parsed.auth_index) ?? 0) + 1);
        }
        if (parsed.auth_index === "ca") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              claudeStatus === 429
                ? {
                    status_code: 429,
                    header: { "Retry-After": ["3600"] },
                    body: JSON.stringify({ error: { type: "rate_limit_error" } }),
                  }
                : {
                    status_code: 200,
                    body: JSON.stringify({
                      five_hour: { utilization: 100, resets_at: at(2) },
                    }),
                  },
            ),
          );
        }
        if (parsed.url?.endsWith("/consume")) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ status_code: 200, body: JSON.stringify({ code: "reset" }) }),
          );
        }
        if (parsed.url?.endsWith("rate-limit-reset-credits")) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ status_code: 200, body: JSON.stringify({ credits: [] }) }),
          );
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            codexStatus === 200
              ? {
                  status_code: 200,
                  body: JSON.stringify({
                    plan_type: "pro",
                    rate_limit: { primary_window: { used_percent: 95 } },
                  }),
                }
              : { status_code: 503, body: JSON.stringify({ error: "unavailable" }) },
          ),
        );
      }),
    );

    const sourcesLayer = Layer.effect(UsageLimitSources.UsageLimitSources, UsageLimitSources.make);
    const layer = UsageLimitSources.layerResetFallback.pipe(
      Layer.provideMerge(sourcesLayer),
      Layer.provide(layerUsageTestEnv({ usageLimitSources }, client)),
    );

    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const sources = yield* UsageLimitSources.UsageLimitSources;
        const fallback = yield* UsageLimitSources.UsageLimitResetFallback;

        const initial = yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length === 2),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        );
        // Malformed hub URL with a management key does not break the healthy hub.
        expect(initial.find((row) => row.id === badHubId)?.error).toBe("The hub URL is not valid.");
        expect(
          initial.find((row) => row.id === healthyHubId)?.accounts[0]?.usageLimits.windows[0]
            ?.usedPercent,
        ).toBe(100);

        // Put claude-a into a 1-hour 429 cooldown; UsageLimitResetFallback.resetAt must not re-hit upstream.
        claudeStatus = 429;
        yield* sources.refresh;
        expect(apiCalls.get("ca")).toBe(2);
        const resetAt = yield* fallback.resetAt(
          ProviderDriverKind.make("claudeAgent"),
          "http://hub.test:8317",
          null,
        );
        expect(resetAt).toBe(at(2));
        expect(apiCalls.get("ca")).toBe(2);

        // Redeeming a Codex credit keeps claude-a's last good reading intact even if codex's re-read fails.
        codexStatus = 503;
        expect(
          yield* sources.consumeResetCredit({
            sourceId: healthyHubId,
            accountId: "codex-b.json",
            creditId: "credit-1",
          }),
        ).toEqual({ outcome: "reset" });
        const afterRedeem = (yield* sources.current).find((row) => row.id === healthyHubId);
        expect(afterRedeem?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(100);
        expect(afterRedeem?.accounts[1]?.usageLimits.unavailable?.reason).toBe("probeFailed");
        expect(apiCalls.get("ca")).toBe(2);

        // A transient ordinary auth-files failure also keeps cooling healthy siblings intact until recovery.
        failNextAuthFiles = true;
        yield* sources.refresh;
        const afterTransientListFailure = (yield* sources.current).find(
          (row) => row.id === healthyHubId,
        );
        expect(afterTransientListFailure?.error).toBe("The hub answered with HTTP 503.");
        expect(afterTransientListFailure?.accounts.map((account) => account.id)).toEqual([
          "claude-a.json",
        ]);
        expect(afterTransientListFailure?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(
          100,
        );
        // An errored snapshot may omit unread accounts, so hubPoolResetAt must return null.
        expect(
          UsageLimitSources.hubPoolResetAt(
            [afterTransientListFailure!],
            ProviderDriverKind.make("claudeAgent"),
            null,
            NOW,
          ),
        ).toBeNull();

        // If the post-redemption auth-files refresh itself fails, keep cooling healthy siblings
        // while still excluding the redeemed account and exposing the hub error.
        failAuthFilesAfterReset = true;
        expect(
          yield* sources.consumeResetCredit({
            sourceId: healthyHubId,
            accountId: "codex-b.json",
            creditId: "credit-2",
          }),
        ).toEqual({ outcome: "reset" });
        const afterFailedList = (yield* sources.current).find((row) => row.id === healthyHubId);
        expect(afterFailedList?.error).toBe("The hub answered with HTTP 503.");
        expect(afterFailedList?.accounts.map((account) => account.id)).toEqual(["claude-a.json"]);
        expect(afterFailedList?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(100);
      }).pipe(Effect.provide(layer));
    });
  },
);
