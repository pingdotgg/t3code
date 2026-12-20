import {
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationOperateScope,
  clientRpcRequiredScopes,
  DEFAULT_SERVER_SETTINGS,
  type AuthSessionState,
  EnvironmentId,
  hostOverrideEntryKey,
  McpServerName,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettingsError,
  syncedItemEntryKey,
  UsageLimitSourceId,
  WS_METHODS,
  type ServerSettingsPatch,
  type ServerConfig,
  type SettingsSyncEntries,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { applyLocalPatchToSyncedSettings } from "@t3tools/shared/settingsSync";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import * as SettingsSync from "./settingsSync.ts";
import {
  itemSyncHostCount,
  syncedItemApplied,
  syncedItemControl,
  syncedItemRows,
  syncedItemWrite,
} from "./syncedItems.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envReadOnly = EnvironmentId.make("env-guest");

describe("Per-item settings controls", () => {
  const config = {
    environment: { capabilities: { settingsSync: true, settingsSyncItems: true } },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      syncSettingsEnabled: true,
      mcpServers: {
        [McpServerName.make("docs")]: {
          enabled: true,
          transport: { type: "stdio", command: "example", args: [], env: [] },
        },
      },
      providerInstances: {
        [ProviderInstanceId.make("work")]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Work",
          enabled: true,
        },
      },
      usageLimitSources: {
        [UsageLimitSourceId.make("quota")]: {
          kind: "http",
          url: "https://example.invalid/private",
          managementKey: "",
          enabled: false,
        },
      },
      defaultProjectScripts: [
        { id: "run:1", name: "Run", command: "example", icon: "play", runOnWorktreeCreate: true },
      ],
    },
  } as const;

  it("shares only an item key on the chosen host and rechecks its grants at submission", () => {
    const rows = syncedItemRows(envA, config, 2);
    expect(rows.map((row) => row.label)).toEqual(["docs", "Work", "quota", "Run"]);
    expect(JSON.stringify(rows)).not.toContain("example");
    for (const row of rows) {
      const extra =
        row.collection === "defaultProjectScripts"
          ? AuthOrchestrationOperateScope
          : AuthProvidersManageScope;
      expect(syncedItemWrite(row, "share", (_, scope) => scope !== extra)).toBeNull();
      expect(
        syncedItemWrite(row, "share", (_, scope) => scope !== AuthSettingsWriteScope),
      ).toBeNull();
      expect(syncedItemWrite(row, "share", (id) => id === envA)).toEqual({
        environmentId: envA,
        input: { patch: { settingsSyncSharedItems: { [row.key]: true } } },
      });
      expect(syncedItemWrite(row, "rejoin", () => true)).toBeNull();
    }
    expect(rows.at(-1)?.key).toBe("item:defaultProjectScripts:run%3A1");
  });

  it("hides ineligible items and prevents a managed item from being shared", () => {
    const preferencesOnly = { ...config, environment: { capabilities: { settingsSync: true } } };
    const count = itemSyncHostCount([{ serverConfig: preferencesOnly }, { serverConfig: config }]);
    expect(syncedItemRows(envA, preferencesOnly, 2)).toEqual([]);
    expect(syncedItemControl(envA, preferencesOnly, 2, "mcpServers", "docs")).toBeNull();
    expect(count).toBe(1);
    expect(syncedItemRows(envA, config, count)).toEqual([]);
    expect(syncedItemRows(envA, { ...config, environment: { capabilities: {} } }, 2)).toEqual([]);
    expect(
      syncedItemRows(
        envA,
        { ...config, settings: { ...config.settings, syncSettingsEnabled: false } },
        2,
      ),
    ).toEqual([]);
    expect(syncedItemControl(envA, config, 2, "mcpServers", "missing")).toBeNull();
    const locked = syncedItemControl(
      envA,
      {
        ...config,
        managedPolicy: { organization: "Example", lockedSettings: ["mcpServers.docs.transport"] },
      },
      2,
      "mcpServers",
      "docs",
    );
    expect(locked?.managedBy).toBe("Example");
    expect(syncedItemWrite(locked!, "share", () => true)).toBeNull();
  });

  it("keeps recovery available on the last host without writing activation or template fields", () => {
    const key = syncedItemEntryKey("mcpServers", "docs");
    const stamp = { ms: 1, counter: 0, envId: envB };
    const following = {
      [key]: { value: { ...config.settings.mcpServers.docs, enabled: false }, stamp },
    };
    const rows = (syncedSettings: SettingsSyncEntries) =>
      syncedItemRows(
        envA,
        {
          ...config,
          settings: { ...config.settings, syncedSettings },
        },
        1,
      );
    const [shared] = rows(following);
    expect(syncedItemWrite(shared!, "keepLocal", () => true)?.input.patch).toEqual({
      settingsSyncLocalOverrides: { [key]: true },
    });
    const [pinned] = rows({
      ...following,
      [hostOverrideEntryKey(envA, key)]: { value: null, stamp },
    });
    expect(syncedItemWrite(pinned!, "keepLocal", () => true)).toBeNull();
    expect(syncedItemWrite(pinned!, "rejoin", () => true)?.input.patch).toEqual({
      settingsSyncLocalOverrides: { [key]: false },
    });
    expect(syncedItemWrite(pinned!, "stop", () => true)?.input.patch).toEqual({
      settingsSyncSharedItems: { [key]: false },
    });
    expect(rows({ [key]: { value: null, stamp, cleared: true } })).toEqual([]);

    const removed = {
      ...config.settings,
      mcpServers: {},
      syncedSettings: { ...following, [hostOverrideEntryKey(envA, key)]: { value: null, stamp } },
    };
    const [recover] = syncedItemRows(envA, { ...config, settings: removed }, 1);
    expect(recover?.key).toBe(key);
    const write = syncedItemWrite(recover!, "rejoin", () => true)!;
    const restored = applyLocalPatchToSyncedSettings({
      selfEnvId: envA,
      previousSettings: removed,
      nextSettings: removed,
      patch: write.input.patch,
      nowMs: 5,
    });
    expect(syncedItemApplied(recover!, "rejoin", removed)).toBe(false);
    expect(syncedItemApplied(recover!, "rejoin", restored)).toBe(true);
    expect(restored.mcpServers.docs?.enabled).toBe(false);
    expect(restored.settingsSyncLocal.pendingMcpServers).toContain("docs");
  });
});

describe("SettingsSync client carrier", () => {
  it("requires settings write access for both the eligibility probe and merge", () => {
    for (const input of [undefined, { patch: { mergeSyncedSettings: {} } }]) {
      expect(clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, input)).toEqual([
        AuthSettingsWriteScope,
      ]);
    }
  });

  it.effect("withdraws a disconnected host until a capable session opts in", () =>
    Effect.gen(function* () {
      const published = yield* Queue.unbounded<EnvironmentServers.LiveSyncedSettings | undefined>();
      const session = yield* SubscriptionRef.make(Option.none<RpcSession>());
      const snapshot = (capable: boolean, enabled: boolean, items = false): ServerConfig =>
        ({
          providers: [],
          environment: {
            capabilities: capable ? { settingsSync: true, settingsSyncItems: items } : {},
          },
          settings: { ...DEFAULT_SERVER_SETTINGS, syncSettingsEnabled: enabled },
        }) as unknown as ServerConfig;
      const supervisor = {
        target: { environmentId: envA },
        session,
      } as unknown as EnvironmentSupervisor["Service"];
      const cache = {
        loadServerConfig: () => Effect.succeedSome(snapshot(true, true)),
        saveServerConfig: () => Effect.void,
      } as unknown as EnvironmentCacheStore["Service"];
      const state = yield* EnvironmentServers.makeEnvironmentServerConfigState(
        {},
        Stream.empty,
        (entries) => Queue.offer(published, entries).pipe(Effect.asVoid),
      ).pipe(
        Effect.provideService(EnvironmentSupervisor, supervisor),
        Effect.provideService(EnvironmentCacheStore, cache),
      );
      const connect = (config: ServerConfig) =>
        SubscriptionRef.set(
          session,
          Option.some({
            subscribeServerConfig: () =>
              Stream.make({ version: 1, type: "snapshot", config }).pipe(
                Stream.concat(Stream.never),
              ),
          } as unknown as RpcSession),
        );
      yield* connect(snapshot(true, true, true));
      expect(yield* Queue.take(published)).toEqual({ entries: {}, supportsItems: true });
      yield* SubscriptionRef.set(session, Option.none());
      expect(yield* Queue.take(published)).toBeUndefined();
      for (const config of [snapshot(false, true), snapshot(true, false)]) {
        yield* connect(config);
        yield* SubscriptionRef.changes(state).pipe(
          Stream.filter(
            (next) =>
              Option.isSome(next) &&
              next.value.source === "live" &&
              next.value.config.environment.capabilities.settingsSync ===
                config.environment.capabilities.settingsSync &&
              next.value.config.settings.syncSettingsEnabled ===
                config.settings.syncSettingsEnabled,
          ),
          Stream.runHead,
        );
        expect(yield* Queue.size(published)).toBe(0);
      }
      yield* connect(snapshot(true, true));
      expect(yield* Queue.take(published)).toEqual({ entries: {}, supportsItems: false });
    }),
  );

  it.effect(
    "pushes merged entries only to stale writable environments, skips read-only ones, and recovers from authorization timeout and consecutive write failures",
    () =>
      Effect.gen(function* () {
        const legacy = EnvironmentId.make("preferences-only");
        const oldPreference = {
          defaultAutoPull: { value: true, stamp: { ms: 3000, counter: 0, envId: legacy } },
        };
        const entryA: SettingsSyncEntries = {
          threadGroupsEnabled: { value: true, stamp: { ms: 2000, counter: 0, envId: envA } },
          "item:defaultProjectScripts:lint": {
            value: {
              id: "lint",
              name: "Lint",
              command: "pnpm lint",
              icon: "play",
              runOnWorktreeCreate: true,
              previewUrl: "https://local.invalid",
            },
            stamp: { ms: 2000, counter: 1, envId: envA },
          },
          "item:mcpServers:deadbolt": {
            value: {
              enabled: true,
              transport: { type: "stdio", command: "deadbolt", args: [], env: [] },
            },
            stamp: { ms: 2001, counter: 0, envId: envA },
          },
          "host:env-a:item:defaultProjectScripts:lint": {
            value: null,
            stamp: { ms: 2001, counter: 1, envId: envA },
          },
          "item:defaultProjectScripts:stopped": {
            value: null,
            cleared: true,
            stamp: { ms: 2001, counter: 2, envId: envA },
          },
        };
        const entryReadOnly: SettingsSyncEntries = {
          promptSuggestionsEnabled: {
            value: false,
            stamp: { ms: 9000, counter: 0, envId: envReadOnly },
          },
        };
        const pushes = new Map<EnvironmentId, ServerSettingsPatch[]>();
        let failures = 2;
        let authFailed = false;
        const firstAttempt = yield* Deferred.make<void>();
        const bSucceeded = yield* Deferred.make<void>();

        const makeSupervisor = (environmentId: EnvironmentId) =>
          Effect.gen(function* () {
            const client = {
              [WS_METHODS.serverUpdateSettings]: ({
                patch,
              }: {
                readonly patch: ServerSettingsPatch;
              }) =>
                Effect.gen(function* () {
                  pushes.set(environmentId, [...(pushes.get(environmentId) ?? []), patch]);
                  if (environmentId === envB && failures > 0) {
                    failures--;
                    return yield* new ServerSettingsError({
                      settingsPath: "settings.json",
                      operation: "write-file",
                      cause: "transient",
                    });
                  }
                  if (environmentId === envB) yield* Deferred.succeed(bSucceeded, undefined);
                  return DEFAULT_SERVER_SETTINGS;
                }),
            } as unknown as RpcSession["client"];
            const session = yield* SubscriptionRef.make(Option.some({ client }));
            return EnvironmentSupervisor.of({
              target: { environmentId, label: environmentId },
              session,
            } as unknown as EnvironmentSupervisor["Service"]);
          });

        const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>([
          [envA, yield* makeSupervisor(envA)],
          [envB, yield* makeSupervisor(envB)],
          [envReadOnly, yield* makeSupervisor(envReadOnly)],
          [legacy, yield* makeSupervisor(legacy)],
        ]);
        const live = (entries: SettingsSyncEntries, supportsItems = true) => ({
          entries,
          supportsItems,
        });
        const liveSyncedSettings = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, EnvironmentServers.LiveSyncedSettings>
        >(
          new Map([
            [
              envA,
              live({
                ...entryA,
                storageCleanup: {
                  value: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeOnDelete: true },
                  stamp: { ms: 3000, counter: 0, envId: envA },
                },
                "host:env-b:storageCleanup": {
                  value: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, logsAfterDays: 1 },
                  stamp: { ms: 3000, counter: 1, envId: envA },
                },
                "item:mcpServers:local": {
                  value: { enabled: true },
                  stamp: { ms: 555, counter: 0, envId: envA },
                },
                "host:env-a:item:providerInstances:local": {
                  value: {},
                  stamp: { ms: 666, counter: 0, envId: envA },
                },
              }),
            ],
            [
              envB,
              live({
                "item:providerInstances:private": {
                  value: { driver: "codex", enabled: true },
                  stamp: { ms: 9000, counter: 0, envId: envB },
                },
              }),
            ],
            [envReadOnly, live(entryReadOnly)],
            [
              legacy,
              live(
                {
                  ...oldPreference,
                  "item:defaultProjectScripts:lint": {
                    value: null,
                    cleared: true,
                    stamp: { ms: 9999, counter: 0, envId: legacy },
                  },
                },
                false,
              ),
            ],
          ]),
        );

        const layer = SettingsSync.layer.pipe(
          Layer.provide(
            Layer.succeed(
              EnvironmentRegistry,
              EnvironmentRegistry.of({
                run: (id, effect) =>
                  Effect.provideService(effect, EnvironmentSupervisor, supervisors.get(id)!),
              } as Pick<EnvironmentRegistry["Service"], "run"> as EnvironmentRegistry["Service"]),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              EnvironmentServers.EnvironmentServers,
              EnvironmentServers.EnvironmentServers.of({
                liveSyncedSettings,
              } as Pick<
                EnvironmentServers.EnvironmentServers["Service"],
                "liveSyncedSettings"
              > as EnvironmentServers.EnvironmentServers["Service"]),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              EnvironmentSessions.EnvironmentSessions,
              EnvironmentSessions.EnvironmentSessions.of({
                grants: (id) =>
                  Effect.sync(() => {
                    if (id === envB && !authFailed) {
                      authFailed = true;
                      Deferred.doneUnsafe(firstAttempt, Effect.void);
                      return Option.none<AuthSessionState>();
                    }
                    return Option.some<AuthSessionState>({
                      authenticated: true,
                      auth: {
                        policy: "remote-reachable",
                        bootstrapMethods: [],
                        sessionMethods: [],
                        sessionCookieName: "t3_session",
                      },
                      scopes: [
                        AuthSettingsWriteScope,
                        AuthProvidersManageScope,
                        AuthOrchestrationOperateScope,
                      ],
                      permissions:
                        id === envReadOnly
                          ? []
                          : id === envB
                            ? [AuthSettingsWriteScope, AuthOrchestrationOperateScope]
                            : [
                                AuthSettingsWriteScope,
                                AuthOrchestrationOperateScope,
                                AuthProvidersManageScope,
                              ],
                    });
                  }),
                authorize: () => Effect.void,
              } as Pick<
                EnvironmentSessions.EnvironmentSessions["Service"],
                "authorize" | "grants"
              > as EnvironmentSessions.EnvironmentSessions["Service"]),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          yield* Deferred.await(firstAttempt);
          yield* TestClock.adjust("15 seconds");
          expect(yield* Deferred.isDone(bSucceeded)).toBe(true);
          const preferenceWrites = pushes.get(legacy) ?? [];
          expect(preferenceWrites.length).toBeGreaterThan(0);
          for (const write of preferenceWrites) {
            expect(write.mergeSyncedSettings).toEqual({
              ...oldPreference,
              threadGroupsEnabled: entryA.threadGroupsEnabled,
            });
          }
          expect(pushes.get(envA)?.at(-1)?.mergeSyncedSettings?.defaultAutoPull).toEqual(
            oldPreference.defaultAutoPull,
          );
          expect(pushes.get(envReadOnly)).toBeUndefined();
          expect(pushes.get(envB)).toHaveLength(3);
          expect(pushes.get(envB)?.[2]).toEqual({
            mergeSyncedSettings: {
              ...oldPreference,
              threadGroupsEnabled: entryA.threadGroupsEnabled,
              "host:env-a:item:defaultProjectScripts:lint":
                entryA["host:env-a:item:defaultProjectScripts:lint"],
              "item:defaultProjectScripts:stopped": entryA["item:defaultProjectScripts:stopped"],
              "item:defaultProjectScripts:lint": {
                value: {
                  id: "lint",
                  name: "Lint",
                  command: "pnpm lint",
                  icon: "play",
                  runOnWorktreeCreate: false,
                  runOnSettle: false,
                },
                stamp: { ms: 2000, counter: 1, envId: envA },
              },
            },
          });
        }).pipe(Effect.provide(layer));
      }),
  );
});
