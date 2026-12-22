import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  BrowserProfileId,
  DEFAULT_BROWSER_PROFILE_ID,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  ServerConfigStreamEvent,
  UsageLimitSourceId,
  applyUsageLimitSourceCheckStamps,
  usageLimitSourceCheckStamps,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ServerSettings as ServerSettingsValue,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { MeituanOidcService } from "../meituan/MeituanOidcService.ts";
import { BrowserCookieReader } from "../preview/BrowserCookieReader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const makeBackgroundPolicyLayer = (allowRun: boolean) =>
  Layer.succeed(
    BackgroundPolicy.BackgroundPolicy,
    BackgroundPolicy.BackgroundPolicy.of({
      reportClientActivity: () => Effect.void,
      removeRpcClient: () => Effect.void,
      snapshot: Effect.succeed({
        hostPower: {
          source: "unknown",
          idle: "unknown",
          idleSeconds: null,
          locked: "unknown",
          suspended: false,
          onBattery: "unknown",
          lowPowerMode: "unknown",
          thermalState: "unknown",
          stale: true,
          updatedAt: TEST_EPOCH,
        },
        leases: [],
        activeForegroundLeaseCount: 0,
        activeScopeKeys: [],
        shouldRunOpportunisticWork: allowRun,
        updatedAt: TEST_EPOCH,
      }),
      shouldRunScopeWork: () => Effect.succeed(allowRun),
      shouldRunOpportunisticWork: Effect.succeed(allowRun),
      shouldRunHostWork: Effect.succeed(allowRun),
    }),
  );

const layerBackgroundPolicy = makeBackgroundPolicyLayer(false);
const layerBackgroundPolicyAlwaysRun = makeBackgroundPolicyLayer(true);

const layerSettingsOverrides = (
  overrides: Partial<ServerSettings.ServerSettingsService["Service"]>,
) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(ServerSettings.ServerSettingsService, (base) =>
      ServerSettings.ServerSettingsService.of({ ...base, ...overrides }),
    ),
  ).pipe(Layer.provide(ServerSettings.layerTest()));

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
      layerBackgroundPolicy,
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
    { id: "unbound", label: "Unbound plan", windows: [window] },
    { id: "override", label: "Override plan", providerInstanceId: "old-codex", windows: [window] },
    { id: "disabled", label: "Unlinked plan", providerInstanceId: "old-codex", windows: [window] },
    { id: "constructor", label: "Unbound special ID", windows: [window] },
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
                    accounts: accounts.map((account) => ({
                      ...account,
                      windows: [{ ...window, usedPercent }],
                    })),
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
    expect(snapshot).toMatchObject({
      kind: "http",
      accounts: [],
      quotaAccounts: [
        accounts[0],
        { ...accounts[1], providerInstanceId: "personal-codex" },
        { ...accounts[2], providerInstanceId: "work-codex" },
        { id: "disabled", label: "Unlinked plan", windows: [window] },
        accounts[4],
      ],
    });
    expect(snapshot?.quotaAccounts?.[3]?.providerInstanceId).toBeUndefined();
    expect(snapshot?.origin).toBeUndefined();
    const settings = yield* ServerSettings.ServerSettingsService;
    const current = yield* settings.getSettings;
    yield* settings.updateSettings({
      usageLimitSources: {
        [UsageLimitSourceId.make("quota")]: {
          ...current.usageLimitSources[UsageLimitSourceId.make("quota")]!,
          accountBindings: {},
        },
      },
    });
    yield* sources.refresh;
    expect((yield* sources.current)[0]?.quotaAccounts).toEqual(accounts);
    usedPercent = 101;
    yield* sources.refresh;
    const [failed] = yield* sources.current;
    expect(failed).toMatchObject({ accounts: [], error: "Could not read the HTTP quota source." });
    // The source config did not change, so the failed read keeps showing the last good quotas.
    expect(failed?.quotaAccounts).toEqual(accounts);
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
            accountBindings: {
              unbound: ProviderInstanceId.make("personal-codex"),
              override: ProviderInstanceId.make("work-codex"),
              disabled: null,
            },
            enabled: true,
          },
        },
      }),
      layerBackgroundPolicy,
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("binds an unbound HTTP quota account to the one provider instance named like it", () => {
  const window = { id: "daily", kind: "other", label: "Daily", usedPercent: 12 };
  const accounts = [
    // Source labels often differ from provider names in case or spacing only.
    { id: "catpaw", label: " claude  · catpaw ", windows: [window] },
    { id: "api", label: "Claude · API", windows: [window] },
    { id: "twins", label: "Claude · Twins", windows: [window] },
    { id: "external", label: "External plan", windows: [window] },
    // A provider keeps its driver's default name until the user names it.
    { id: "default", label: "Claude", windows: [window] },
  ];
  const client = HttpClient.make((request) =>
    Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json({ version: 1, accounts }))),
  );
  const catpaw = ProviderInstanceId.make("catpaw");
  const api = ProviderInstanceId.make("api");
  const twinA = ProviderInstanceId.make("twin-a");
  const sourceId = UsageLimitSourceId.make("quota");
  const named = (displayName: string) => ({
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName,
  });
  const unbound = [undefined, undefined, undefined, undefined, undefined];
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    const bindings = () =>
      Effect.gen(function* () {
        yield* sources.refresh;
        const [snapshot] = yield* sources.current;
        return snapshot?.quotaAccounts?.map((account) => account.providerInstanceId);
      });
    expect(yield* bindings()).toEqual([catpaw, api, undefined, undefined, undefined]);
    // Naming one twin differently leaves the other as the only provider under that name.
    const settings = yield* ServerSettings.ServerSettingsService;
    const rename = (instanceId: ProviderInstanceId, displayName: string) =>
      Effect.gen(function* () {
        const current = yield* settings.getSettings;
        yield* settings.updateSettings({
          providerInstances: {
            ...current.providerInstances,
            [instanceId]: named(displayName),
          },
        });
      });
    yield* rename(ProviderInstanceId.make("twin-b"), "Claude · Other");
    expect(yield* bindings()).toEqual([catpaw, api, twinA, undefined, undefined]);
    // An explicit "None" binding keeps a same-named provider apart.
    yield* settings.updateSettings({
      usageLimitSources: {
        [sourceId]: {
          kind: "http",
          url: "https://quota.test/v1",
          managementKey: "test-token",
          accountBindings: { catpaw: null },
          enabled: true,
        },
      },
    });
    expect(yield* bindings()).toEqual([undefined, api, twinA, undefined, undefined]);
    // A renamed provider no longer carries the account named as it was.
    yield* rename(catpaw, "Renamed");
    yield* rename(api, "Renamed");
    yield* rename(twinA, "Renamed");
    expect(yield* bindings()).toEqual(unbound);
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        providerInstances: {
          [catpaw]: named("Claude · Catpaw"),
          [api]: named("Claude · API"),
          [ProviderInstanceId.make("twin-a")]: named("Claude · Twins"),
          [ProviderInstanceId.make("twin-b")]: named("Claude · Twins"),
          [ProviderInstanceId.make("plain")]: { driver: ProviderDriverKind.make("claudeAgent") },
        },
        usageLimitSources: {
          [sourceId]: {
            kind: "http",
            url: "https://quota.test/v1",
            managementKey: "test-token",
            enabled: true,
          },
        },
      }),
      layerBackgroundPolicy,
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

it.effect(
  "supports multi-provider HTTP quota account bindings and keeps legacy single bindings working",
  () => {
    const window = { id: "daily", kind: "other", label: "Daily", usedPercent: 50 };
    const accounts = [
      { id: "shared", label: "Shared quota", windows: [window] },
      { id: "legacy", label: "Legacy quota", windows: [window] },
      { id: "cleared", label: "Cleared quota", windows: [window] },
    ];
    const first = ProviderInstanceId.make("first");
    const second = ProviderInstanceId.make("second");
    const third = ProviderInstanceId.make("third");
    const legacy = ProviderInstanceId.make("legacy-provider");
    const client = HttpClient.make((request) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(request, Response.json({ version: 1, accounts })),
      ),
    );
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      const [snapshot] = yield* sources.current;
      expect(snapshot?.quotaAccounts).toEqual([
        {
          ...accounts[0],
          providerInstanceId: first,
          providerInstanceIds: [first, second, third],
        },
        { ...accounts[1], providerInstanceId: legacy },
        accounts[2],
      ]);
      expect(snapshot?.quotaAccounts?.[1]?.providerInstanceIds).toBeUndefined();
      expect(snapshot?.quotaAccounts?.[2]?.providerInstanceId).toBeUndefined();
    }).pipe(
      Effect.provide([
        passthroughSecrets,
        ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("quota")]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "",
              accountBindings: { legacy: legacy, cleared: null },
              accountProviderBindings: { shared: [first, second, third] },
              enabled: true,
            },
          },
        }),
        layerBackgroundPolicy,
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect(
  "binds Meituan OIDC accounts by new labels and legacy names, with explicit overrides winning",
  () => {
    const client = HttpClient.make((request, url) =>
      Effect.sync(() => {
        if (url.pathname === "/api/console/credit-hub/personal/quota") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              code: 0,
              data: { configured: true, allocatedQuota: 100, usedAmount: 25 },
            }),
          );
        }
        if (url.pathname === "/cockpit/personalTenant/personalInfo") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ code: 200, data: { tenantId: "tenant-1" } }),
          );
        }
        if (url.pathname === "/cockpit/usage/user/info") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              code: 200,
              data: [{ productType: 99, initialQuota: 100, usedQuota: 40 }],
            }),
          );
        }
        return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
      }),
    );
    const provider = (displayName: string) => ({
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName,
    });
    const catpaw = ProviderInstanceId.make("catpaw");
    const friday = ProviderInstanceId.make("friday");
    const first = ProviderInstanceId.make("first");
    const second = ProviderInstanceId.make("second");
    const third = ProviderInstanceId.make("third");
    const sourceId = UsageLimitSourceId.make("meituan");
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const sources = yield* UsageLimitSources.make;
      const bindings = () =>
        Effect.gen(function* () {
          yield* sources.refresh;
          const [snapshot] = yield* sources.current;
          return (snapshot?.quotaAccounts ?? []).map((account) => ({
            id: account.id,
            label: account.label,
            providerInstanceId: account.providerInstanceId,
            providerInstanceIds: account.providerInstanceIds,
          }));
        });
      const updateSource = (input: {
        readonly accountBindings?: Record<string, ProviderInstanceId | null>;
        readonly accountProviderBindings?: Record<string, ProviderInstanceId[]>;
      }) =>
        Effect.gen(function* () {
          const current = yield* settings.getSettings;
          yield* settings.updateSettings({
            usageLimitSources: {
              [sourceId]: {
                ...current.usageLimitSources[sourceId]!,
                accountBindings: input.accountBindings ?? {},
                accountProviderBindings: input.accountProviderBindings ?? {},
              },
            },
          });
        });

      expect(yield* bindings()).toEqual([
        {
          id: "catpaw-personal",
          label: "CatPaw Console",
          providerInstanceId: catpaw,
          providerInstanceIds: undefined,
        },
        {
          id: "friday-personal",
          label: "FRIDAY",
          providerInstanceId: friday,
          providerInstanceIds: undefined,
        },
      ]);

      const current = yield* settings.getSettings;
      yield* settings.updateSettings({
        providerInstances: {
          ...current.providerInstances,
          [catpaw]: provider("CatPaw Console"),
          [friday]: provider("FRIDAY"),
          [first]: provider("First"),
          [second]: provider("Second"),
          [third]: provider("Third"),
        },
      });
      expect(yield* bindings()).toEqual([
        {
          id: "catpaw-personal",
          label: "CatPaw Console",
          providerInstanceId: catpaw,
          providerInstanceIds: undefined,
        },
        {
          id: "friday-personal",
          label: "FRIDAY",
          providerInstanceId: friday,
          providerInstanceIds: undefined,
        },
      ]);

      yield* updateSource({
        accountBindings: { "friday-personal": null },
        accountProviderBindings: { "catpaw-personal": [first, second, third] },
      });
      expect(yield* bindings()).toEqual([
        {
          id: "catpaw-personal",
          label: "CatPaw Console",
          providerInstanceId: first,
          providerInstanceIds: [first, second, third],
        },
        {
          id: "friday-personal",
          label: "FRIDAY",
          providerInstanceId: undefined,
          providerInstanceIds: undefined,
        },
      ]);

      yield* updateSource({ accountProviderBindings: { "friday-personal": [] } });
      expect(yield* bindings()).toEqual([
        {
          id: "catpaw-personal",
          label: "CatPaw Console",
          providerInstanceId: catpaw,
          providerInstanceIds: undefined,
        },
        {
          id: "friday-personal",
          label: "FRIDAY",
          providerInstanceId: undefined,
          providerInstanceIds: undefined,
        },
      ]);
    }).pipe(
      Effect.provide([
        passthroughSecrets,
        Layer.succeed(MeituanOidcService, {
          readStatus: Effect.succeed({ authenticated: true, modifiedAt: null, mis: null }),
          refreshRootSession: Effect.succeed(true),
          tokenExchange: () => Effect.succeed("exchanged-token"),
          invalidateAudience: () => Effect.void,
          syncMcmToken: Effect.succeed(true),
          startLoginSession: Effect.die("unused"),
          fetchWithMtcurl: () => Effect.succeed(null),
          startKeepalive: Effect.void,
        }),
        ServerSettings.layerTest({
          providerInstances: {
            [catpaw]: provider("Claude · Catpaw"),
            [friday]: provider("Claude · API"),
            [first]: provider("First"),
            [second]: provider("Second"),
            [third]: provider("Third"),
          },
          usageLimitSources: {
            [sourceId]: {
              kind: "http",
              format: "meituanOidc",
              url: "https://ssosv.test",
              managementKey: "",
              enabled: true,
            },
          },
        }),
        layerBackgroundPolicy,
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect(
  "keeps HTTP quota accounts through a failed read only while the source config is unchanged",
  () => {
    let failing = false;
    let usedPercent = 12;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (failing) {
          return HttpClientResponse.fromWeb(request, new Response("boom", { status: 500 }));
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            version: 1,
            accounts: [
              {
                id: "account",
                label: "External plan",
                status: "needs_auth",
                error: { code: "auth_required" },
                windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent }],
              },
            ],
          }),
        );
      }),
    );
    const sourceId = UsageLimitSourceId.make("quota");
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      const [ready] = yield* sources.current;
      expect(ready?.quotaAccounts?.[0]?.status).toBe("needs_auth");

      failing = true;
      yield* sources.refreshSource(sourceId);
      const [failedSingle] = yield* sources.current;
      expect(failedSingle).toMatchObject({
        error: "Could not read the HTTP quota source.",
      });
      expect(failedSingle?.quotaAccounts).toEqual(ready?.quotaAccounts);

      yield* sources.refresh;
      const [failedFull] = yield* sources.current;
      expect(failedFull).toMatchObject({
        error: "Could not read the HTTP quota source.",
      });
      expect(failedFull?.quotaAccounts).toEqual(ready?.quotaAccounts);

      usedPercent = 42;
      failing = false;
      yield* sources.refresh;
      const [recovered] = yield* sources.current;
      expect(recovered?.error).toBeUndefined();
      expect(recovered?.quotaAccounts?.[0]?.windows[0]?.usedPercent).toBe(42);

      const settings = yield* ServerSettings.ServerSettingsService;
      const current = yield* settings.getSettings;
      failing = true;
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId]: { ...current.usageLimitSources[sourceId]!, label: "Renamed quota" },
        },
      });
      yield* sources.refresh;
      const [renamed] = yield* sources.current;
      expect(renamed?.label).toBe("Renamed quota");
      expect(renamed?.quotaAccounts).toBeUndefined();

      yield* settings.updateSettings({ usageLimitSources: { [sourceId]: null } });
      yield* sources.refresh;
      expect(yield* sources.current).toEqual([]);
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId]: {
            kind: "http",
            url: "https://quota.test/v1",
            managementKey: "test-token",
            enabled: true,
          },
        },
      });
      yield* sources.refresh;
      const [readded] = yield* sources.current;
      expect(readded?.quotaAccounts).toBeUndefined();
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        ServerSettings.layerTest({
          usageLimitSources: {
            [sourceId]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        }),
        layerBackgroundPolicy,
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect("names an anonymous HTTP quota source by its exact path", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    expect((yield* sources.current).map((source) => source.endpoint)).toEqual([
      "https://quota.test/quota",
      "https://quota.test/quota/",
    ]);
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("bare")]: {
            kind: "http",
            url: "https://quota.test/quota",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("slash")]: {
            kind: "http",
            url: "https://quota.test/quota/",
            managementKey: "",
            enabled: true,
          },
        },
      }),
      layerBackgroundPolicy,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ version: 1, accounts: [] })),
            ),
          ),
        ),
      ),
      NodeCrypto.layer,
    ]),
  ),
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
      layerBackgroundPolicy,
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
                refreshSource: () => Effect.void,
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
  "prefers renewed quota cookies and falls back to the default browser for other domains",
  () => {
    const seenHeaders: Array<string | undefined> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        seenHeaders.push(request.headers["x-usage-browser-cookies"]);
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              version: 1,
              accounts: [
                {
                  id: "catpaw-personal",
                  label: "Claude · Catpaw",
                  windows: [
                    {
                      id: "catpaw_daily",
                      kind: "other",
                      label: "Daily",
                      labels: { en: "Daily", "zh-CN": "日额度" },
                      usedPercent: 40,
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }),
    );
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      const snapshots = yield* sources.current;
      expect(snapshots[0]?.quotaAccounts?.[0]?.id).toBe("catpaw-personal");
      expect(JSON.parse(seenHeaders[0] ?? "{}")).toEqual({
        "console.catpaw.sankuai.com": "518aba86d4_ssoid=catpaw-val",
        "friday.sankuai.com": "12d702aa62_ssoid=friday-val",
      });
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(BrowserCookieReader, {
          readCookies: (urls, profileId, runtime) =>
            Effect.sync(() => {
              if (profileId) {
                expect(runtime).toBe("server");
                expect(profileId).toMatch(/^quota-/);
                return { "https://friday.sankuai.com/": "12d702aa62_ssoid=friday-val" };
              }
              expect(urls).toEqual(["https://console.catpaw.sankuai.com/"]);
              return {
                "https://console.catpaw.sankuai.com/": "518aba86d4_ssoid=catpaw-val",
              };
            }),
          registerFallback: () => Effect.void,
        }),
        ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("http-proxy")]: {
              kind: "http",
              url: "http://uiliugang.ide:8082/v1/usage",
              managementKey: "usage-token",
              cookieDomains: ["console.catpaw.sankuai.com", "https://friday.sankuai.com/aiCredit/"],
              enabled: true,
            },
          },
        }),
        layerBackgroundPolicy,
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect(
  "prefers Zen-synced desktop browser profiles over dedicated login cookies when Zen cookie sync is enabled",
  () => {
    const seenHeaders: Array<string> = [];
    const readCalls: Array<{
      readonly urls: ReadonlyArray<string>;
      readonly profileId: string | undefined;
      readonly runtime: "desktop" | "server" | undefined;
    }> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const cookieHeader = request.headers["x-usage-browser-cookies"];
        if (cookieHeader) seenHeaders.push(cookieHeader);
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              version: 1,
              accounts: [
                {
                  id: "catpaw-personal",
                  label: "Claude · Catpaw",
                  windows: [
                    {
                      id: "catpaw_daily",
                      kind: "other",
                      label: "Daily",
                      usedPercent: 40,
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }),
    );
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      expect(JSON.parse(seenHeaders[0] ?? "{}")).toEqual({
        "console.catpaw.sankuai.com": "zen_catpaw=fresh",
        "friday.sankuai.com": "zen_friday=work-fresh",
      });
      expect(readCalls).toEqual([
        {
          urls: ["https://console.catpaw.sankuai.com/", "https://friday.sankuai.com/"],
          profileId: undefined,
          runtime: "desktop",
        },
        {
          urls: ["https://friday.sankuai.com/"],
          profileId: "work",
          runtime: "desktop",
        },
      ]);
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(BrowserCookieReader, {
          readCookies: (urls, profileId, runtime) =>
            Effect.sync(() => {
              readCalls.push({ urls, profileId, runtime });
              if (runtime === "desktop" && profileId === undefined) {
                return { "https://console.catpaw.sankuai.com/": "zen_catpaw=fresh" };
              }
              if (runtime === "desktop" && profileId === "work") {
                return { "https://friday.sankuai.com/": "zen_friday=work-fresh" };
              }
              return {
                "https://console.catpaw.sankuai.com/": "stale_dedicated=1",
                "https://friday.sankuai.com/": "stale_dedicated=2",
              };
            }),
          registerFallback: () => Effect.void,
          isDesktopAvailable: () => true,
        }),
        ServerSettings.layerTest({
          zenCookieAutoSync: {
            enabled: true,
            mappings: [
              {
                sourceId: "zen",
                sourceProfileDirectory: "default.release",
                sourceContainerId: 0,
                targetProfileId: DEFAULT_BROWSER_PROFILE_ID,
              },
              {
                sourceId: "zen",
                sourceProfileDirectory: "default.release",
                sourceContainerId: 1,
                targetProfileId: BrowserProfileId.make("work"),
              },
            ],
          },
          usageLimitSources: {
            [UsageLimitSourceId.make("http-proxy")]: {
              kind: "http",
              url: "http://uiliugang.ide:8082/v1/usage",
              managementKey: "usage-token",
              cookieDomains: ["console.catpaw.sankuai.com", "https://friday.sankuai.com/aiCredit/"],
              enabled: true,
            },
          },
        }),
        layerBackgroundPolicy,
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect(
  "retries auth-needed accounts against dedicated login cookies while preserving healthy Zen accounts",
  () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const parsed = JSON.parse(request.headers["x-usage-browser-cookies"] ?? "{}") as Record<
          string,
          string
        >;
        seenHeaders.push(parsed);
        const catpawOk = parsed["console.catpaw.sankuai.com"] === "zen_catpaw=fresh";
        const fridayOk = parsed["friday.sankuai.com"] === "dedicated_friday=fresh";
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              version: 1,
              accounts: [
                {
                  id: "catpaw",
                  label: "Catpaw",
                  status: catpawOk ? "ok" : "needs_auth",
                  windows: catpawOk
                    ? [{ id: "daily", kind: "other", label: "Daily", usedPercent: 25 }]
                    : [],
                },
                {
                  id: "friday",
                  label: "Friday",
                  status: fridayOk ? "ok" : "needs_auth",
                  windows: fridayOk
                    ? [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 60 }]
                    : [],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }),
    );
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      const snapshots = yield* sources.current;
      expect(seenHeaders).toEqual([
        {
          "console.catpaw.sankuai.com": "zen_catpaw=fresh",
          "friday.sankuai.com": "zen_friday=expired",
        },
        {
          "console.catpaw.sankuai.com": "dedicated_catpaw=expired",
          "friday.sankuai.com": "dedicated_friday=fresh",
        },
      ]);
      expect(snapshots[0]?.quotaAccounts).toEqual([
        {
          id: "catpaw",
          label: "Catpaw",
          status: "ok",
          windows: [{ id: "daily", kind: "other", label: "Daily", usedPercent: 25 }],
        },
        {
          id: "friday",
          label: "Friday",
          status: "ok",
          windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 60 }],
        },
      ]);
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(BrowserCookieReader, {
          readCookies: (_urls, profileId, runtime) =>
            Effect.sync(() => {
              if (runtime === "desktop") {
                return {
                  "https://console.catpaw.sankuai.com/": "zen_catpaw=fresh",
                  "https://friday.sankuai.com/": "zen_friday=expired",
                };
              }
              if (runtime === "server" && profileId?.startsWith("quota-")) {
                return {
                  "https://console.catpaw.sankuai.com/": "dedicated_catpaw=expired",
                  "https://friday.sankuai.com/": "dedicated_friday=fresh",
                };
              }
              return {};
            }),
          registerFallback: () => Effect.void,
          isDesktopAvailable: () => true,
        }),
        ServerSettings.layerTest({
          zenCookieAutoSync: {
            enabled: true,
            mappings: [
              {
                sourceId: "zen",
                sourceProfileDirectory: "default.release",
                sourceContainerId: 0,
                targetProfileId: DEFAULT_BROWSER_PROFILE_ID,
              },
            ],
          },
          usageLimitSources: {
            [UsageLimitSourceId.make("http-proxy")]: {
              kind: "http",
              url: "http://uiliugang.ide:8082/v1/usage",
              managementKey: "usage-token",
              cookieDomains: ["console.catpaw.sankuai.com", "https://friday.sankuai.com/aiCredit/"],
              enabled: true,
            },
          },
        }),
        layerBackgroundPolicy,
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect("refreshes cookie-bearing HTTP quota sources when Zen cookie sync settings change", () =>
  Effect.gen(function* () {
    const zenHeaderSeen = yield* Deferred.make<Record<string, string>>();
    const seenHeaders: Array<Record<string, string>> = [];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        const parsed = JSON.parse(request.headers["x-usage-browser-cookies"] ?? "{}") as Record<
          string,
          string
        >;
        seenHeaders.push(parsed);
        if (parsed["console.catpaw.sankuai.com"] === "zen=fresh") {
          yield* Deferred.succeed(zenHeaderSeen, parsed);
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              version: 1,
              accounts: [
                {
                  id: "catpaw",
                  label: "Catpaw",
                  windows: [{ id: "daily", kind: "other", label: "Daily", usedPercent: 10 }],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }),
    );

    return yield* Effect.gen(function* () {
      const settingsService = yield* ServerSettings.ServerSettingsService;
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      expect(seenHeaders.at(-1)).toEqual({
        "console.catpaw.sankuai.com": "dedicated=old",
      });

      yield* settingsService.updateSettings({
        zenCookieAutoSync: {
          enabled: true,
          mappings: [
            {
              sourceId: "zen",
              sourceProfileDirectory: "default.release",
              sourceContainerId: 0,
              targetProfileId: DEFAULT_BROWSER_PROFILE_ID,
            },
          ],
        },
      });
      const updated = yield* Deferred.await(zenHeaderSeen);
      expect(updated).toEqual({
        "console.catpaw.sankuai.com": "zen=fresh",
      });
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(BrowserCookieReader, {
          readCookies: (_urls, _profileId, runtime, zenCookieAutoSync) =>
            Effect.succeed(
              runtime === "desktop"
                ? zenCookieAutoSync?.enabled && zenCookieAutoSync.mappings.length > 0
                  ? { "https://console.catpaw.sankuai.com/": "zen=fresh" }
                  : {}
                : { "https://console.catpaw.sankuai.com/": "dedicated=old" },
            ),
          registerFallback: () => Effect.void,
          isDesktopAvailable: () => true,
        }),
        ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("http-proxy")]: {
              kind: "http",
              url: "http://uiliugang.ide:8082/v1/usage",
              managementKey: "usage-token",
              cookieDomains: ["console.catpaw.sankuai.com"],
              enabled: true,
            },
          },
        }),
        layerBackgroundPolicy,
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  }),
);

it.effect(
  "falls back to dedicated and default cookies when Zen cookie sync is enabled on a headless server",
  () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const readCalls: Array<{
      readonly urls: ReadonlyArray<string>;
      readonly profileId: string | undefined;
      readonly runtime: "desktop" | "server" | undefined;
    }> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        seenHeaders.push(
          JSON.parse(request.headers["x-usage-browser-cookies"] ?? "{}") as Record<string, string>,
        );
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              version: 1,
              accounts: [
                {
                  id: "catpaw",
                  label: "Catpaw",
                  windows: [{ id: "daily", kind: "other", label: "Daily", usedPercent: 30 }],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }),
    );
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      expect(seenHeaders[0]).toEqual({
        "console.catpaw.sankuai.com": "playwright_default=1",
        "friday.sankuai.com": "dedicated_friday=1",
      });
      expect(readCalls).toEqual([
        {
          urls: ["https://console.catpaw.sankuai.com/", "https://friday.sankuai.com/"],
          profileId: undefined,
          runtime: "desktop",
        },
        {
          urls: ["https://console.catpaw.sankuai.com/", "https://friday.sankuai.com/"],
          profileId: expect.stringMatching(/^quota-/),
          runtime: "server",
        },
        {
          urls: ["https://console.catpaw.sankuai.com/"],
          profileId: undefined,
          runtime: undefined,
        },
      ]);
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(BrowserCookieReader, {
          readCookies: (urls, profileId, runtime) =>
            Effect.sync(() => {
              readCalls.push({ urls, profileId, runtime });
              if (runtime === "desktop") return {};
              if (runtime === "server" && profileId?.startsWith("quota-")) {
                return { "https://friday.sankuai.com/": "dedicated_friday=1" };
              }
              return { "https://console.catpaw.sankuai.com/": "playwright_default=1" };
            }),
          registerFallback: () => Effect.void,
          isDesktopAvailable: () => false,
        }),
        ServerSettings.layerTest({
          zenCookieAutoSync: {
            enabled: true,
            mappings: [
              {
                sourceId: "zen",
                sourceProfileDirectory: "default.release",
                sourceContainerId: 0,
                targetProfileId: DEFAULT_BROWSER_PROFILE_ID,
              },
            ],
          },
          usageLimitSources: {
            [UsageLimitSourceId.make("http-proxy")]: {
              kind: "http",
              url: "http://uiliugang.ide:8082/v1/usage",
              managementKey: "usage-token",
              cookieDomains: ["console.catpaw.sankuai.com", "https://friday.sankuai.com/aiCredit/"],
              enabled: true,
            },
          },
        }),
        layerBackgroundPolicy,
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect("reads OpenAI organization costs directly with pagination and monthly budget", () => {
  let requests = 0;
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      requests += 1;
      expect(request.headers.authorization).toBe("Bearer sk-admin-test");
      expect(url.pathname).toBe("/v1/organization/costs");
      expect(url.searchParams.get("bucket_width")).toBe("1d");
      if (url.searchParams.get("page") === "page-2") {
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              data: [{ results: [{ amount: { value: "25.50", currency: "usd" } }] }],
              has_more: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({
            data: [{ results: [{ amount: { value: 14.5, currency: "usd" } }] }],
            has_more: true,
            next_page: "page-2",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }),
  );
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 11, 1, 10, 0, 0));
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(requests).toBe(2);
    expect(snapshots[0]?.error).toBeUndefined();
    expect(snapshots[0]?.quotaAccounts).toEqual([
      {
        id: "codex-api",
        label: "Codex API",
        windows: [
          {
            id: "codex_monthly",
            kind: "monthly",
            label: "Monthly",
            labels: { en: "Monthly", "zh-CN": "月额度" },
            usedPercent: 20,
            resetsAt: "2027-01-01T00:00:00.000Z",
          },
        ],
      },
    ]);
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("http-codex")]: {
            kind: "http",
            format: "openaiCosts",
            label: "Codex API",
            url: "https://api.openai.com/v1/organization/costs",
            managementKey: "sk-admin-test",
            monthlyBudgetUsd: 200,
            enabled: true,
          },
        },
      }),
      layerBackgroundPolicy,
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("reports Admin API key requirement when OpenAI costs returns 403", () => {
  const client = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response("forbidden", { status: 403 }))),
  );
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(snapshots[0]?.error).toContain("Admin API key");
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("http-codex-forbidden")]: {
            kind: "http",
            format: "openaiCosts",
            url: "https://api.openai.com/v1/organization/costs",
            managementKey: "sk-proj-not-admin",
            monthlyBudgetUsd: 200,
            enabled: true,
          },
        },
      }),
      layerBackgroundPolicy,
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

const makeOpenAiCostsClient = (state: {
  fail: boolean;
  requests: Array<{
    readonly startSec: number;
    readonly endSec: number;
    readonly page: string | null;
  }>;
}) =>
  HttpClient.make((request, url) =>
    Effect.sync(() => {
      state.requests.push({
        startSec: Number(url.searchParams.get("start_time")),
        endSec: Number(url.searchParams.get("end_time")),
        page: url.searchParams.get("page"),
      });
      if (state.fail) {
        return HttpClientResponse.fromWeb(request, new Response("failed", { status: 500 }));
      }
      expect(url.pathname).toBe("/v1/organization/costs");
      expect(url.searchParams.get("bucket_width")).toBe("1d");
      const startSec = Number(url.searchParams.get("start_time"));
      const endSec = Number(url.searchParams.get("end_time"));
      const data: Array<unknown> = [];
      for (let daySec = startSec; daySec < endSec; daySec += 24 * 60 * 60) {
        data.push({
          start_time: daySec,
          end_time: daySec + 24 * 60 * 60,
          results: [{ amount: { value: 1, currency: "usd" } }],
        });
      }
      return HttpClientResponse.fromWeb(request, Response.json({ data, has_more: false }));
    }),
  );

const openAiCostsSettingsLayer = () =>
  ServerSettings.layerTest({
    usageLimitSources: {
      [UsageLimitSourceId.make("http-codex")]: {
        kind: "http",
        format: "openaiCosts",
        label: "Codex API",
        url: "https://api.openai.com/v1/organization/costs",
        managementKey: "sk-admin-test",
        monthlyBudgetUsd: 100,
        enabled: true,
      },
    },
  });

const openAiCostsTestLayer = (client: HttpClient.HttpClient) =>
  Layer.mergeAll(
    Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) => Effect.succeed(references.map(() => undefined)),
      invalidate: () => Effect.void,
    }),
    openAiCostsSettingsLayer(),
    layerBackgroundPolicy,
    Layer.succeed(HttpClient.HttpClient, client),
    NodeCrypto.layer,
  );

it.effect(
  "caches settled OpenAI cost days and only re-fetches the rolling window on later refreshes",
  () => {
    const state = {
      fail: false,
      requests: [] as Array<{ startSec: number; endSec: number; page: string | null }>,
    };
    const client = makeOpenAiCostsClient(state);
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 17, 10, 0, 0));
      const sources = yield* UsageLimitSources.make;

      yield* sources.refresh;
      const first = yield* sources.current;
      const monthStartSec = Date.UTC(2026, 11, 1) / 1000;
      const frozenBoundarySec = Date.UTC(2026, 11, 15) / 1000;
      expect(first[0]?.error).toBeUndefined();
      expect(first[0]?.quotaAccounts?.[0]?.windows[0]?.usedPercent).toBe(17);
      expect(state.requests.at(-1)?.startSec).toBe(monthStartSec);

      const countAfterFirst = state.requests.length;
      yield* sources.refresh;
      const second = yield* sources.current;
      expect(second[0]?.quotaAccounts?.[0]?.windows[0]?.usedPercent).toBe(17);
      expect(state.requests.length).toBe(countAfterFirst + 1);
      expect(state.requests.at(-1)).toMatchObject({
        startSec: frozenBoundarySec,
        page: null,
      });

      // The frozen boundary advances as UTC days roll over while total cost stays consistent.
      yield* TestClock.adjust("1 day");
      const countAfterRollover = state.requests.length;
      yield* sources.refresh;
      const third = yield* sources.current;
      expect(third[0]?.quotaAccounts?.[0]?.windows[0]?.usedPercent).toBe(18);
      expect(state.requests.length).toBe(countAfterRollover + 1);
      expect(state.requests.at(-1)?.startSec).toBe(frozenBoundarySec);
    }).pipe(Effect.provide(openAiCostsTestLayer(client)));
  },
);

it.effect(
  "rebuilds the OpenAI cost cache after errors, forced refreshes, and month rollover",
  () => {
    const state = {
      fail: false,
      requests: [] as Array<{ startSec: number; endSec: number; page: string | null }>,
    };
    const client = makeOpenAiCostsClient(state);
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 17, 10, 0, 0));
      const settings = yield* ServerSettings.ServerSettingsService;
      const sources = yield* UsageLimitSources.make;
      const sourceId = UsageLimitSourceId.make("http-codex");
      const monthStartSec = Date.UTC(2026, 11, 1) / 1000;
      const frozenBoundarySec = Date.UTC(2026, 11, 15) / 1000;

      yield* sources.refresh;
      yield* sources.refresh;
      expect(state.requests.at(-1)?.startSec).toBe(frozenBoundarySec);

      // A forced single-source refresh drops the cache and re-reads the whole month.
      yield* sources.refreshSource(sourceId);
      expect(state.requests.at(-1)?.startSec).toBe(monthStartSec);
      yield* sources.refresh;
      expect(state.requests.at(-1)?.startSec).toBe(frozenBoundarySec);

      // An upstream failure evicts the cache so the next refresh rebuilds frozen history.
      state.fail = true;
      yield* sources.refresh;
      const failed = yield* sources.current;
      expect(failed[0]?.error).toBeDefined();
      state.fail = false;
      yield* sources.refresh;
      expect(state.requests.at(-1)?.startSec).toBe(monthStartSec);
      expect((yield* sources.current)[0]?.error).toBeUndefined();

      // A new UTC month starts from that month's first day.
      yield* TestClock.adjust("16 days");
      yield* sources.refresh;
      const rolled = state.requests.at(-1);
      expect(rolled?.startSec).toBe(Date.UTC(2027, 0, 1) / 1000);
      const snapshot = yield* sources.current;
      expect(snapshot[0]?.error).toBeUndefined();
      expect(snapshot[0]?.quotaAccounts?.[0]?.windows[0]?.resetsAt).toBe(
        "2027-02-01T00:00:00.000Z",
      );
      expect(settings).toBeDefined();
    }).pipe(Effect.provide(openAiCostsTestLayer(client)));
  },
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
    const hubSettings: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      usageLimitSources: {
        [UsageLimitSourceId.make("hub")]: {
          kind: "cliproxy",
          url: "http://hub.test:8317",
          managementKey: "management-secret",
          enabled: true,
        },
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
      const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
      const settingsPulled = yield* Queue.unbounded<void>();
      const settingsLayer = layerSettingsOverrides({
        getSettings: Effect.succeed(hubSettings),
        subscribeChanges: Effect.succeed(
          Stream.fromQueue(settingsChanges).pipe(
            Stream.tap(() => Queue.offer(settingsPulled, undefined)),
          ),
        ),
      });
      const sources = yield* UsageLimitSources.make.pipe(Effect.provide(settingsLayer));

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
      yield* Queue.offer(settingsChanges, {
        ...hubSettings,
        defaultAutoPull: !hubSettings.defaultAutoPull,
        usageLimitSources: structuredClone(hubSettings.usageLimitSources),
      });
      yield* Queue.take(settingsPulled);
      yield* Queue.offer(settingsChanges, {
        ...hubSettings,
        defaultAutoPull: hubSettings.defaultAutoPull,
        usageLimitSources: structuredClone(hubSettings.usageLimitSources),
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
    }).pipe(
      Effect.provide([
        layerBackgroundPolicy,
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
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
      const changesPubSub = yield* PubSub.unbounded<ServerSettingsValue>();
      const releaseInitialReads = yield* Deferred.make<void>();
      const allInitialReadsStarted = yield* Deferred.make<void>();
      let initialPhase = true;
      let waitingInitialReads = 0;
      let currentSettings: ServerSettingsValue = DEFAULT_SERVER_SETTINGS;

      const settingsLayer = layerSettingsOverrides({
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
      });

      const sources = yield* UsageLimitSources.make.pipe(Effect.provide(settingsLayer));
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
    }).pipe(
      Effect.provide([
        layerBackgroundPolicy,
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect(
  "re-polls secret-backed usage limit sources when secretProviders changes without polling on unrelated settings",
  () => {
    let secretReady = false;
    let pollCount = 0;
    const providerId = SecretProviderId.make("homelab");
    const initialSettings: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      usageLimitSources: {
        [UsageLimitSourceId.make("hub")]: {
          kind: "cliproxy",
          url: "http://hub.test:8317",
          managementKey: { provider: providerId, reference: "hub-key" },
          enabled: true,
        },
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
      let currentSettings = initialSettings;
      const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
      const settingsPulled = yield* Queue.unbounded<void>();
      const settingsLayer = layerSettingsOverrides({
        getSettings: Effect.sync(() => currentSettings),
        subscribeChanges: Effect.succeed(
          Stream.fromQueue(settingsChanges).pipe(
            Stream.tap(() => Queue.offer(settingsPulled, undefined)),
          ),
        ),
      });
      const sources = yield* UsageLimitSources.make.pipe(Effect.provide(settingsLayer));

      const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
      yield* sources.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.length > 0),
        Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
        Effect.forkScoped,
      );
      const initial = yield* Queue.take(emissions);
      expect(initial[0]?.error).toBe("Could not read the management key from its secret provider.");
      expect(pollCount).toBe(0);

      currentSettings = {
        ...currentSettings,
        defaultAutoPull: !currentSettings.defaultAutoPull,
        usageLimitSources: structuredClone(currentSettings.usageLimitSources),
        secretProviders: structuredClone(currentSettings.secretProviders),
      };
      yield* Queue.offer(settingsChanges, currentSettings);
      yield* Queue.take(settingsPulled);
      yield* Effect.yieldNow;
      expect(pollCount).toBe(0);

      secretReady = true;
      currentSettings = {
        ...currentSettings,
        secretProviders: {
          [providerId]: {
            kind: SecretProviderKind.make("vault"),
            label: "Homelab",
            config: { url: "https://vault.test" },
          },
        },
      };
      yield* Queue.offer(settingsChanges, currentSettings);
      yield* Queue.take(settingsPulled);
      const recovered = yield* Queue.take(emissions);
      expect(recovered[0]?.error).toBeUndefined();
      expect(pollCount).toBe(1);
    }).pipe(
      Effect.provide([
        layerBackgroundPolicy,
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) =>
            Effect.succeed(references.map(() => (secretReady ? "resolved-secret" : undefined))),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

const passthroughSecrets = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

it.effect(
  "backs off a failing HTTP source exponentially while healthy sources keep polling",
  () => {
    const badReadsAt: number[] = [];
    let goodReads = 0;
    let badFailing = true;
    const client = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const atMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (url.host === "bad.test") {
          badReadsAt.push(atMs);
          return HttpClientResponse.fromWeb(
            request,
            badFailing
              ? new Response("boom", { status: 500 })
              : Response.json({ version: 1, accounts: [] }),
          );
        }
        goodReads += 1;
        return HttpClientResponse.fromWeb(request, Response.json({ version: 1, accounts: [] }));
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const sources = yield* UsageLimitSources.make;
      const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
      yield* sources.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.length > 0),
        Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
        Effect.forkScoped,
      );
      yield* Queue.take(emissions);
      expect(badReadsAt).toEqual([0]);
      expect(goodReads).toBe(1);

      // Seven five-minute polls, one per adjust. The failing source retries at 5, 15 and 35 minutes,
      // its gaps growing 5m -> 10m -> 20m, while the healthy one keeps its normal cadence.
      yield* TestClock.adjust(Duration.minutes(5)); // t=5m, first failure backs off 10m
      expect(badReadsAt).toEqual([0, 5 * 60_000]);
      expect(goodReads).toBe(2);

      yield* TestClock.adjust(Duration.minutes(5)); // t=10m, still cooling down
      expect(badReadsAt).toEqual([0, 5 * 60_000]);
      expect(goodReads).toBe(3);

      yield* TestClock.adjust(Duration.minutes(5)); // t=15m, retry backs off 20m
      expect(badReadsAt).toEqual([0, 5 * 60_000, 15 * 60_000]);
      expect(goodReads).toBe(4);

      for (let minute = 20; minute <= 30; minute += 5) {
        yield* TestClock.adjust(Duration.minutes(5)); // t=20m..30m, still cooling down
        expect(badReadsAt).toEqual([0, 5 * 60_000, 15 * 60_000]);
        expect(goodReads).toBe(minute / 5 + 1);
      }

      // t=35m: the 20m backoff elapsed and the endpoint has recovered.
      badFailing = false;
      yield* TestClock.adjust(Duration.minutes(5));
      expect(badReadsAt).toEqual([0, 5 * 60_000, 15 * 60_000, 35 * 60_000]);
      expect(goodReads).toBe(8);

      // The recovered read cleared the backoff, so the next background poll probes at once.
      yield* TestClock.adjust(Duration.minutes(5)); // t=40m
      expect(badReadsAt).toEqual([0, 5 * 60_000, 15 * 60_000, 35 * 60_000, 40 * 60_000]);
      expect(goodReads).toBe(9);
    }).pipe(
      Effect.provide([
        passthroughSecrets,
        ServerSettings.layerTest({
          backgroundActivity: {
            schemaVersion: 1,
            profile: "balanced",
            baseProfile: "balanced",
            overrides: {},
          },
          usageLimitSources: {
            [UsageLimitSourceId.make("bad")]: {
              kind: "http",
              url: "https://bad.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
            [UsageLimitSourceId.make("good")]: {
              kind: "http",
              url: "https://good.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        }),
        layerBackgroundPolicyAlwaysRun,
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect("lets a manual refresh probe through a backoff and clears it on recovery", () => {
  let reads = 0;
  let failing = true;
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      reads += 1;
      return HttpClientResponse.fromWeb(
        request,
        failing
          ? new Response("boom", { status: 500 })
          : Response.json({ version: 1, accounts: [] }),
      );
    }),
  );
  const sourceId = UsageLimitSourceId.make("quota");
  return Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const sources = yield* UsageLimitSources.make;
    const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
    yield* sources.streamChanges.pipe(
      Stream.filter((snapshot) => snapshot.length > 0),
      Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
      Effect.forkScoped,
    );
    yield* Queue.take(emissions);
    expect(reads).toBe(1);

    // Inside the first five-minute backoff, both manual entry points still probe right away.
    yield* TestClock.adjust(Duration.minutes(1));
    yield* sources.refresh;
    expect(reads).toBe(2);
    yield* sources.refreshSource(sourceId);
    expect(reads).toBe(3);

    // Recovery clears the backoff, so the next background poll reads instead of skipping it.
    failing = false;
    yield* sources.refresh;
    expect(reads).toBe(4);
    expect((yield* sources.current)[0]?.error).toBeUndefined();
    yield* TestClock.adjust(Duration.minutes(5));
    expect(reads).toBe(5);
  }).pipe(
    Effect.provide([
      passthroughSecrets,
      ServerSettings.layerTest({
        backgroundActivity: {
          schemaVersion: 1,
          profile: "balanced",
          baseProfile: "balanced",
          overrides: {},
        },
        usageLimitSources: {
          [sourceId]: {
            kind: "http",
            url: "https://quota.test/v1",
            managementKey: "test-token",
            enabled: true,
          },
        },
      }),
      layerBackgroundPolicyAlwaysRun,
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("clears a failing source's backoff and probes at once when its config changes", () => {
  let reads = 0;
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      reads += 1;
      return HttpClientResponse.fromWeb(request, new Response("boom", { status: 500 }));
    }),
  );
  const sourceId = UsageLimitSourceId.make("quota");
  const initial: ServerSettingsValue = {
    ...DEFAULT_SERVER_SETTINGS,
    backgroundActivity: {
      schemaVersion: 1,
      profile: "balanced",
      baseProfile: "balanced",
      overrides: {},
    },
    usageLimitSources: {
      [sourceId]: {
        kind: "http",
        url: "https://quota.test/v1",
        managementKey: "test-token",
        enabled: true,
      },
    },
  };
  return Effect.gen(function* () {
    yield* TestClock.setTime(0);
    let currentSettings: ServerSettingsValue = initial;
    const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
    const settingsPulled = yield* Queue.unbounded<void>();
    const settingsLayer = layerSettingsOverrides({
      getSettings: Effect.sync(() => currentSettings),
      subscribeChanges: Effect.succeed(
        Stream.fromQueue(settingsChanges).pipe(
          Stream.tap(() => Queue.offer(settingsPulled, undefined)),
        ),
      ),
    });
    const sources = yield* UsageLimitSources.make.pipe(Effect.provide(settingsLayer));
    const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
    yield* sources.streamChanges.pipe(
      Stream.filter((snapshot) => snapshot.length > 0),
      Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
      Effect.forkScoped,
    );
    yield* Queue.take(emissions);
    expect(reads).toBe(1);

    // Within the initial five-minute backoff, changing the config triggers an immediate probe.
    yield* TestClock.adjust(Duration.minutes(1));
    currentSettings = {
      ...initial,
      usageLimitSources: {
        [sourceId]: { ...initial.usageLimitSources[sourceId]!, label: "Renamed" },
      },
    };
    yield* Queue.offer(settingsChanges, currentSettings);
    yield* Queue.take(settingsPulled);
    const renamed = yield* Queue.take(emissions);
    expect(renamed[0]?.label).toBe("Renamed");
    expect(reads).toBe(2);

    // The first failure's t=5m deadline is gone; the reset 5m backoff ends at t=6m, so the t=5m
    // background poll skips instead of retrying.
    yield* TestClock.adjust(Duration.minutes(4));
    expect(reads).toBe(2);
  }).pipe(
    Effect.provide([
      passthroughSecrets,
      layerBackgroundPolicyAlwaysRun,
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});
