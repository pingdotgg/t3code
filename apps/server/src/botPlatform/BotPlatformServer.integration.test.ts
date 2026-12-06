import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  BOT_PLATFORM_WS_METHODS,
  CLIENT_GUARDED_RPC_SCOPES,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type BotId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as BotMcpConnectionsService from "@t3tools/bot-core/mcp/connections";
import * as BotMcpCredentialStore from "@t3tools/bot-core/mcp/credential-store";
import * as BotMcpHttp from "@t3tools/bot-core/mcp/http";
import { handleBotMcpRequest, mintBotMcpToken } from "@t3tools/bot-core/mcp/system";
import * as BotCockpitService from "@t3tools/bot-core/cockpit/BotCockpitService";
import * as BotDecisionService from "@t3tools/bot-core/decisions/BotDecisionService";
import * as BotLoopService from "@t3tools/bot-core/loops/BotLoopService";
import * as BotMemoryReviewer from "@t3tools/bot-core/memory/BotMemoryReviewer";
import * as BotMemoryService from "@t3tools/bot-core/memory/BotMemoryService";
import * as BotRegistryService from "@t3tools/bot-core/registry/BotRegistryService";
import * as BotSessionService from "@t3tools/bot-core/sessions/BotSessionService";
import * as BotUsageLogService from "@t3tools/bot-core/telemetry/BotUsageLogService";
import {
  BotPlatformHooks,
  buildBotSessionIsolationConfig,
  layerConfig,
  layerEventBus,
  layerHooks,
  makeBotSystemMcpRuntime,
} from "@t3tools/bot-core/server/BotPlatformShared";
import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import {
  BotPlatformServer,
  layer as botPlatformServerLayer,
  resolveBotSessionModelSelection,
} from "./BotPlatformServer.ts";

const servicesLayer = (rootDir: string) => {
  const platform = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layerSecureRandom,
    NodeSqliteClient.layer({ filename: ":memory:" }),
    BotRegistryService.layerWorkspacesConfig(`${rootDir}/workspaces`),
    Layer.succeed(BotMcpHttp.BotMcpHttpTransport, {
      execute: () =>
        Effect.succeed({
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
        }),
    }),
    Layer.succeed(BotMcpHttp.BotMcpDnsResolver, {
      lookup: () => Effect.succeed(["127.0.0.1"]),
    }),
  );
  const base = BotMcpCredentialStore.layer({ stateDir: rootDir }).pipe(
    Layer.provideMerge(platform),
  );
  return Layer.mergeAll(
    BotRegistryService.layer,
    BotSessionService.layer,
    BotCockpitService.layer,
    BotDecisionService.layer,
    BotLoopService.layer,
    BotMemoryService.layer,
    BotMcpConnectionsService.layer({ redirectUri: "http://127.0.0.1:13773/bot/oauth/callback" }),
    BotUsageLogService.layer,
  ).pipe(Layer.provideMerge(base));
};

type TestServices =
  | BotRegistryService.BotRegistryService
  | BotSessionService.BotSessionService
  | BotCockpitService.BotCockpitService
  | BotDecisionService.BotDecisionService
  | BotLoopService.BotLoopService
  | BotMemoryService.BotMemoryService
  | BotMcpConnectionsService.BotMcpConnectionsService
  | BotUsageLogService.BotUsageLogService
  | FileSystem.FileSystem;

const withServices = <A, E>(effect: Effect.Effect<A, E, TestServices | Scope.Scope>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const rootDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-bot-platform-test-",
    });
    return yield* effect.pipe(Effect.provide(servicesLayer(rootDir)));
  }).pipe(Effect.provide(NodeServices.layer));

const serverServicesLayer = (rootDir: string) => {
  const platform = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layerSecureRandom,
    NodeSqliteClient.layer({ filename: ":memory:" }),
    BotRegistryService.layerWorkspacesConfig(`${rootDir}/workspaces`),
    Layer.succeed(BotMcpHttp.BotMcpHttpTransport, {
      execute: () =>
        Effect.succeed({
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
        }),
    }),
    Layer.succeed(BotMcpHttp.BotMcpDnsResolver, {
      lookup: () => Effect.succeed(["127.0.0.1"]),
    }),
    Layer.succeed(ServerConfig.ServerConfig, {
      port: 13773,
      stateDir: rootDir,
    } as unknown as ServerConfig.ServerConfig["Service"]),
  );
  const base = BotMcpCredentialStore.layer({ stateDir: rootDir }).pipe(
    Layer.provideMerge(platform),
  );
  const reviewer = BotMemoryReviewer.layer.pipe(
    Layer.provide(BotMemoryService.layer),
    Layer.provide(
      Layer.succeed(
        BotMemoryReviewer.BotMemoryReviewExecutor,
        BotMemoryReviewer.BotMemoryReviewExecutor.of({
          execute: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  const domain = Layer.mergeAll(
    BotRegistryService.layer,
    BotSessionService.layer,
    BotCockpitService.layer,
    BotDecisionService.layer,
    BotLoopService.layer,
    BotMemoryService.layer,
    reviewer,
    BotMcpConnectionsService.layer({ redirectUri: "http://127.0.0.1:13773/bot/oauth/callback" }),
    BotUsageLogService.layer.pipe(
      Layer.provide(
        BotUsageLogService.layerConfig({ jsonlPath: `${rootDir}/bot-usage-events.jsonl` }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const platformConfig = layerConfig({ stateDir: rootDir, loopbackPort: 13773 });
  const hooks = layerHooks.pipe(
    Layer.provide(domain),
    Layer.provide(platformConfig),
    Layer.provide(layerEventBus),
  );
  const core = Layer.mergeAll(platformConfig, layerEventBus, domain, hooks);
  return botPlatformServerLayer.pipe(Layer.provideMerge(core));
};

type ServerTestServices =
  | TestServices
  | BotPlatformServer
  | BotPlatformHooks
  | BotMemoryReviewer.BotMemoryReviewer;

const withServerServices = <A, E>(effect: Effect.Effect<A, E, ServerTestServices | Scope.Scope>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const rootDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-bot-server-test-",
    });
    return yield* effect.pipe(Effect.provide(serverServicesLayer(rootDir)));
  }).pipe(Effect.provide(NodeServices.layer));

describe("BotPlatform server integration", () => {
  it.effect("creates isolated bot workspaces and indexes searchable session history", () =>
    withServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const sessions = yield* BotSessionService.BotSessionService;
        const fileSystem = yield* FileSystem.FileSystem;
        const bot = (yield* registry.createBot({ name: "Integration" })).bot;
        const threadId = ThreadId.make("thread:bot-integration");
        const started = yield* sessions.startNewSession({ botId: bot.id, threadId, title: "Main" });
        const occurredAt = DateTime.formatIso(yield* DateTime.now);
        yield* sessions.indexHistoryTurn({
          sessionId: started.session.id,
          botId: bot.id,
          role: "user",
          text: "remember the blue deployment key",
          occurredAt,
        });
        const hits = yield* sessions.searchHistory({ botId: bot.id, query: "deployment" });
        assert.strictEqual(hits.hits.length, 1);
        const conversation = yield* sessions.getMainConversation({ botId: bot.id });
        assert.strictEqual(conversation.activeSessionId, started.session.id);
        const stat = yield* fileSystem.stat(bot.workspacePath);
        assert.strictEqual(stat.mode & 0o777, 0o700);
      }),
    ),
  );

  it.effect("injects memory once, resends after reset, and builds strict engine isolation", () =>
    withServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const memory = yield* BotMemoryService.BotMemoryService;
        const bot = (yield* registry.createBot({
          name: "Isolated",
          instructions: "Follow the bot contract.",
        })).bot;
        const threadId = ThreadId.make("thread:memory-injection");
        yield* memory.createFact(
          {
            kind: "profile",
            scope: "shared",
            tier: "essential",
            text: "The user prefers concise updates",
          },
          { author: "user", via: "app" },
        );
        const first = yield* memory.buildTurnMemoryContext({ threadId, botId: bot.id });
        assert.include(first?.text ?? "", "<bot_memory>");
        assert.isNull(yield* memory.buildTurnMemoryContext({ threadId, botId: bot.id }));
        yield* memory.markContextReset(threadId);
        assert.strictEqual(
          (yield* memory.buildTurnMemoryContext({ threadId, botId: bot.id }))?.kind,
          "full",
        );

        for (const engine of ["claude", "antigravity"] as const) {
          const isolation = buildBotSessionIsolationConfig({
            bot,
            threadId,
            engine,
            stateDir: "/tmp/t3-state",
            loopbackPort: 13773,
            masterSecret: "secret",
          });
          assert.strictEqual(isolation.mcpServer.url, "http://127.0.0.1:13773/bot/mcp");
          assert.match(isolation.mcpServer.headers.authorization ?? "", /^Bearer /);
          assert.include(isolation.systemPromptAppend, "Follow the bot contract.");
          if (engine === "claude") {
            assert.strictEqual(isolation.environment.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
            assert.isUndefined(isolation.environment.CLAUDE_CONFIG_DIR);
            assert.strictEqual(isolation.strictMcpConfig, true);
            assert.deepStrictEqual(isolation.settingSources, []);
          } else {
            assert.isUndefined(isolation.environment.GEMINI_HOME);
            assert.strictEqual(isolation.strictMcpConfig, true);
          }
        }
      }),
    ),
  );

  it.effect("authenticates /bot/mcp per bot, exposes 13 lean tools, and refuses deleted bots", () =>
    withServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const sessions = yield* BotSessionService.BotSessionService;
        const memory = yield* BotMemoryService.BotMemoryService;
        const connections = yield* BotMcpConnectionsService.BotMcpConnectionsService;
        const bot = (yield* registry.createBot({ name: "McpBot" })).bot;
        const runtime = makeBotSystemMcpRuntime({ memory, sessions, registry, connections });
        const masterSecret = "a".repeat(64);
        const token = mintBotMcpToken(masterSecret, bot.id);

        const listReply = yield* handleBotMcpRequest({
          masterSecret,
          authorization: `Bearer ${token}`,
          knownBotIds: [bot.id],
          body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
          runtime,
          connections,
        });
        assert.strictEqual(listReply.status, 200);
        const tools = (listReply.body as { result: { tools: Array<{ name: string }> } }).result
          .tools;
        assert.strictEqual(tools.length, 13);
        assert.include(
          tools.map((tool) => tool.name),
          "bot_service_search",
        );
        assert.include(
          tools.map((tool) => tool.name),
          "bot_decision",
        );

        const saveReply = yield* handleBotMcpRequest({
          masterSecret,
          authorization: `Bearer ${token}`,
          knownBotIds: [bot.id],
          body: {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "bot_memory_save",
              arguments: {
                text: "Deployments target Adelaide timezone",
                kind: "profile",
                scope: "bot",
              },
            },
          },
          runtime,
          connections,
        });
        assert.strictEqual(saveReply.status, 200);
        const listed = yield* memory.listFacts({ botId: bot.id });
        assert.strictEqual(listed.facts.length, 1);

        const refusedReply = yield* handleBotMcpRequest({
          masterSecret,
          authorization: `Bearer ${token}`,
          knownBotIds: [],
          body: { jsonrpc: "2.0", id: 3, method: "tools/list" },
          runtime,
          connections,
        });
        assert.strictEqual(refusedReply.status, 401);
      }),
    ),
  );

  it.effect("runs cockpit state, decisions, triggers, and workers through the MCP runtime", () =>
    withServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const sessions = yield* BotSessionService.BotSessionService;
        const cockpit = yield* BotCockpitService.BotCockpitService;
        const decisions = yield* BotDecisionService.BotDecisionService;
        const loops = yield* BotLoopService.BotLoopService;
        const memory = yield* BotMemoryService.BotMemoryService;
        const connections = yield* BotMcpConnectionsService.BotMcpConnectionsService;
        const bot = (yield* registry.createBot({ name: "CockpitBot" })).bot;
        const runtime = makeBotSystemMcpRuntime({
          memory,
          sessions,
          registry,
          connections,
          cockpit,
          decisions,
          loops,
        });
        const masterSecret = "b".repeat(64);
        const token = mintBotMcpToken(masterSecret, bot.id);
        const call = (id: number, name: string, args: Record<string, unknown>) =>
          handleBotMcpRequest({
            masterSecret,
            authorization: `Bearer ${token}`,
            knownBotIds: [bot.id],
            body: {
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name, arguments: args },
            },
            runtime,
            connections,
          });

        const stateReply = yield* call(1, "bot_state", {
          action: "set",
          key: "focus",
          valueJson: '{"task":"wave2"}',
        });
        assert.strictEqual(stateReply.status, 200);
        const entries = yield* cockpit.listState({ botId: bot.id });
        assert.strictEqual(entries.entries.length, 1);
        assert.strictEqual(entries.entries[0]?.updatedBy, "bot");
        const snapshot = yield* cockpit.readAppSnapshot({
          botId: bot.id,
          workspacePath: bot.workspacePath,
        });
        assert.strictEqual(snapshot.hasApp, false);
        assert.strictEqual(snapshot.state.length, 1);

        const decisionReply = yield* call(2, "bot_decision", {
          action: "propose",
          actionClass: "launch_thread",
          title: "Run the migration",
          proposedActionJson: '{"thread":"x"}',
          risk: "low",
        });
        assert.strictEqual(decisionReply.status, 200);
        const pending = yield* decisions.listDecisions({ botId: bot.id, state: "pending" });
        assert.strictEqual(pending.decisions.length, 1);
        const unreadBot = yield* registry.getBot(bot.id);
        assert.strictEqual(unreadBot.unread, true);

        const resolved = yield* decisions.resolveDecision({
          decisionId: pending.decisions[0]!.id,
          resolution: "approve",
        });
        assert.strictEqual(resolved.decision.state, "approved");

        const policy = yield* decisions.setAutonomyPolicy({ botId: bot.id, level: "co-pilot" });
        assert.strictEqual(policy.level, "co-pilot");

        const triggerReply = yield* call(3, "bot_trigger", {
          action: "create",
          name: "hourly",
          kind: "interval",
          prompt: "check in",
          everyMinutes: 60,
        });
        assert.strictEqual(triggerReply.status, 200);
        const triggers = yield* loops.listTriggers({ botId: bot.id });
        assert.strictEqual(triggers.triggers.length, 1);
        assert.strictEqual(triggers.triggers[0]?.kind, "interval");

        const workerReply = yield* call(4, "bot_worker_track", {
          action: "track",
          workerThreadId: "thread:worker-1",
          purpose: "build the thing",
        });
        assert.strictEqual(workerReply.status, 200);
        const workers = yield* loops.listTrackedWorkers({ botId: bot.id });
        assert.strictEqual(workers.length, 1);
        assert.strictEqual(workers[0]?.state, "running");
      }),
    ),
  );

  it("assigns bot RPC methods to the intended client and server scopes", () => {
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.botsCreate],
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.memoryCreate],
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.connectionsAdd],
      AuthProvidersManageScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.connectionsRefresh],
      AuthProvidersManageScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.signInStart],
      AuthProvidersManageScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.botsList),
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.botsCreate),
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.connectionsAdd),
      AuthProvidersManageScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.connectionsRefresh),
      AuthProvidersManageScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.signInList],
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.signInList),
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.cockpitRead],
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.stateSet],
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.autonomySetPolicy],
      AuthSettingsWriteScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.triggersRunNow],
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.decisionsList),
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.decisionsResolve),
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.autonomySetPolicy),
      AuthSettingsWriteScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.loopRunsList),
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.usageRecord],
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.usageList],
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[BOT_PLATFORM_WS_METHODS.usageSummary],
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.usageRecord),
      AuthOrchestrationOperateScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.usageList),
      AuthOrchestrationReadScope,
    );
    assert.strictEqual(
      requiredScopeForRpcMethod(BOT_PLATFORM_WS_METHODS.usageSummary),
      AuthOrchestrationReadScope,
    );
  });

  it.effect("records usage events end-to-end with scrubbed payloads and a NDJSON mirror", () =>
    withServerServices(
      Effect.gen(function* () {
        const botPlatform = yield* BotPlatformServer;
        const fileSystem = yield* FileSystem.FileSystem;
        const created = yield* botPlatform.botsCreate({ name: "Telemetry" });
        // Server-side lifecycle instrumentation lands automatically.
        const auto = yield* botPlatform.usageList({ botId: created.bot.id });
        assert.strictEqual(auto.events.length, 1);
        assert.strictEqual(auto.events[0]?.eventType, "bot.created");
        assert.strictEqual(auto.events[0]?.surface, "server");

        const recorded = yield* botPlatform.usageRecord({
          events: [
            {
              surface: "web",
              category: "ui",
              eventType: "ui.cockpit_toggled",
              botId: created.bot.id,
              outcome: "ok",
              durationMs: 5,
            },
            {
              surface: "desktop",
              category: "cockpit",
              eventType: "cockpit.opened",
              payload: { token: "never-stored", note: "hello" },
            },
          ],
        });
        assert.strictEqual(recorded.recorded, 2);

        const uiEvents = yield* botPlatform.usageList({ category: "ui" });
        assert.strictEqual(uiEvents.events.length, 1);
        const cockpitEvents = yield* botPlatform.usageList({ surface: "desktop" });
        assert.strictEqual(cockpitEvents.events[0]?.payloadJson.includes("never-stored"), false);
        assert.strictEqual(cockpitEvents.events[0]?.payloadJson.includes("[redacted]"), true);

        const summary = yield* botPlatform.usageSummary({});
        assert.strictEqual(summary.totalEvents, 3);
        assert.strictEqual(summary.avgDurationMs, 5);
        assert.strictEqual(
          summary.byEventType.some((entry) => entry.key === "bot.created" && entry.count === 1),
          true,
        );
        assert.strictEqual(summary.jsonlPath !== null, true);

        const raw = yield* fileSystem.readFileString(summary.jsonlPath ?? "");
        assert.strictEqual(raw.trim().split("\n").length, 3);
        assert.strictEqual(raw.includes("never-stored"), false);
      }),
    ),
  );

  it("carries over active thread model, falls back when saved engine is disabled, and excludes Codex", () => {
    const provider = (
      instanceId: string,
      driver: ServerProvider["driver"],
      enabled: boolean,
      modelSlug: string,
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver,
      displayName: instanceId === "claudeAgent" ? "Claude Code" : instanceId,
      enabled,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-06T00:00:00.000Z",
      models: [{ slug: modelSlug, name: modelSlug, isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    });

    const snapshots = [
      provider("codex", ProviderDriverKind.make("codex"), true, "gpt-5.4"),
      provider("claudeAgent", ProviderDriverKind.make("claudeAgent"), false, "claude-opus-5-5"),
      provider("pi", ProviderDriverKind.make("pi"), true, "hpc-deepseek/deepseek-v4.1-flash"),
    ];

    const autoSelected = resolveBotSessionModelSelection(null, snapshots);
    assert.isTrue(autoSelected.ok);
    if (autoSelected.ok) {
      assert.strictEqual(autoSelected.modelSelection.instanceId, "pi");
      assert.strictEqual(autoSelected.modelSelection.model, "hpc-deepseek/deepseek-v4.1-flash");
    }

    const fromActiveThread = resolveBotSessionModelSelection(
      { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" },
      snapshots,
      {
        instanceId: ProviderInstanceId.make("pi"),
        model: "hpc/qwen4-35b-a3b",
        options: [{ id: "thinking", value: "low" }],
      },
    );
    assert.isTrue(fromActiveThread.ok);
    if (fromActiveThread.ok) {
      assert.strictEqual(fromActiveThread.modelSelection.instanceId, "pi");
      assert.strictEqual(fromActiveThread.modelSelection.model, "hpc/qwen4-35b-a3b");
      assert.deepStrictEqual(fromActiveThread.modelSelection.options, [
        { id: "thinking", value: "low" },
      ]);
    }

    const fallbackFromDisabled = resolveBotSessionModelSelection(
      { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" },
      snapshots,
    );
    assert.isTrue(fallbackFromDisabled.ok);
    if (fallbackFromDisabled.ok) {
      assert.strictEqual(fallbackFromDisabled.modelSelection.instanceId, "pi");
      assert.strictEqual(
        fallbackFromDisabled.modelSelection.model,
        "hpc-deepseek/deepseek-v4.1-flash",
      );
    }

    const onlyCodexEnabled = resolveBotSessionModelSelection(
      { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" },
      [
        provider("codex", ProviderDriverKind.make("codex"), true, "gpt-5.4"),
        provider("claudeAgent", ProviderDriverKind.make("claudeAgent"), false, "claude-opus-5-5"),
      ],
    );
    assert.isFalse(onlyCodexEnabled.ok);
  });

  it("accepts explicit local ACP harnesses without auto-falling back to them, and rejects Codex", () => {
    const provider = (
      instanceId: string,
      driver: ServerProvider["driver"],
      enabled: boolean,
      modelSlug: string,
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver,
      displayName: instanceId,
      enabled,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-06T00:00:00.000Z",
      models: [{ slug: modelSlug, name: modelSlug, isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    });

    const acpOnly = resolveBotSessionModelSelection(null, [
      provider("acpRegistry", ProviderDriverKind.make("acpRegistry"), true, "local-operator"),
    ]);
    assert.isFalse(acpOnly.ok);

    const allEnabled = resolveBotSessionModelSelection(null, [
      provider("acpRegistry", ProviderDriverKind.make("acpRegistry"), true, "local-operator"),
      provider("pi", ProviderDriverKind.make("pi"), true, "hpc/qwen4-35b-a3b"),
      provider("antigravity", ProviderDriverKind.make("antigravity"), true, "neon-pro"),
      provider("claudeAgent", ProviderDriverKind.make("claudeAgent"), true, "claude-opus-5-5"),
    ]);
    assert.isTrue(allEnabled.ok);
    if (allEnabled.ok) {
      assert.strictEqual(allEnabled.modelSelection.instanceId, "claudeAgent");
    }

    const noClaude = resolveBotSessionModelSelection(null, [
      provider("acpRegistry", ProviderDriverKind.make("acpRegistry"), true, "local-operator"),
      provider("pi", ProviderDriverKind.make("pi"), true, "hpc/qwen4-35b-a3b"),
      provider("antigravity", ProviderDriverKind.make("antigravity"), true, "neon-pro"),
    ]);
    assert.isTrue(noClaude.ok);
    if (noClaude.ok) {
      assert.strictEqual(noClaude.modelSelection.instanceId, "antigravity");
    }

    const piAndAcp = resolveBotSessionModelSelection(null, [
      provider("acpRegistry", ProviderDriverKind.make("acpRegistry"), true, "local-operator"),
      provider("pi", ProviderDriverKind.make("pi"), true, "hpc/qwen4-35b-a3b"),
    ]);
    assert.isTrue(piAndAcp.ok);
    if (piAndAcp.ok) {
      assert.strictEqual(piAndAcp.modelSelection.instanceId, "pi");
    }

    const preferredAcp = resolveBotSessionModelSelection(
      { instanceId: ProviderInstanceId.make("acpRegistry"), model: "local-operator" },
      [provider("acpRegistry", ProviderDriverKind.make("acpRegistry"), true, "local-operator")],
    );
    assert.isTrue(preferredAcp.ok);

    const preferredCodex = resolveBotSessionModelSelection(
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      [provider("codex", ProviderDriverKind.make("codex"), true, "gpt-5.4")],
    );
    assert.isFalse(preferredCodex.ok);
  });

  it.effect("wires worker milestones and manual trigger runs through the live platform", () =>
    withServerServices(
      Effect.gen(function* () {
        const server = yield* BotPlatformServer;
        const hooks = yield* BotPlatformHooks;
        const registry = yield* BotRegistryService.BotRegistryService;
        const loops = yield* BotLoopService.BotLoopService;
        const sessions = yield* BotSessionService.BotSessionService;
        const bot = (yield* registry.createBot({ name: "Wired" })).bot;

        const trigger = yield* loops.createTrigger({
          botId: bot.id,
          name: "pulse",
          kind: "interval",
          prompt: "check in",
          everyMinutes: 30,
        });
        const first = yield* server.triggersRunNow({ botId: bot.id, triggerId: trigger.id });
        assert.strictEqual(first.run.status, "started");
        assert.strictEqual(first.run.triggerId, trigger.id);
        assert.isNotNull(
          (yield* loops.listTriggers({ botId: bot.id })).triggers[0]?.lastTriggeredAt,
        );
        const second = yield* server.triggersRunNow({ botId: bot.id, triggerId: trigger.id });
        assert.strictEqual(second.run.status, "skipped_cooldown");
        const wrongBot = yield* Effect.flip(
          server.triggersRunNow({ botId: "bot-other" as BotId, triggerId: trigger.id }),
        );
        assert.strictEqual(wrongBot._tag, "BotPlatformError");

        const workerThreadId = ThreadId.make("thread:worker-wired");
        yield* loops.trackWorkerThread({
          botId: bot.id,
          workerThreadId,
          purpose: "wire the loop",
        });
        yield* hooks.recordWorkerThreadMilestone({
          threadId: workerThreadId,
          state: "waiting_approval",
          summary: "needs a deploy approval",
        });
        const waitingWorker = (yield* loops.listTrackedWorkers({ botId: bot.id }))[0];
        assert.strictEqual(waitingWorker?.state, "waiting_approval");
        assert.strictEqual(waitingWorker?.lastSummary, "needs a deploy approval");
        assert.strictEqual((yield* registry.getBot(bot.id)).unread, true);

        yield* registry.setUnread({ botId: bot.id, unread: false });
        yield* hooks.recordWorkerThreadMilestone({
          threadId: workerThreadId,
          state: "completed",
          summary: "shipped",
        });
        const completedWorker = (yield* loops.listTrackedWorkers({ botId: bot.id }))[0];
        assert.strictEqual(completedWorker?.state, "completed");
        assert.strictEqual((yield* registry.getBot(bot.id)).unread, false);

        yield* loops.trackWorkerThread({
          botId: bot.id,
          workerThreadId,
          purpose: "wire the loop again",
        });
        yield* hooks.recordWorkerThreadMilestone({
          threadId: workerThreadId,
          state: "failed",
          summary: "deploy exploded",
        });
        assert.strictEqual((yield* registry.getBot(bot.id)).unread, true);
        assert.strictEqual(
          (yield* loops.listTrackedWorkers({ botId: bot.id }))[0]?.state,
          "failed",
        );

        const sessionThreadId = ThreadId.make("thread:bot-session-wired");
        yield* sessions.startNewSession({
          botId: bot.id,
          threadId: sessionThreadId,
          title: "Main",
        });
        yield* loops.trackWorkerThread({
          botId: bot.id,
          workerThreadId: sessionThreadId,
          purpose: "accidental self track",
        });
        yield* registry.setUnread({ botId: bot.id, unread: false });
        yield* hooks.recordWorkerThreadMilestone({
          threadId: sessionThreadId,
          state: "failed",
          summary: "must be ignored",
        });
        const selfTracked = (yield* loops.listTrackedWorkers({ botId: bot.id })).find(
          (worker) => worker.workerThreadId === sessionThreadId,
        );
        assert.strictEqual(selfTracked?.state, "running");
        assert.strictEqual((yield* registry.getBot(bot.id)).unread, false);
      }),
    ),
  );
});
