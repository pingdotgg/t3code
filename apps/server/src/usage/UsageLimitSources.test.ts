import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
import { collectLimitAccounts, deterministicUsageResetJitterMs } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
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
      Stream.filter((next) => next.length === 2),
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
  "publishes fast sources progressively without waiting for slow sources and never resurrects a disabled source",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const slowStarted = yield* Deferred.make<void>();
      const releaseSlow = yield* Deferred.make<void>();
      const fastHubId = UsageLimitSourceId.make("fast-hub");
      const slowHubId = UsageLimitSourceId.make("slow-hub");
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          const url = new URL(request.url);
          if (url.hostname === "slow.test") {
            yield* Deferred.succeed(slowStarted, undefined);
            yield* Deferred.await(releaseSlow);
          }
          return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
        }),
      );
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const sources = yield* UsageLimitSources.make;
        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );

        // Fast source publishes while slow source is still in flight.
        yield* Deferred.await(slowStarted);
        const first = yield* Queue.take(emissions);
        expect(first.map((source) => source.id)).toEqual([fastHubId]);

        // Disable slow-hub while its read is still blocked, then release the slow read.
        yield* settings.updateSettings({
          usageLimitSources: {
            [fastHubId]: {
              kind: "cliproxy",
              url: "http://fast.test:8317",
              managementKey: "secret",
              enabled: true,
            },
            [slowHubId]: {
              kind: "cliproxy",
              url: "http://slow.test:8317",
              managementKey: "secret",
              enabled: false,
            },
          },
        });
        yield* sources.refresh;
        yield* Deferred.succeed(releaseSlow, undefined);
        yield* Effect.yieldNow;
        expect((yield* sources.current).map((source) => source.id)).toEqual([fastHubId]);
      }).pipe(
        Effect.provide(
          layerUsageTestEnv(
            {
              usageLimitSources: {
                [fastHubId]: {
                  kind: "cliproxy",
                  url: "http://fast.test:8317",
                  managementKey: "secret",
                  enabled: true,
                },
                [slowHubId]: {
                  kind: "cliproxy",
                  url: "http://slow.test:8317",
                  managementKey: "secret",
                  enabled: true,
                },
              },
            },
            client,
          ),
        ),
      );
    }),
);

it.effect("automaticRefresh respects hub interval while refresh bypasses it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    let authFileReads = 0;
    const hubId = UsageLimitSourceId.make("hub");
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          authFileReads += 1;
        }
        return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
      }),
    );
    yield* Effect.gen(function* () {
      const sources = yield* UsageLimitSources.make;
      yield* sources.streamChanges.pipe(
        Stream.filter((rows) => rows.length > 0),
        Stream.runHead,
      );
      expect(authFileReads).toBe(1);

      yield* TestClock.adjust("2 minutes");
      yield* sources.automaticRefresh;
      expect(authFileReads).toBe(1);

      yield* sources.refresh;
      expect(authFileReads).toBe(2);

      yield* TestClock.adjust("6 minutes");
      yield* sources.automaticRefresh;
      expect(authFileReads).toBe(3);
    }).pipe(
      Effect.provide(
        layerUsageTestEnv(
          {
            usageLimitSources: {
              [hubId]: {
                kind: "cliproxy",
                url: "http://hub.test:8317",
                managementKey: "secret",
                enabled: true,
              },
            },
          },
          client,
        ),
      ),
    );
  }),
);

it.effect(
  "uses If-None-Match / 304 Not Modified for HTTP quota sources and clears ETag on URL or token change",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const quotaId = UsageLimitSourceId.make("quota");
      const ifNoneMatchHeaders: Array<string | undefined> = [];
      const accountsV1 = [
        {
          id: "account",
          label: "Plan V1",
          windows: [{ id: "monthly", kind: "monthly" as const, label: "Monthly", usedPercent: 25 }],
        },
      ];
      const accountsV2 = [
        {
          id: "account",
          label: "Plan V2",
          windows: [{ id: "monthly", kind: "monthly" as const, label: "Monthly", usedPercent: 60 }],
        },
      ];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const sentEtag = request.headers["if-none-match"];
          ifNoneMatchHeaders.push(sentEtag);
          if (sentEtag === '"v1-etag"') {
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, { status: 304, headers: { ETag: '"v1-etag"' } }),
            );
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                version: 1,
                accounts:
                  request.headers.authorization === "Bearer token-2" ? accountsV2 : accountsV1,
              }),
              {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  ETag:
                    request.headers.authorization === "Bearer token-2" ? '"v2-etag"' : '"v1-etag"',
                },
              },
            ),
          );
        }),
      );
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const sources = yield* UsageLimitSources.make;
        yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length > 0),
          Stream.runHead,
        );
        const first = (yield* sources.current)[0]!;
        expect(first.quotaAccounts).toEqual(accountsV1);
        expect(ifNoneMatchHeaders).toEqual([undefined]);

        // Second read sends If-None-Match and receives 304, keeping cached quotaAccounts with fresh checkedAt.
        yield* TestClock.adjust("2 minutes");
        yield* sources.refresh;
        const second = (yield* sources.current)[0]!;
        expect(second.quotaAccounts).toEqual(accountsV1);
        expect(second.checkedAt > first.checkedAt).toBe(true);
        expect(ifNoneMatchHeaders).toEqual([undefined, '"v1-etag"']);

        // Token change clears cached ETag so the settings-triggered refresh omits If-None-Match,
        // and the follow-up refresh sends the new v2 ETag.
        yield* settings.updateSettings({
          usageLimitSources: {
            [quotaId]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "token-2",
              enabled: true,
            },
          },
        });
        yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows[0]?.quotaAccounts?.[0]?.label === "Plan V2"),
          Stream.runHead,
        );
        yield* sources.refresh;
        const third = (yield* sources.current)[0]!;
        expect(third.quotaAccounts).toEqual(accountsV2);
        expect(ifNoneMatchHeaders).toEqual([undefined, '"v1-etag"', undefined, '"v2-etag"']);
      }).pipe(
        Effect.provide(
          layerUsageTestEnv(
            {
              usageLimitSources: {
                [quotaId]: {
                  kind: "http",
                  url: "https://quota.test/v1",
                  managementKey: "token-1",
                  enabled: true,
                },
              },
            },
            client,
          ),
        ),
      );
    }),
);

it.effect(
  "persists redacted usage limit snapshots to disk and hydrates enabled matching sources on restart",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const hubId = UsageLimitSourceId.make("hub");
      const httpId = UsageLimitSourceId.make("http-quota");
      const disabledId = UsageLimitSourceId.make("disabled-hub");
      const secretToken = "super-secret-management-key";
      const secretQuery = "token=secret-query-param";
      const initialSources = {
        [hubId]: {
          kind: "cliproxy" as const,
          url: "https://hub.test:8317/team",
          managementKey: secretToken,
          enabled: true,
        },
        [httpId]: {
          kind: "http" as const,
          url: `https://quota.test/v1?${secretQuery}`,
          managementKey: secretToken,
          enabled: true,
        },
        [disabledId]: {
          kind: "cliproxy" as const,
          url: "https://old.test:8317",
          managementKey: secretToken,
          enabled: true,
        },
      };
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const url = new URL(request.url);
          if (url.hostname === "quota.test") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                version: 1,
                accounts: [
                  {
                    id: "ext-1",
                    label: "External",
                    windows: [
                      { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 40 },
                    ],
                  },
                ],
              }),
            );
          }
          if (url.pathname.endsWith("/auth-files")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                files: [
                  {
                    id: "acc-1.json",
                    auth_index: "a",
                    provider: "codex",
                    email: "a@example.com",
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
                    used_percent: 55,
                    reset_at: 4070908800,
                    limit_window_seconds: 604800,
                  },
                },
              }),
            }),
          );
        }),
      );

      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cachePath = path.join(config.providerStatusCacheDir, "usage-limit-sources.json");

        // First server run populates and flushes the redacted cache on scope shutdown.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sources = yield* UsageLimitSources.make;
            yield* sources.streamChanges.pipe(
              Stream.filter((rows) => rows.length === 3),
              Stream.runHead,
            );
          }).pipe(Effect.provide(layerUsageTestEnv({ usageLimitSources: initialSources }, client))),
        );

        const rawCache = yield* fs.readFileString(cachePath);
        expect(rawCache).not.toContain(secretToken);
        expect(rawCache).not.toContain(secretQuery);

        // Restart with a blocked HTTP client, disabled third source, and changed endpoint on none:
        // hydrated snapshots are immediately available with original checkedAt before network returns.
        yield* TestClock.adjust("5 minutes");
        const blockNetwork = yield* Deferred.make<void>();
        const blockedClient = HttpClient.make(() =>
          Deferred.await(blockNetwork).pipe(Effect.andThen(Effect.die("unreachable"))),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const restarted = yield* UsageLimitSources.make;
            const hydrated = yield* restarted.current;
            expect(hydrated.map((source) => source.id)).toEqual([hubId, httpId]);
            expect(hydrated[0]?.checkedAt).toBe(DateTime.formatIso(DateTime.makeUnsafe(NOW)));
            expect(hydrated[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(55);
            expect(hydrated[1]?.quotaAccounts?.[0]?.windows[0]?.usedPercent).toBe(40);
          }).pipe(
            Effect.provide(
              layerUsageTestEnv(
                {
                  usageLimitSources: {
                    [hubId]: initialSources[hubId],
                    [httpId]: initialSources[httpId],
                    [disabledId]: { ...initialSources[disabledId], enabled: false },
                  },
                },
                blockedClient,
              ),
            ),
          ),
        );

        // Editing query string or bearer token changes configFingerprint, so old HTTP quota is NOT hydrated.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const restartedQueryEdit = yield* UsageLimitSources.make;
            expect((yield* restartedQueryEdit.current).map((source) => source.id)).toEqual([hubId]);
          }).pipe(
            Effect.provide(
              layerUsageTestEnv(
                {
                  usageLimitSources: {
                    [hubId]: initialSources[hubId],
                    [httpId]: {
                      ...initialSources[httpId],
                      url: "https://quota.test/v1?token=different-query-param",
                    },
                  },
                },
                blockedClient,
              ),
            ),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const restartedTokenEdit = yield* UsageLimitSources.make;
            expect((yield* restartedTokenEdit.current).map((source) => source.id)).toEqual([hubId]);
          }).pipe(
            Effect.provide(
              layerUsageTestEnv(
                {
                  usageLimitSources: {
                    [hubId]: initialSources[hubId],
                    [httpId]: {
                      ...initialSources[httpId],
                      managementKey: "different-bearer-token",
                    },
                  },
                },
                blockedClient,
              ),
            ),
          ),
        );

        // Legacy unversioned array disk cache is ignored gracefully.
        yield* fs.writeFileString(cachePath, JSON.stringify([]));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const legacy = yield* UsageLimitSources.make;
            expect(yield* legacy.current).toEqual([]);
          }).pipe(
            Effect.provide(layerUsageTestEnv({ usageLimitSources: initialSources }, blockedClient)),
          ),
        );
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "usage-limit-sources-cache-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
    }),
);

it.effect("recovers cleanly when disk cache persistence throws a defect", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const httpId = UsageLimitSourceId.make("http-defect");
    const shouldDie = yield* Ref.make(true);
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            version: 1,
            accounts: [
              {
                id: "ext-1",
                label: "External",
                windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 12 }],
              },
            ],
          }),
        ),
      ),
    );
    const baseLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "usage-limit-sources-defect-",
    }).pipe(Layer.provideMerge(NodeServices.layer));
    const defectFsLayer = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) => ({
        ...fs,
        makeTempDirectory: (...args: Parameters<FileSystem.FileSystem["makeTempDirectory"]>) =>
          Effect.gen(function* () {
            if (yield* Ref.get(shouldDie)) {
              return yield* Effect.die("simulated disk write defect");
            }
            return yield* fs.makeTempDirectory(...args);
          }),
      })),
    ).pipe(Layer.provide(NodeServices.layer));

    yield* Effect.scoped(
      Effect.gen(function* () {
        const sources = yield* UsageLimitSources.make;
        yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length === 1),
          Stream.runHead,
        );
        // Must settle without wedging despite the persist defect.
        yield* sources.awaitPersisted ?? Effect.void;

        // Subsequent persist succeeds after the transient defect clears.
        yield* Ref.set(shouldDie, false);
        yield* TestClock.adjust("1 minute");
        yield* sources.refresh;
        yield* sources.awaitPersisted ?? Effect.void;

        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const raw = yield* fs.readFileString(
          path.join(config.providerStatusCacheDir, "usage-limit-sources.json"),
        );
        const parsed = JSON.parse(raw) as { version: number; entries: ReadonlyArray<unknown> };
        expect(parsed.version).toBe(1);
        expect(parsed.entries.length).toBe(1);
      }).pipe(
        Effect.provide(
          layerUsageTestEnv(
            {
              usageLimitSources: {
                [httpId]: {
                  kind: "http",
                  url: "https://quota.test/v1",
                  managementKey: "secret",
                  enabled: true,
                },
              },
            },
            client,
          ).pipe(Layer.provideMerge(baseLayer), Layer.provideMerge(defectFsLayer)),
        ),
      ),
    );
  }),
);

it.effect(
  "does not commit an old hub snapshot from consumeResetCredit after config changes mid-flight",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const hubId = UsageLimitSourceId.make("hub");
      const consumeEntered = yield* Deferred.make<void>();
      const releaseConsume = yield* Deferred.make<void>();
      const newHubSeen = yield* Deferred.make<void>();

      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          const url = new URL(request.url);
          if (url.hostname === "new-hub.test") {
            if (url.pathname.endsWith("/auth-files")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  files: [
                    {
                      id: "new.json",
                      auth_index: "new",
                      provider: "codex",
                      email: "new@example.com",
                      id_token: { chatgpt_account_id: "new-acc" },
                    },
                  ],
                }),
              );
            }
            yield* Deferred.succeed(newHubSeen, undefined);
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                status_code: 200,
                body: JSON.stringify({
                  plan_type: "pro",
                  rate_limit: {
                    secondary_window: {
                      used_percent: 10,
                      reset_at: Math.floor((NOW + 3_600_000) / 1000),
                      limit_window_seconds: 604800,
                    },
                  },
                }),
              }),
            );
          }
          if (url.pathname.endsWith("/auth-files")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                files: [
                  {
                    id: "old.json",
                    auth_index: "old",
                    provider: "codex",
                    email: "old@example.com",
                    id_token: { chatgpt_account_id: "old-acc" },
                  },
                ],
              }),
            );
          }
          if (url.pathname.endsWith("/api-call")) {
            const payload =
              request.body._tag === "Uint8Array"
                ? (JSON.parse(new TextDecoder().decode(request.body.body)) as { url?: string })
                : undefined;
            if (payload?.url?.includes("/consume")) {
              yield* Deferred.succeed(consumeEntered, undefined);
              yield* Deferred.await(releaseConsume);
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ status_code: 200, body: JSON.stringify({ code: "reset" }) }),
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
                      used_percent: 95,
                      reset_at: Math.floor((NOW + 3_600_000) / 1000),
                      limit_window_seconds: 604800,
                    },
                  },
                }),
              }),
            );
          }
          return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
        }),
      );

      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const sources = yield* UsageLimitSources.make;
        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length > 0),
          Stream.runForEach((rows) => Queue.offer(emissions, rows)),
          Effect.forkScoped,
        );

        const initial = yield* Queue.take(emissions);
        expect(initial[0]?.origin).toBe("http://old-hub.test:8317");

        const consumeFiber = yield* sources
          .consumeResetCredit({
            sourceId: hubId,
            accountId: "old.json",
            creditId: "credit-1",
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(consumeEntered);

        // Update hub URL while consumeResetCredit is in flight; refresh reconciles enabledConfigs
        // before waiting on lockForSource(hubId).
        yield* settings.updateSettings({
          usageLimitSources: {
            [hubId]: {
              kind: "cliproxy",
              url: "http://new-hub.test:8317",
              managementKey: "secret",
              enabled: true,
            },
          },
        });
        const refreshFiber = yield* sources.refresh.pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");

        // Release consumeResetCredit; its post-consume read against old-hub must NOT be published.
        yield* Deferred.succeed(releaseConsume, undefined);
        const consumeResult = yield* Fiber.join(consumeFiber);
        expect(consumeResult.outcome).toBe("reset");
        yield* Deferred.await(newHubSeen);
        yield* Fiber.join(refreshFiber);

        const publishedAfter = yield* Queue.takeAll(emissions);
        expect(publishedAfter.length).toBeGreaterThan(0);
        for (const batch of publishedAfter) {
          expect(batch[0]?.origin).toBe("http://new-hub.test:8317");
        }
        expect((yield* sources.current)[0]?.origin).toBe("http://new-hub.test:8317");
      }).pipe(
        Effect.provide(
          layerUsageTestEnv(
            {
              usageLimitSources: {
                [hubId]: {
                  kind: "cliproxy",
                  url: "http://old-hub.test:8317",
                  managementKey: "secret",
                  enabled: true,
                },
              },
            },
            client,
          ),
        ),
      );
    }),
);

it.effect(
  "stamps lastRefreshFailedAt when keeping last good hub account reading and clears it on recovery",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const hubId = UsageLimitSourceId.make("hub");
      let failAccountProbe = false;
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const url = new URL(request.url);
          if (url.pathname.endsWith("/auth-files")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                files: [
                  {
                    id: "acc.json",
                    auth_index: "a",
                    provider: "codex",
                    email: "user@example.com",
                    id_token: { chatgpt_account_id: "acc-1" },
                  },
                ],
              }),
            );
          }
          if (failAccountProbe) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ status_code: 500, body: "upstream error" }),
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
                    used_percent: 45,
                    reset_at: Math.floor((NOW + 7_200_000) / 1000),
                    limit_window_seconds: 604800,
                  },
                },
              }),
            }),
          );
        }),
      );

      yield* Effect.gen(function* () {
        const sources = yield* UsageLimitSources.make;
        yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length > 0),
          Stream.runHead,
        );
        const initialAccount = (yield* sources.current)[0]!.accounts[0]!;
        expect(initialAccount.usageLimits.windows[0]?.usedPercent).toBe(45);
        expect(initialAccount.usageLimits.lastRefreshFailedAt).toBeUndefined();

        // Failed re-read keeps previous windows + checkedAt and stamps lastRefreshFailedAt.
        failAccountProbe = true;
        yield* TestClock.adjust("2 minutes");
        yield* sources.refresh;
        const failedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW + 120_000));
        const keptAccount = (yield* sources.current)[0]!.accounts[0]!;
        expect(keptAccount.usageLimits.windows[0]?.usedPercent).toBe(45);
        expect(keptAccount.usageLimits.checkedAt).toBe(initialAccount.usageLimits.checkedAt);
        expect(keptAccount.usageLimits.lastRefreshFailedAt).toBe(failedAt);

        // Recovery clears lastRefreshFailedAt and advances checkedAt.
        failAccountProbe = false;
        yield* TestClock.adjust("2 minutes");
        yield* sources.refresh;
        const recoveredAccount = (yield* sources.current)[0]!.accounts[0]!;
        expect(recoveredAccount.usageLimits.checkedAt).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(NOW + 240_000)),
        );
        expect(recoveredAccount.usageLimits.lastRefreshFailedAt).toBeUndefined();
      }).pipe(
        Effect.provide(
          layerUsageTestEnv(
            {
              usageLimitSources: {
                [hubId]: {
                  kind: "cliproxy",
                  url: "http://hub.test:8317",
                  managementKey: "secret",
                  enabled: true,
                },
              },
            },
            client,
          ),
        ),
      );
    }),
);

it.effect(
  "refreshes only expired sources after resetsAt + jitter, backs off on failures, defers when inactive, and keeps the 5m automaticRefresh throttle intact",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const expiredHubId = UsageLimitSourceId.make("expired-hub");
      const freshHubId = UsageLimitSourceId.make("fresh-hub");
      const firstResetMs = NOW + 60_000;
      const farResetMs = NOW + 3_600_000;
      const jitterMs = deterministicUsageResetJitterMs(expiredHubId);

      let activePolicy = false;
      let failExpiredAccount = true;
      let expiredResetAtMs = firstResetMs;
      let expiredPolls = 0;
      let freshPolls = 0;
      const expiredPollQueue = yield* Queue.unbounded<number>();

      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          const url = new URL(request.url);
          const isExpiredHub = url.hostname === "expired.test";
          if (url.pathname.endsWith("/auth-files")) {
            if (isExpiredHub) {
              expiredPolls += 1;
              yield* Queue.offer(expiredPollQueue, expiredPolls);
            } else {
              freshPolls += 1;
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                files: [
                  {
                    id: "acc.json",
                    auth_index: "a",
                    provider: "codex",
                    email: isExpiredHub ? "expired@example.com" : "fresh@example.com",
                    id_token: { chatgpt_account_id: isExpiredHub ? "acc-exp" : "acc-fresh" },
                  },
                ],
              }),
            );
          }
          if (isExpiredHub && failExpiredAccount && expiredPolls > 1) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ status_code: 500, body: "upstream error" }),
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
                    used_percent: isExpiredHub && expiredPolls > 1 ? 0 : 80,
                    reset_at: Math.floor((isExpiredHub ? expiredResetAtMs : farResetMs) / 1000),
                    limit_window_seconds: 604800,
                  },
                },
              }),
            }),
          );
        }),
      );

      const customBackgroundPolicy = Layer.succeed(
        BackgroundPolicy.BackgroundPolicy,
        BackgroundPolicy.BackgroundPolicy.of({
          reportClientActivity: () => Effect.void,
          removeRpcClient: () => Effect.void,
          snapshot: Effect.die("unused"),
          shouldRunScopeWork: () => Effect.sync(() => activePolicy),
          shouldRunOpportunisticWork: Effect.succeed(false),
          shouldRunHostWork: Effect.succeed(false),
        }),
      );

      yield* Effect.gen(function* () {
        const sources = yield* UsageLimitSources.make;
        yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length === 2),
          Stream.runHead,
        );
        expect(yield* Queue.take(expiredPollQueue)).toBe(1);
        expect(freshPolls).toBe(1);

        // Advance past resetsAt + jitter while backgroundPolicy is inactive: defers 60s without polling.
        yield* TestClock.adjust(60_000 + jitterMs);
        expect(expiredPolls).toBe(1);
        expect(freshPolls).toBe(1);

        // Activate policy and advance 60s defer: watcher polls ONLY expired-hub (fails -> backoff 30s).
        activePolicy = true;
        yield* TestClock.adjust("60 seconds");
        expect(yield* Queue.take(expiredPollQueue)).toBe(2);
        expect(freshPolls).toBe(1);
        const afterFirstFailure = (yield* sources.current).find((s) => s.id === expiredHubId)!;
        const firstFailedAt = afterFirstFailure.accounts[0]?.usageLimits.lastRefreshFailedAt;
        expect(firstFailedAt).toBeDefined();

        // automaticRefresh within the 5-minute hub interval stays throttled even while an account
        // keeps a failing lent reading past resetsAt (retries stay governed by watcher backoff).
        yield* sources.automaticRefresh;
        expect(expiredPolls).toBe(2);
        expect(freshPolls).toBe(1);

        // 29s later: still in 30s backoff, no poll yet.
        yield* TestClock.adjust("29 seconds");
        expect(expiredPolls).toBe(2);

        // 1s later (30s total): second retry fires (fails -> backoff doubles to 60s, stamp stays pinned).
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.take(expiredPollQueue)).toBe(3);
        expect(freshPolls).toBe(1);
        const afterSecondFailure = (yield* sources.current).find((s) => s.id === expiredHubId)!;
        expect(afterSecondFailure.accounts[0]?.usageLimits.lastRefreshFailedAt).toBe(firstFailedAt);

        // 59s later: still in 60s backoff, no poll yet.
        yield* TestClock.adjust("59 seconds");
        expect(expiredPolls).toBe(3);

        // 1s later (60s total): third retry succeeds and clears lastRefreshFailedAt.
        failExpiredAccount = false;
        expiredResetAtMs = NOW + 7_200_000;
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.take(expiredPollQueue)).toBe(4);
        expect(freshPolls).toBe(1);

        const recovered = (yield* sources.current).find((s) => s.id === expiredHubId)!;
        expect(recovered.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(0);
        expect(recovered.accounts[0]?.usageLimits.lastRefreshFailedAt).toBeUndefined();
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            customBackgroundPolicy,
            layerEmptySecretResolver,
            Layer.succeed(HttpClient.HttpClient, client),
            NodeCrypto.layer,
          ).pipe(
            Layer.provideMerge(
              ServerSettings.layerTest({
                backgroundActivity: {
                  profile: "battery-saver",
                  schemaVersion: 1,
                  overrides: {},
                },
                usageLimitSources: {
                  [expiredHubId]: {
                    kind: "cliproxy",
                    url: "http://expired.test:8317",
                    managementKey: "secret",
                    enabled: true,
                  },
                  [freshHubId]: {
                    kind: "cliproxy",
                    url: "http://fresh.test:8317",
                    managementKey: "secret",
                    enabled: true,
                  },
                },
              }),
            ),
          ),
        ),
      );
    }),
);
