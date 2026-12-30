import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FactorySubscriptionPool from "./FactorySubscriptionPool.ts";
import * as ProviderRegistryMock from "./testUtils/providerRegistryMock.ts";
import * as SharedUserSubscriptionService from "./SharedUserSubscriptionService.ts";
import {
  filterProvidersForSession,
  resolveModelSelectionForSession,
  userInstanceIdForDriver,
  userSubjectForEmail,
} from "./sharedUserIdentity.ts";

const makeProvider = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName?: string;
  readonly authenticated?: boolean;
}): ServerProvider => ({
  driver: ProviderDriverKind.make(input.driver),
  instanceId: ProviderInstanceId.make(input.instanceId),
  displayName: input.displayName ?? input.instanceId,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: input.authenticated === false ? "unauthenticated" : "authenticated" },
  checkedAt: "2026-12-30T17:00:00.000Z",
  models: [
    {
      slug: "claude-sonnet-5-5",
      name: "Claude Sonnet",
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
});

describe("sharedUserIdentity", () => {
  const braden = userSubjectForEmail("Braden.Jensen@trulyfreehome.com");
  const michael = userSubjectForEmail("michael.holloway@trulyfreehome.com");
  const claudeDriver = ProviderDriverKind.make("claudeAgent");
  const bradenClaudeId = userInstanceIdForDriver(claudeDriver, "braden.jensen@trulyfreehome.com");
  const michaelClaudeId = userInstanceIdForDriver(
    claudeDriver,
    "michael.holloway@trulyfreehome.com",
  );
  const factoryClaudeId = ProviderInstanceId.make("claude-factory-1");
  const onPremId = ProviderInstanceId.make("onprem-factory");

  const providerInstances = {
    [bradenClaudeId]: {
      driver: claudeDriver,
      displayName: "Claude (Braden)",
      ownerSubject: braden,
      visibility: "personal" as const,
    },
    [michaelClaudeId]: {
      driver: claudeDriver,
      displayName: "Claude (Michael)",
      ownerSubject: michael,
      visibility: "personal" as const,
    },
    [factoryClaudeId]: {
      driver: claudeDriver,
      displayName: "Claude (Factory 1)",
      visibility: "factory" as const,
    },
    [onPremId]: {
      driver: ProviderDriverKind.make("opencode"),
      displayName: "On-Prem Model",
      visibility: "shared" as const,
    },
  };

  const providers = [
    makeProvider({
      instanceId: bradenClaudeId,
      driver: "claudeAgent",
      displayName: "Claude (Braden)",
    }),
    makeProvider({
      instanceId: michaelClaudeId,
      driver: "claudeAgent",
      displayName: "Claude (Michael)",
    }),
    makeProvider({
      instanceId: factoryClaudeId,
      driver: "claudeAgent",
      displayName: "Claude (Factory 1)",
    }),
    makeProvider({ instanceId: onPremId, driver: "opencode", displayName: "On-Prem Model" }),
  ];

  it("filters providers to only the user's own personal instances plus shared instances", () => {
    const visible = filterProvidersForSession({
      providers,
      providerInstances,
      subject: michael,
      settings: {
        sharedEnvironment: true,
        sharedEnvironmentAllowInteractiveFactorySubscription: false,
      },
    });
    assert.deepEqual(
      visible.map((p) => p.instanceId),
      [michaelClaudeId, onPremId],
    );
  });

  it("remaps another user's personal instance to the active user's own matching driver instance", () => {
    const resolution = resolveModelSelectionForSession({
      requested: {
        instanceId: bradenClaudeId,
        model: "claude-sonnet-5-5",
      },
      subject: michael,
      providers,
      settings: {
        sharedEnvironment: true,
        sharedEnvironmentAllowInteractiveFactorySubscription: false,
        providerInstances,
      },
    });
    assert.equal(resolution._tag, "remapped");
    if (resolution._tag === "remapped") {
      assert.equal(resolution.fromInstanceId, bradenClaudeId);
      assert.equal(resolution.modelSelection.instanceId, michaelClaudeId);
      assert.equal(resolution.modelSelection.model, "claude-sonnet-5-5");
    }
  });

  it("prompts sign-in when the active user's remapped instance is unauthenticated", () => {
    const unauthProviders = providers.map((p) =>
      p.instanceId === michaelClaudeId ? { ...p, auth: { status: "unauthenticated" as const } } : p,
    );
    const resolution = resolveModelSelectionForSession({
      requested: { instanceId: factoryClaudeId, model: "claude-sonnet-5-5" },
      subject: michael,
      providers: unauthProviders,
      settings: {
        sharedEnvironment: true,
        sharedEnvironmentAllowInteractiveFactorySubscription: false,
        providerInstances,
      },
    });
    assert.equal(resolution._tag, "auth_required");
    if (resolution._tag === "auth_required") {
      assert.equal(resolution.instanceId, michaelClaudeId);
    }
  });
});

describe("SharedUserSubscriptionService", () => {
  it.effect(
    "auto-provisions isolated per-user provider instances and directories once per user",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-subs-" });
          const configLayer = ServerConfig.ServerConfig.layerTest(dir, dir);
          const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
            sharedEnvironment: true,
            sharedEnvironmentUserDrivers: [
              ProviderDriverKind.make("claudeAgent"),
              ProviderDriverKind.make("codex"),
            ],
          });
          const registryLayer = ProviderRegistryMock.layer([]);
          const serviceLayer = SharedUserSubscriptionService.layer.pipe(
            Layer.provide(Layer.mergeAll(configLayer, settingsLayer, registryLayer)),
          );
          const env = Layer.mergeAll(settingsLayer, serviceLayer);

          yield* Effect.gen(function* () {
            const subs = yield* SharedUserSubscriptionService.SharedUserSubscriptionService;
            const settings = yield* ServerSettings.ServerSettingsService;

            const created = yield* subs.ensureUserProviders({
              email: "Bryant.Stephens@trulyfree.com",
              displayName: "Bryant Stephens",
            });
            assert.equal(created.length, 2);

            const second = yield* subs.ensureUserProviders({
              email: "bryant.stephens@trulyfree.com",
              displayName: "Bryant Stephens",
            });
            assert.deepEqual(second, []);

            const saved = yield* settings.getSettings;
            const claudeId = userInstanceIdForDriver(
              ProviderDriverKind.make("claudeAgent"),
              "bryant.stephens@trulyfree.com",
            );
            const entry = saved.providerInstances[claudeId];
            assert.isDefined(entry);
            assert.equal(entry?.ownerSubject, "user:bryant.stephens@trulyfree.com");
            assert.equal(entry?.visibility, "personal");
            const expectedHome = path.join(
              dir,
              "provider-homes",
              "users",
              "bryant-stephens",
              "claudeAgent",
            );
            assert.isTrue(yield* fs.exists(expectedHome));
          }).pipe(Effect.provide(env));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("FactorySubscriptionPool", () => {
  it.effect(
    "fails over across dedicated factory subscriptions, scrubs secrets, and persists subscription_events",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alerts: Array<FactorySubscriptionPool.SubscriptionAlertEvent> = [];
          const poolLayer = Layer.effect(
            FactorySubscriptionPool.FactorySubscriptionPool,
            FactorySubscriptionPool.makeFactorySubscriptionPool({
              onAlert: (alert) =>
                Effect.sync(() => {
                  alerts.push(alert);
                }),
            }),
          ).pipe(Layer.provide(SqlitePersistence.layerMemory));

          yield* Effect.gen(function* () {
            const pool = yield* FactorySubscriptionPool.FactorySubscriptionPool;
            const f1 = ProviderInstanceId.make("claude-factory-1");
            const f2 = ProviderInstanceId.make("claude-factory-2");
            const onPrem = ProviderInstanceId.make("onprem-factory");
            const providerInstances = {
              [f1]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Factory 1",
                visibility: "factory" as const,
              },
              [f2]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Factory 2",
                visibility: "factory" as const,
              },
              [onPrem]: {
                driver: ProviderDriverKind.make("opencode"),
                displayName: "On-Prem",
                visibility: "shared" as const,
              },
            };
            const providers = [
              makeProvider({ instanceId: f1, driver: "claudeAgent", displayName: "Factory 1" }),
              makeProvider({ instanceId: f2, driver: "claudeAgent", displayName: "Factory 2" }),
              makeProvider({ instanceId: onPrem, driver: "opencode", displayName: "On-Prem" }),
            ];

            // First selection picks f1 and keeps sticky affinity for run-1.
            const first = yield* pool.selectForWorkflow({
              requested: { instanceId: f1, model: "claude-sonnet-5-5" },
              runId: "run-1",
              providers,
              providerInstances,
            });
            assert.equal(first._tag, "selected");
            assert.equal(first.modelSelection.instanceId, f1);

            // Rest f1 on usage_limit with a token-like string in the raw error text.
            const rested = yield* pool.recordFailure({
              instanceId: f1,
              label: "Factory 1",
              source: "workflow",
              failure: {
                class: "usage_limit",
                message: "Usage limit exceeded",
                code: "usage_limit_exceeded",
                retryable: true,
                resetAt: null,
              },
              detail: "Limit hit for Bearer sk-ant-oat01-supersecrettokenvalue123456",
              poolInstanceIds: [f1, f2],
            });
            assert.isTrue(rested);

            // Next turn fails over to f2.
            const second = yield* pool.selectForWorkflow({
              requested: { instanceId: f1, model: "claude-sonnet-5-5" },
              runId: "run-1",
              providers,
              providerInstances,
            });
            assert.equal(second._tag, "selected");
            assert.equal(second.modelSelection.instanceId, f2);
            if (second._tag === "selected") {
              assert.equal(second.failoverFrom, f1);
            }

            // When on-prem is offline (error status), fail over to healthy factory pool (f2).
            const offlineOnPrem = providers.map((p) =>
              p.instanceId === onPrem ? { ...p, status: "error" as const } : p,
            );
            const onPremFallback = yield* pool.selectForWorkflow({
              requested: { instanceId: onPrem, model: "qwen3-coder" },
              runId: "run-2",
              providers: offlineOnPrem,
              providerInstances,
              allowPoolFailoverFromShared: true,
            });
            assert.equal(onPremFallback._tag, "selected");
            assert.equal(onPremFallback.modelSelection.instanceId, f2);

            // Sign-out on f2 rests f2, triggers signed_out + all_resting alerts, and scrubs secrets in SQLite.
            yield* pool.recordFailure({
              instanceId: f2,
              label: "Factory 2",
              source: "workflow",
              failure: {
                class: "provider_error",
                message: "Token expired",
                code: "authentication_failed",
                retryable: false,
                resetAt: null,
              },
              detail: "Token expired",
              poolInstanceIds: [f1, f2],
            });
            assert.isTrue(alerts.some((a) => a.kind === "signed_out" && a.instanceId === f2));
            assert.isTrue(alerts.some((a) => a.kind === "all_resting"));

            const events = yield* pool.listEvents({ limit: 10 });
            assert.isAtLeast(events.length, 2);
            for (const event of events) {
              assert.notInclude(event.reason, "sk-ant-oat01");
              assert.notInclude(event.reason, "supersecrettokenvalue");
            }
          }).pipe(Effect.provide(poolLayer));
        }),
      ),
  );
});
