import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  BotId,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_BOT_OWNER_GATEWAY } from "@t3tools/contracts/bots";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BotGateway from "../bots/BotGateway.ts";
import { botCredentialName } from "../bots/BotSecretRequests.ts";
import * as BotSecretUse from "../bots/BotSecretUse.ts";
import * as BotThreads from "../bots/BotThreads.ts";
import { botToolAllowed, mcpToolName, T3_MCP_SERVER_NAME } from "../bots/toolPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { encodeWakeProof, TEAM_RELAY_BOT_CHANNEL } from "../teamRelay/wakeProof.ts";
import { KIND, signEvent } from "../teamRelay/nostr.ts";
import * as WorktreeRestore from "../workspace/restoreMissingWorktree.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as ProviderTurnStartFixtures from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const capabilities = new Map<ProviderInstanceId, OrchestrationV2ProviderCapabilities>([
  [claude, ClaudeProviderCapabilities],
  [codex, CodexProviderCapabilities],
]);

const GATEWAY_JSON = JSON.stringify({
  name: "ops",
  mcpUrl: "https://gateway.example.test/mcp",
  tokenUrl: "https://gateway.example.test/oauth/token",
  clientId: "bot-client",
  subjectTokenType: "urn:example:asker-email",
  extraParams: [],
  ownerEmail: "owner@example.test",
});

const TOOL_POLICY_JSON = JSON.stringify({
  mcpServers: ["sheets", "ops"],
  allow: ["Read", "Write", "mcp__sheets__*", "mcp__ops__*"],
  deny: [],
  ownerGateway: DEFAULT_BOT_OWNER_GATEWAY,
});

const stubSession = (
  instanceId: ProviderInstanceId,
  providerSessionId: ProviderSessionId,
  now: DateTime.Utc,
): ProviderAdapter.ProviderAdapterSessionRuntime => {
  const driver = ProviderDriverKind.make(instanceId === claude ? "claudeAgent" : "codex");
  return {
    instanceId,
    driver,
    providerSessionId,
    providerSession: {
      id: providerSessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: "model",
      capabilities: capabilities.get(instanceId)!,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
    events: Stream.empty,
    ensureThread: (input) =>
      Effect.succeed({
        ...input.existingProviderThread!,
        nativeThreadRef: { driver, nativeId: `native:${input.threadId}`, strength: "strong" },
        status: "active",
      }),
    resumeThread: (input) => Effect.succeed(input.providerThread),
    startTurn: () => Effect.die("unused"),
    steerTurn: () => Effect.die("unused"),
    interruptTurn: () => Effect.void,
    respondToRuntimeRequest: () => Effect.void,
    readThreadSnapshot: () => Effect.die("unused"),
    rollbackThread: () => Effect.die("unused"),
    forkThread: () => Effect.die("unused"),
  };
};

const seedStartingRun = Effect.fn("seedStartingRun")(function* (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly parentThreadId?: ThreadId;
}) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const driver = ProviderDriverKind.make(input.instanceId === claude ? "claudeAgent" : "codex");
  const modelSelection = { instanceId: input.instanceId, model: "model" };
  const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
  const rootNodeId = NodeId.make(`node:${input.runId}`);
  const providerThreadId = ProviderThreadId.make(`pthread:${input.threadId}`);
  const scopeId = CheckpointScopeId.make(`scope:${input.runId}`);
  const thread: OrchestrationV2AppThread = {
    id: input.threadId,
    projectId: input.projectId,
    title: String(input.threadId),
    providerInstanceId: input.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThreadId,
    lineage:
      input.parentThreadId === undefined
        ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
        : {
            parentThreadId: input.parentThreadId,
            relationshipToParent: "subagent",
            rootThreadId: input.parentThreadId,
          },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "server",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* store.apply({
    id: EventId.make(`ev:thread:${input.threadId}`),
    type: "thread.created",
    threadId: input.threadId,
    occurredAt: now,
    payload: thread,
  });
  yield* store.apply({
    id: EventId.make(`ev:pthread:${input.threadId}`),
    type: "provider-thread.updated",
    threadId: input.threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId: input.instanceId,
      providerSessionId: ProviderSessionId.make(`session:${input.threadId}`),
      appThreadId: input.threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* store.apply({
    id: EventId.make(`ev:msg:${input.messageId}`),
    type: "message.updated",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: input.messageId,
      threadId: input.threadId,
      runId: input.runId,
      nodeId: null,
      role: "user",
      text: "Run assigned task",
      attachments: [],
      streaming: false,
      createdBy: input.parentThreadId === undefined ? "user" : "agent",
      creationSource: input.parentThreadId === undefined ? "web" : "mcp",
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* store.apply({
    id: EventId.make(`ev:scope:${input.runId}`),
    type: "checkpoint-scope.created",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: scopeId,
      threadId: input.threadId,
      runId: input.runId,
      nodeId: rootNodeId,
      parentScopeId: null,
      providerThreadId,
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo",
      createdAt: now,
    },
  });
  yield* store.apply({
    id: EventId.make(`ev:node:${input.runId}`),
    type: "node.updated",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: rootNodeId,
      threadId: input.threadId,
      runId: input.runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: "pending",
      countsForRun: true,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: scopeId,
      startedAt: null,
      completedAt: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`ev:attempt:${input.runId}`),
    type: "run-attempt.updated",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: attemptId,
      runId: input.runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: input.instanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: "pending",
      startedAt: null,
      completedAt: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`ev:run:${input.runId}`),
    type: "run.created",
    threadId: input.threadId,
    runId: input.runId,
    nodeId: rootNodeId,
    driver,
    providerInstanceId: input.instanceId,
    occurredAt: now,
    payload: {
      id: input.runId,
      threadId: input.threadId,
      ordinal: 1,
      providerInstanceId: input.instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: input.messageId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "starting",
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
});

const seedFollowUpRun = Effect.fn("seedFollowUpRun")(function* (input: {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly messageId: MessageId;
  readonly createdBy: OrchestrationV2ConversationMessage["createdBy"];
  readonly creationSource: OrchestrationV2ConversationMessage["creationSource"];
  readonly notification?: OrchestrationV2ConversationMessage["notification"];
  readonly delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"];
  readonly usageLimitContinuationOfRunId?: RunId;
}) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const driver = ProviderDriverKind.make(input.instanceId === claude ? "claudeAgent" : "codex");
  const modelSelection = { instanceId: input.instanceId, model: "model" };
  const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
  const rootNodeId = NodeId.make(`node:${input.runId}`);
  const providerThreadId = ProviderThreadId.make(`pthread:${input.threadId}`);
  const scopeId = CheckpointScopeId.make(`scope:${input.runId}`);
  yield* store.apply({
    id: EventId.make(`ev:msg:${input.messageId}`),
    type: "message.updated",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: input.messageId,
      threadId: input.threadId,
      runId: input.runId,
      nodeId: null,
      role: "user",
      text: "Follow-up",
      attachments: [],
      streaming: false,
      createdBy: input.createdBy,
      creationSource: input.creationSource,
      ...(input.notification === undefined ? {} : { notification: input.notification }),
      ...(input.delegatedCompletion === undefined
        ? {}
        : { delegatedCompletion: input.delegatedCompletion }),
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* store.apply({
    id: EventId.make(`ev:scope:${input.runId}`),
    type: "checkpoint-scope.created",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: scopeId,
      threadId: input.threadId,
      runId: input.runId,
      nodeId: rootNodeId,
      parentScopeId: null,
      providerThreadId,
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo",
      createdAt: now,
    },
  });
  yield* store.apply({
    id: EventId.make(`ev:node:${input.runId}`),
    type: "node.updated",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: rootNodeId,
      threadId: input.threadId,
      runId: input.runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: "pending",
      countsForRun: true,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: scopeId,
      startedAt: null,
      completedAt: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`ev:attempt:${input.runId}`),
    type: "run-attempt.updated",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: attemptId,
      runId: input.runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: input.instanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: "pending",
      startedAt: null,
      completedAt: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`ev:run:${input.runId}`),
    type: "run.created",
    threadId: input.threadId,
    runId: input.runId,
    nodeId: rootNodeId,
    driver,
    providerInstanceId: input.instanceId,
    occurredAt: now,
    payload: {
      id: input.runId,
      threadId: input.threadId,
      ordinal: input.ordinal,
      providerInstanceId: input.instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: input.messageId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "starting",
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...(input.usageLimitContinuationOfRunId === undefined
        ? {}
        : { usageLimitContinuationOfRunId: input.usageLimitContinuationOfRunId }),
    },
  });
});

it.effect(
  "never mints or attaches a bot gateway token for delegated bot helpers (fenced or unfenced) while preserving authenticated owner turns and non-bot subagents",
  () =>
    Effect.gen(function* () {
      const tokenRequests: Array<{ readonly subjectToken: string | null }> = [];
      let issuedTokens = 0;
      const openedPolicies = new Map<ThreadId, ProviderAdapter.ProviderAdapterRuntimePolicy>();
      const secrets = new Map<string, Uint8Array>();

      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.tryPromise({
            try: async () => {
              const text =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "";
              const form = new URLSearchParams(text);
              tokenRequests.push({ subjectToken: form.get("subject_token") });
              issuedTokens += 1;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  access_token: `owner-token-${issuedTokens}`,
                  token_type: "Bearer",
                  expires_in: 900,
                }),
              );
            },
            catch: (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, cause }),
              }),
          }),
        ),
      );

      const secretStoreLayer = Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: (name) => Effect.sync(() => Option.fromNullishOr(secrets.get(name))),
          set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
          create: (name, value) => Effect.sync(() => void secrets.set(name, value)),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const existing = secrets.get(name);
              if (existing !== undefined) return existing;
              const created = new Uint8Array(bytes);
              secrets.set(name, created);
              return created;
            }),
          remove: (name) => Effect.sync(() => void secrets.delete(name)),
        }),
      );

      const adaptersLayer = Layer.succeed(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
          get: (instanceId) =>
            Effect.succeed({
              getCapabilities: () => Effect.succeed(capabilities.get(instanceId)!),
            } as never),
          list: () => Effect.succeed([]),
        }),
      );

      const baseRuntimePolicyLayer = Layer.succeed(
        RuntimePolicy.RuntimePolicyV2,
        RuntimePolicy.RuntimePolicyV2.of({
          resolve: ({ thread }) =>
            Effect.succeed(
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                runtimeMode: thread.runtimeMode,
                interactionMode: "default",
                cwd: "/repo",
              }),
            ),
        }),
      );

      const dbLayer = SqlitePersistence.layerMemory;
      const storesLayer = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
        Layer.provide(NodeCrypto.layerDigest),
      );
      const eventSinkLayer = EventSink.layer.pipe(Layer.provide(storesLayer));
      const botThreadsLayer = BotThreads.layer.pipe(Layer.provide(storesLayer));
      const mcpSessionsLayer = McpProviderSessions.layer;
      const botGatewayLayer = BotGateway.layer.pipe(
        Layer.provide(
          Layer.mergeAll(botThreadsLayer, mcpSessionsLayer, httpLayer, secretStoreLayer),
        ),
      );
      const serverSettingsLayer = ServerSettings.layerTest({
        mcpServers: {
          sheets: {
            enabled: true,
            transport: { type: "http", url: "https://sheets.example.test/mcp", headers: [] },
          },
          trusphere: {
            enabled: true,
            transport: { type: "http", url: "https://trusphere.example.test/mcp", headers: [] },
          },
        },
      });
      const runtimePolicyLayer = RuntimePolicy.layerEnforcingBotPolicy.pipe(
        Layer.provide(
          Layer.mergeAll(
            baseRuntimePolicyLayer,
            botThreadsLayer,
            adaptersLayer,
            serverSettingsLayer,
          ),
        ),
      );
      const sessionManagerLayer = Layer.effect(
        ProviderSessionManager.ProviderSessionManagerV2,
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          return ProviderSessionManager.ProviderSessionManagerV2.of({
            shutdown: Effect.void,
            checkCompatible: () => Effect.void,
            open: (input) =>
              Effect.gen(function* () {
                openedPolicies.set(input.threadId, input.runtimePolicy);
                yield* mcpSessions.set({
                  environmentId: EnvironmentId.make("env-test"),
                  threadId: input.threadId,
                  providerSessionId: String(input.providerSessionId),
                  providerInstanceId: input.modelSelection.instanceId,
                  endpoint: "http://127.0.0.1/mcp",
                  authorizationHeader: "Bearer t3-mcp",
                  browserToolsAvailable: false,
                  tools: { servers: [], disabledSkills: [], fingerprint: "initial" },
                });
                return stubSession(
                  input.modelSelection.instanceId,
                  input.providerSessionId,
                  yield* DateTime.now,
                );
              }),
            get: () => Effect.succeedNone,
            isLive: () => Effect.succeed(false),
            close: () => Effect.void,
            closeInstance: () => Effect.void,
            release: () => Effect.void,
            detach: () => Effect.void,
            releaseUnlessBusy: () => Effect.succeed(false),
            otherWorkingThreads: () => Effect.succeed([]),
            forgetLoadedProviderThread: () => Effect.void,
            holdForTurnStart: (_input, effect) => effect,
            subscribePromptSuggestion: () => Stream.empty,
          });
        }),
      ).pipe(Layer.provide(mcpSessionsLayer));

      const turnStartDeps = Layer.mergeAll(
        storesLayer,
        eventSinkLayer,
        botThreadsLayer,
        botGatewayLayer,
        mcpSessionsLayer,
        runtimePolicyLayer,
        sessionManagerLayer,
        IdAllocator.layer,
        TurnItemPositionStore.layer,
        ProjectStore.layer,
        ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
        // Real BackgroundCompactions, GitWorkflow, ProjectService, setup scripts and TaskFolders
        // over an isolated empty store: no project tracks folders or setup scripts here.
        ProviderTurnStartFixtures.layer,
        serverSettingsLayer,
        Layer.succeed(
          ProviderAuthService.ProviderAuthService,
          ProviderAuthService.ProviderAuthService.of({
            tryHandlePromptCommand: () => Effect.succeed({ handled: false }),
          } as never),
        ),
        Layer.succeed(
          RunExecutionService.RunExecutionServiceV2,
          RunExecutionService.RunExecutionServiceV2.of({
            forkBaseline: () => Effect.succeed(Effect.void),
            startRootRun: () => Effect.void,
          }),
        ),
        Layer.succeed(
          WorktreeRestore.ThreadWorktreeRestore,
          WorktreeRestore.ThreadWorktreeRestore.of({
            restore: () => Effect.void,
            restoreLeased: () => Effect.void,
            markSetupPending: () => Effect.void,
            pendingSetup: () => Effect.undefined,
            setupDone: () => Effect.void,
            runSetupOnce: (_path, run) => run,
          }),
        ),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-turn-start-" })),
      );

      const testLayer = ProviderTurnStartService.layer.pipe(
        Layer.provideMerge(turnStartDeps),
        Layer.provideMerge(
          DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        ),
        Layer.provideMerge(Layer.mergeAll(dbLayer, NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const turnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        const gateway = yield* BotGateway.BotGateway;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const botId = BotId.make("bot:sevro");
        yield* gateway.saveClientSecret(botId, "client-secret");
        yield* sql`
          INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
            runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json,
            gateway_json, enabled, created_at, updated_at)
          VALUES (${botId}, 'Sevro', 'personal', 'owner', 'Help the owner.', 1, '{}',
            'approval-required', 'project:brain', '{"type":"root"}', ${TOOL_POLICY_JSON}, '{}',
            ${GATEWAY_JSON}, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        `;

        const ownerThread = ThreadId.make("thread:bot:owner");
        const helperCodexThread = ThreadId.make("thread:bot:helper-codex");
        const helperClaudeThread = ThreadId.make("thread:bot:helper-claude");
        const plainSubagentThread = ThreadId.make("thread:plain:subagent");

        const ownerRun = RunId.make("run:owner");
        const ownerMsg = MessageId.make("msg:owner");
        const helperCodexRun = RunId.make("run:helper-codex");
        const helperCodexMsg = MessageId.make("msg:helper-codex");
        const helperClaudeRun = RunId.make("run:helper-claude");
        const helperClaudeMsg = MessageId.make("msg:helper-claude");
        const plainSubagentRun = RunId.make("run:plain-subagent");
        const plainSubagentMsg = MessageId.make("msg:plain-subagent");

        yield* sql`
          INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
          VALUES
            (${botId}, 't3', 'main', ${ownerThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', CURRENT_TIMESTAMP),
            (${botId}, 'delegate', ${helperCodexThread}, ${helperCodexThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', CURRENT_TIMESTAMP),
            (${botId}, 'delegate', ${helperClaudeThread}, ${helperClaudeThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', CURRENT_TIMESTAMP)
        `;
        yield* sql`
          INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
          VALUES
            (${helperCodexMsg}, ${botId}, ${helperCodexThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', CURRENT_TIMESTAMP),
            (${helperClaudeMsg}, ${botId}, ${helperClaudeThread},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', CURRENT_TIMESTAMP)
        `;

        const targetProject = ProjectId.make("project:app");
        yield* seedStartingRun({
          threadId: helperCodexThread,
          projectId: targetProject,
          instanceId: codex,
          runId: helperCodexRun,
          messageId: helperCodexMsg,
          parentThreadId: ownerThread,
        });
        yield* seedStartingRun({
          threadId: helperClaudeThread,
          projectId: targetProject,
          instanceId: claude,
          runId: helperClaudeRun,
          messageId: helperClaudeMsg,
          parentThreadId: ownerThread,
        });
        yield* seedStartingRun({
          threadId: plainSubagentThread,
          projectId: targetProject,
          instanceId: codex,
          runId: plainSubagentRun,
          messageId: plainSubagentMsg,
          parentThreadId: ThreadId.make("thread:plain:parent"),
        });
        yield* seedStartingRun({
          threadId: ownerThread,
          projectId: ProjectId.make("project:brain"),
          instanceId: codex,
          runId: ownerRun,
          messageId: ownerMsg,
        });

        // 1. Delegated bot helpers (both unfenced codex and fenced claude) never mint or attach gateway tokens.
        yield* turnStart.start({ threadId: helperCodexThread, runId: helperCodexRun });
        yield* turnStart.start({ threadId: helperClaudeThread, runId: helperClaudeRun });
        assert.deepStrictEqual(tokenRequests, []);
        for (const helperId of [helperCodexThread, helperClaudeThread]) {
          assert.isUndefined(yield* gateway.turnServer(helperId));
          const session = yield* mcpSessions.read(helperId);
          assert.deepStrictEqual(session?.tools?.servers ?? [], []);
          const policy = openedPolicies.get(helperId);
          assert.isDefined(policy?.bot);
          assert.isUndefined(policy?.bot?.gateway);
          assert.isUndefined(policy?.bot?.brainPath);
          assert.deepStrictEqual(policy?.bot?.toolPolicy.mcpServers, ["sheets"]);
          assert.isFalse(
            botToolAllowed(
              policy!.bot!.toolPolicy,
              mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_recall"),
            ),
          );
        }

        // 2. Control: ordinary non-bot subagent has no bot policy and mints nothing.
        yield* turnStart.start({ threadId: plainSubagentThread, runId: plainSubagentRun });
        assert.isUndefined(openedPolicies.get(plainSubagentThread)?.bot);
        assert.deepStrictEqual(tokenRequests, []);

        // 3. Regular authenticated owner turn on the top-level bot thread still mints and attaches its gateway token.
        yield* turnStart.start({ threadId: ownerThread, runId: ownerRun });
        assert.deepStrictEqual(tokenRequests, [{ subjectToken: "owner@example.test" }]);
        const ownerServer = yield* gateway.turnServer(ownerThread);
        assert.strictEqual(ownerServer?.name, "ops");
        const ownerSession = yield* mcpSessions.read(ownerThread);
        assert.deepStrictEqual(
          (ownerSession?.tools?.servers ?? []).map((server) => server.name),
          ["ops"],
        );
        assert.strictEqual(openedPolicies.get(ownerThread)?.bot?.gateway, "ops");
      }).pipe(Effect.provide(testLayer));
    }),
);

it.effect(
  "refuses stale queued verifiedOwnerDm turns before execution, deduplicates whoami per turn start, and centrally revalidates askerForMessage after account switch or sign-out",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const brainPath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-dm-brain-" });
        const tokenRequests: Array<{ readonly subjectToken: string | null }> = [];
        const openedPolicies = new Map<ThreadId, ProviderAdapter.ProviderAdapterRuntimePolicy>();
        const secrets = new Map<string, Uint8Array>();
        let whoamiCalls = 0;
        let relayMode: "match" | "mismatch" | "signed-out" | "blank-id" = "match";

        const teamRelayLayer = Layer.succeed(
          TeamRelay.TeamRelay,
          TeamRelay.TeamRelay.of({
            call: (method: string) => {
              assert.strictEqual(method, "teamrelay.whoami");
              whoamiCalls += 1;
              if (relayMode === "signed-out") {
                return Effect.fail(
                  new TeamRelayError({ reason: "refused", detail: "Unbound key", status: 403 }),
                );
              }
              return Effect.succeed({
                personId:
                  relayMode === "match"
                    ? "person-owner"
                    : relayMode === "mismatch"
                      ? "person-other"
                      : "  ",
                email: "owner@example.test",
                orgRole: "member",
                displayName: relayMode === "match" ? "Ari Owner" : "Sam Switched",
              });
            },
          } as never),
        );

        const httpLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.tryPromise({
              try: async () => {
                const text =
                  request.body._tag === "Uint8Array"
                    ? new TextDecoder().decode(request.body.body)
                    : "";
                const form = new URLSearchParams(text);
                tokenRequests.push({ subjectToken: form.get("subject_token") });
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    access_token: "dm-token",
                    token_type: "Bearer",
                    expires_in: 900,
                  }),
                );
              },
              catch: (cause) =>
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request, cause }),
                }),
            }),
          ),
        );

        const secretStoreLayer = Layer.succeed(
          ServerSecretStore.ServerSecretStore,
          ServerSecretStore.ServerSecretStore.of({
            get: (name) => Effect.sync(() => Option.fromNullishOr(secrets.get(name))),
            set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
            create: (name, value) => Effect.sync(() => void secrets.set(name, value)),
            getOrCreateRandom: (name, bytes) =>
              Effect.sync(() => {
                const existing = secrets.get(name);
                if (existing !== undefined) return existing;
                const created = new Uint8Array(bytes);
                secrets.set(name, created);
                return created;
              }),
            remove: (name) => Effect.sync(() => void secrets.delete(name)),
          }),
        );

        const adaptersLayer = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) =>
              Effect.succeed({
                getCapabilities: () => Effect.succeed(capabilities.get(instanceId)!),
              } as never),
            list: () => Effect.succeed([]),
          }),
        );

        const baseRuntimePolicyLayer = Layer.succeed(
          RuntimePolicy.RuntimePolicyV2,
          RuntimePolicy.RuntimePolicyV2.of({
            resolve: ({ thread }) =>
              Effect.succeed(
                ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                  runtimeMode: thread.runtimeMode,
                  interactionMode: "default",
                  cwd: brainPath,
                }),
              ),
          }),
        );

        const dbLayer = SqlitePersistence.layerMemory;
        const storesLayer = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
          Layer.provide(NodeCrypto.layerDigest),
        );
        const eventSinkLayer = EventSink.layer.pipe(Layer.provide(storesLayer));
        // Mirror server.ts: BotThreads is built without TeamRelay in its own layer, then bound by
        // RuntimePolicy and ProviderTurnStartService when they construct with TeamRelay.
        const botThreadsLayer = BotThreads.layer.pipe(Layer.provide(storesLayer));
        const mcpSessionsLayer = McpProviderSessions.layer;
        const botGatewayLayer = BotGateway.layer.pipe(
          Layer.provide(
            Layer.mergeAll(botThreadsLayer, mcpSessionsLayer, httpLayer, secretStoreLayer),
          ),
        );
        const serverSettingsLayer = ServerSettings.layerTest({
          mcpServers: {
            trusphere: {
              enabled: true,
              transport: { type: "http", url: "https://trusphere.example.test/mcp", headers: [] },
            },
          },
        });
        const runtimePolicyLayer = RuntimePolicy.layerEnforcingBotPolicy.pipe(
          Layer.provide(
            Layer.mergeAll(
              baseRuntimePolicyLayer,
              botThreadsLayer,
              adaptersLayer,
              serverSettingsLayer,
              teamRelayLayer,
            ),
          ),
        );
        const sessionManagerLayer = Layer.effect(
          ProviderSessionManager.ProviderSessionManagerV2,
          Effect.gen(function* () {
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            return ProviderSessionManager.ProviderSessionManagerV2.of({
              shutdown: Effect.void,
              checkCompatible: () => Effect.void,
              open: (input) =>
                Effect.gen(function* () {
                  openedPolicies.set(input.threadId, input.runtimePolicy);
                  yield* mcpSessions.set({
                    environmentId: EnvironmentId.make("env-test"),
                    threadId: input.threadId,
                    providerSessionId: String(input.providerSessionId),
                    providerInstanceId: input.modelSelection.instanceId,
                    endpoint: "http://127.0.0.1/mcp",
                    authorizationHeader: "Bearer t3-mcp",
                    browserToolsAvailable: false,
                    tools: { servers: [], disabledSkills: [], fingerprint: "initial" },
                  });
                  return stubSession(
                    input.modelSelection.instanceId,
                    input.providerSessionId,
                    yield* DateTime.now,
                  );
                }),
              get: () => Effect.succeedNone,
              isLive: () => Effect.succeed(false),
              close: () => Effect.void,
              closeInstance: () => Effect.void,
              release: () => Effect.void,
              detach: () => Effect.void,
              releaseUnlessBusy: () => Effect.succeed(false),
              otherWorkingThreads: () => Effect.succeed([]),
              forgetLoadedProviderThread: () => Effect.void,
              holdForTurnStart: (_input, effect) => effect,
              subscribePromptSuggestion: () => Stream.empty,
            });
          }),
        ).pipe(Layer.provide(mcpSessionsLayer));

        const botSecretUseLayer = BotSecretUse.layer.pipe(
          Layer.provide(Layer.mergeAll(secretStoreLayer, NodeCrypto.layer)),
        );
        const turnStartDeps = Layer.mergeAll(
          storesLayer,
          eventSinkLayer,
          botThreadsLayer,
          botGatewayLayer,
          botSecretUseLayer,
          mcpSessionsLayer,
          runtimePolicyLayer,
          sessionManagerLayer,
          teamRelayLayer,
          IdAllocator.layer,
          TurnItemPositionStore.layer,
          ProjectStore.layer,
          ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
          // Real BackgroundCompactions, GitWorkflow, ProjectService, setup scripts and TaskFolders
          // over an isolated empty store: no project tracks folders or setup scripts here.
          ProviderTurnStartFixtures.layer,
          serverSettingsLayer,
          Layer.succeed(
            ProviderAuthService.ProviderAuthService,
            ProviderAuthService.ProviderAuthService.of({
              tryHandlePromptCommand: () => Effect.succeed({ handled: false }),
            } as never),
          ),
          Layer.succeed(
            RunExecutionService.RunExecutionServiceV2,
            RunExecutionService.RunExecutionServiceV2.of({
              forkBaseline: () => Effect.succeed(Effect.void),
              startRootRun: () => Effect.void,
            }),
          ),
          Layer.succeed(
            WorktreeRestore.ThreadWorktreeRestore,
            WorktreeRestore.ThreadWorktreeRestore.of({
              restore: () => Effect.void,
              restoreLeased: () => Effect.void,
              markSetupPending: () => Effect.void,
              pendingSetup: () => Effect.undefined,
              setupDone: () => Effect.void,
              runSetupOnce: (_path, run) => run,
            }),
          ),
        ).pipe(
          Layer.provideMerge(ServerConfig.layerTest(brainPath, { prefix: "t3-owner-dm-start-" })),
        );

        const testLayer = ProviderTurnStartService.layer.pipe(
          Layer.provideMerge(turnStartDeps),
          Layer.provideMerge(
            DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
          ),
          Layer.provideMerge(Layer.mergeAll(dbLayer, NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const turnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
          const gateway = yield* BotGateway.BotGateway;
          const botThreads = yield* BotThreads.BotThreads;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const botId = BotId.make("bot:sevro");
          yield* gateway.saveClientSecret(botId, "client-secret");
          const workspaceStrategyJson = JSON.stringify({
            type: "existing_worktree",
            worktreePath: brainPath,
          });
          yield* sql`
            INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
              runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json,
              gateway_json, enabled, created_at, updated_at)
            VALUES (${botId}, 'Sevro', 'personal', 'owner', 'Help the owner.', 1, '{}',
              'approval-required', 'project:brain', ${workspaceStrategyJson}, ${TOOL_POLICY_JSON}, '{}',
              ${GATEWAY_JSON}, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          `;

          const dmAskerJson = JSON.stringify({
            channel: TEAM_RELAY_BOT_CHANNEL,
            id: "person-owner",
            verifiedOwnerDm: true,
            email: "owner@example.test",
            displayName: "Ari Owner",
          });
          const wakeProof = encodeWakeProof(
            signEvent(new Uint8Array(32).fill(7), {
              kind: KIND.chat,
              created_at: 1_700_000_000,
              tags: [["h", "dm-owner"]],
              content: "check inbox",
            }),
          );

          const liveDmThread = ThreadId.make("thread:bot:dm-live");
          const liveDmRun = RunId.make("run:dm-live");
          const liveDmMsg = MessageId.make("msg:dm-live");
          const staleDmThread = ThreadId.make("thread:bot:dm-stale");
          const staleDmRun = RunId.make("run:dm-stale");
          const staleDmMsg = MessageId.make("msg:dm-stale");
          const localOwnerThread = ThreadId.make("thread:bot:local-owner");
          const localOwnerRun = RunId.make("run:local-owner");
          const localOwnerMsg = MessageId.make("msg:local-owner");

          yield* sql`
            INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
            VALUES
              (${botId}, 'team-relay', 'dm-live', ${liveDmThread}, ${dmAskerJson}, CURRENT_TIMESTAMP),
              (${botId}, 'team-relay', 'dm-stale', ${staleDmThread}, ${dmAskerJson}, CURRENT_TIMESTAMP),
              (${botId}, 't3', 'main', ${localOwnerThread},
                '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', CURRENT_TIMESTAMP)
          `;
          yield* sql`
            INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
            VALUES
              (${liveDmMsg}, ${botId}, ${liveDmThread}, ${dmAskerJson}, ${wakeProof}, CURRENT_TIMESTAMP),
              (${staleDmMsg}, ${botId}, ${staleDmThread}, ${dmAskerJson}, ${wakeProof}, CURRENT_TIMESTAMP)
          `;

          // The owner saved a token for this bot through its secret card.
          const token = "ghp_turn_start_value_that_must_never_leak_0123";
          yield* sql`
            INSERT INTO bot_secret_request (request_id, bot_id, actor_person_id, key_name,
              service_title, approved_host, single_use, state, thread_id, created_at, expires_at,
              answered_at)
            VALUES ('bsr_turnstart', ${botId}, 'owner', 'GITHUB_SYNC_TOKEN', 'GitHub', 'github.com',
              1, 'fulfilled', NULL, '2026-12-15T00:00:00.000Z', '2026-12-15T00:30:00.000Z',
              '2026-12-15T00:01:00.000Z')
          `;
          secrets.set(
            botCredentialName(botId, "GITHUB_SYNC_TOKEN"),
            new TextEncoder().encode(
              JSON.stringify({
                keyName: "GITHUB_SYNC_TOKEN",
                approvedHost: "github.com",
                value: token,
                savedAt: "2026-12-15T00:01:00.000Z",
              }),
            ),
          );
          const secretUse = yield* BotSecretUse.BotSecretUse;

          yield* seedStartingRun({
            threadId: liveDmThread,
            projectId: ProjectId.make("project:brain"),
            instanceId: codex,
            runId: liveDmRun,
            messageId: liveDmMsg,
          });
          yield* seedStartingRun({
            threadId: staleDmThread,
            projectId: ProjectId.make("project:brain"),
            instanceId: codex,
            runId: staleDmRun,
            messageId: staleDmMsg,
          });
          yield* seedStartingRun({
            threadId: localOwnerThread,
            projectId: ProjectId.make("project:brain"),
            // Claude's adapter is the one that puts saved secrets in the process environment.
            instanceId: claude,
            runId: localOwnerRun,
            messageId: localOwnerMsg,
          });

          // 1. Live matching verifiedOwnerDm starts once and calls whoami only once across
          // RuntimePolicy, BotMemoryScope, and BotGateway.
          yield* turnStart.start({ threadId: liveDmThread, runId: liveDmRun });
          assert.strictEqual(whoamiCalls, 1);
          assert.isDefined(openedPolicies.get(liveDmThread)?.bot);
          assert.include(openedPolicies.get(liveDmThread)!.bot!.toolPolicy.mcpServers, "trusphere");
          assert.deepStrictEqual(tokenRequests, [{ subjectToken: "owner@example.test" }]);
          // Even the owner's verified DM over the relay gets no saved secret: only T3 Code's own.
          assert.isUndefined(openedPolicies.get(liveDmThread)!.bot!.secretsRevision);
          assert.lengthOf(yield* secretUse.turnSecrets(liveDmThread), 0);

          // Central revalidation via askerForMessage preserves verifiedOwnerDm while matching.
          const liveAsker = yield* botThreads.askerForMessage(liveDmThread, liveDmMsg);
          assert.isTrue(liveAsker.verifiedOwnerDm);
          assert.isTrue(BotThreads.canRunUnfenced("personal", liveAsker));
          assert.isTrue(BotThreads.mayChangeRoutines("personal", liveAsker));

          // 2. Account switch: queued stale verifiedOwnerDm is refused before execution (no session,
          // no gateway token) and central askerForMessage strips verifiedOwnerDm for sensitive tools.
          relayMode = "mismatch";
          yield* turnStart.start({ threadId: staleDmThread, runId: staleDmRun });
          assert.isUndefined(openedPolicies.get(staleDmThread));
          assert.deepStrictEqual(tokenRequests, [{ subjectToken: "owner@example.test" }]);
          const staleRun = yield* store.getRun(staleDmThread, staleDmRun);
          assert.strictEqual(staleRun?.status, "failed");
          const staleRecords = yield* store.getThreadRecords(staleDmThread, ["turnItems"]);
          const refusalItem = staleRecords.turnItems.find((item) => item.type === "error");
          assert.isDefined(refusalItem);
          if (refusalItem?.type === "error") {
            assert.include(refusalItem.failure.message, "Settings → Ping");
          }

          for (const failMode of ["mismatch", "signed-out", "blank-id"] as const) {
            relayMode = failMode;
            const revalidated = yield* botThreads.askerForMessage(liveDmThread, liveDmMsg);
            assert.isUndefined(revalidated.verifiedOwnerDm);
            assert.isFalse(BotThreads.canRunUnfenced("personal", revalidated));
            assert.isFalse(BotThreads.ownerStarted(revalidated));
            assert.isFalse(BotThreads.mayChangeRoutines("personal", revalidated));
            assert.isFalse(BotThreads.ownerGatewayTurn(revalidated));
          }

          // 3. Normal local owner turns keep working even when signed out of TruSphere.
          relayMode = "signed-out";
          const callsBeforeLocalAsker = whoamiCalls;
          const localAsker = yield* botThreads.askerForMessage(localOwnerThread, localOwnerMsg);
          assert.strictEqual(whoamiCalls, callsBeforeLocalAsker);
          assert.isTrue(BotThreads.canRunUnfenced("personal", localAsker));
          yield* turnStart.start({ threadId: localOwnerThread, runId: localOwnerRun });
          assert.isDefined(openedPolicies.get(localOwnerThread)?.bot);
          assert.include(
            openedPolicies.get(localOwnerThread)!.bot!.toolPolicy.mcpServers,
            "trusphere",
          );
          // The owner's own turn gets the token, by value only in what its process environment
          // reads, never in the policy the session opens with.
          assert.isDefined(openedPolicies.get(localOwnerThread)!.bot!.secretsRevision);
          assert.notInclude(JSON.stringify(openedPolicies.get(localOwnerThread)), token);
          assert.deepStrictEqual(
            (yield* secretUse.turnSecrets(localOwnerThread)).map((secret) => secret.value),
            [token],
          );
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "server follow-ups (background wake, helper result, usage-limit resume) keep the continued asker, proof, and gateway token",
  () =>
    Effect.gen(function* () {
      const tokenRequests: Array<{ readonly subjectToken: string | null }> = [];
      let issuedTokens = 0;
      const secrets = new Map<string, Uint8Array>();

      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.tryPromise({
            try: async () => {
              const text =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "";
              const form = new URLSearchParams(text);
              tokenRequests.push({ subjectToken: form.get("subject_token") });
              issuedTokens += 1;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  access_token: `follow-up-token-${issuedTokens}`,
                  token_type: "Bearer",
                  expires_in: 900,
                }),
              );
            },
            catch: (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, cause }),
              }),
          }),
        ),
      );

      const secretStoreLayer = Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: (name) => Effect.sync(() => Option.fromNullishOr(secrets.get(name))),
          set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
          create: (name, value) => Effect.sync(() => void secrets.set(name, value)),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const existing = secrets.get(name);
              if (existing !== undefined) return existing;
              const created = new Uint8Array(bytes);
              secrets.set(name, created);
              return created;
            }),
          remove: (name) => Effect.sync(() => void secrets.delete(name)),
        }),
      );

      const adaptersLayer = Layer.succeed(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
          get: (instanceId) =>
            Effect.succeed({
              getCapabilities: () => Effect.succeed(capabilities.get(instanceId)!),
            } as never),
          list: () => Effect.succeed([]),
        }),
      );

      const baseRuntimePolicyLayer = Layer.succeed(
        RuntimePolicy.RuntimePolicyV2,
        RuntimePolicy.RuntimePolicyV2.of({
          resolve: ({ thread }) =>
            Effect.succeed(
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                runtimeMode: thread.runtimeMode,
                interactionMode: "default",
                cwd: "/repo",
              }),
            ),
        }),
      );

      const dbLayer = SqlitePersistence.layerMemory;
      const storesLayer = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
        Layer.provide(NodeCrypto.layerDigest),
      );
      const eventSinkLayer = EventSink.layer.pipe(Layer.provide(storesLayer));
      const botThreadsLayer = BotThreads.layer.pipe(Layer.provide(storesLayer));
      const mcpSessionsLayer = McpProviderSessions.layer;
      const botGatewayLayer = BotGateway.layer.pipe(
        Layer.provide(
          Layer.mergeAll(botThreadsLayer, mcpSessionsLayer, httpLayer, secretStoreLayer),
        ),
      );
      const serverSettingsLayer = ServerSettings.layerTest({
        mcpServers: {
          sheets: {
            enabled: true,
            transport: { type: "http", url: "https://sheets.example.test/mcp", headers: [] },
          },
        },
      });
      const runtimePolicyLayer = RuntimePolicy.layerEnforcingBotPolicy.pipe(
        Layer.provide(
          Layer.mergeAll(
            baseRuntimePolicyLayer,
            botThreadsLayer,
            adaptersLayer,
            serverSettingsLayer,
          ),
        ),
      );
      const sessionManagerLayer = Layer.effect(
        ProviderSessionManager.ProviderSessionManagerV2,
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          return ProviderSessionManager.ProviderSessionManagerV2.of({
            shutdown: Effect.void,
            checkCompatible: () => Effect.void,
            open: (input) =>
              Effect.gen(function* () {
                yield* mcpSessions.set({
                  environmentId: EnvironmentId.make("env-test"),
                  threadId: input.threadId,
                  providerSessionId: String(input.providerSessionId),
                  providerInstanceId: input.modelSelection.instanceId,
                  endpoint: "http://127.0.0.1/mcp",
                  authorizationHeader: "Bearer t3-mcp",
                  browserToolsAvailable: false,
                  tools: { servers: [], disabledSkills: [], fingerprint: "initial" },
                });
                return stubSession(
                  input.modelSelection.instanceId,
                  input.providerSessionId,
                  yield* DateTime.now,
                );
              }),
            get: () => Effect.succeedNone,
            isLive: () => Effect.succeed(false),
            close: () => Effect.void,
            closeInstance: () => Effect.void,
            release: () => Effect.void,
            detach: () => Effect.void,
            releaseUnlessBusy: () => Effect.succeed(false),
            otherWorkingThreads: () => Effect.succeed([]),
            forgetLoadedProviderThread: () => Effect.void,
            holdForTurnStart: (_input, effect) => effect,
            subscribePromptSuggestion: () => Stream.empty,
          });
        }),
      ).pipe(Layer.provide(mcpSessionsLayer));

      const turnStartDeps = Layer.mergeAll(
        storesLayer,
        eventSinkLayer,
        botThreadsLayer,
        botGatewayLayer,
        mcpSessionsLayer,
        runtimePolicyLayer,
        sessionManagerLayer,
        IdAllocator.layer,
        TurnItemPositionStore.layer,
        ProjectStore.layer,
        ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
        ProviderTurnStartFixtures.layer,
        serverSettingsLayer,
        Layer.succeed(
          ProviderAuthService.ProviderAuthService,
          ProviderAuthService.ProviderAuthService.of({
            tryHandlePromptCommand: () => Effect.succeed({ handled: false }),
          } as never),
        ),
        Layer.succeed(
          RunExecutionService.RunExecutionServiceV2,
          RunExecutionService.RunExecutionServiceV2.of({
            forkBaseline: () => Effect.succeed(Effect.void),
            startRootRun: () => Effect.void,
          }),
        ),
        Layer.succeed(
          WorktreeRestore.ThreadWorktreeRestore,
          WorktreeRestore.ThreadWorktreeRestore.of({
            restore: () => Effect.void,
            restoreLeased: () => Effect.void,
            markSetupPending: () => Effect.void,
            pendingSetup: () => Effect.undefined,
            setupDone: () => Effect.void,
            runSetupOnce: (_path, run) => run,
          }),
        ),
      ).pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-follow-up-turn-start-" }),
        ),
      );

      const testLayer = ProviderTurnStartService.layer.pipe(
        Layer.provideMerge(turnStartDeps),
        Layer.provideMerge(
          DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        ),
        Layer.provideMerge(Layer.mergeAll(dbLayer, NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const turnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        const gateway = yield* BotGateway.BotGateway;
        const botThreads = yield* BotThreads.BotThreads;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const store = yield* ProjectionStore.ProjectionStoreV2;

        const personalBotId = BotId.make("bot:personal-follow-up");
        const teamBotId = BotId.make("bot:team-follow-up");
        yield* gateway.saveClientSecret(personalBotId, "client-secret-personal");
        yield* gateway.saveClientSecret(teamBotId, "client-secret-team");
        yield* sql`
          INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
            runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json,
            gateway_json, enabled, created_at, updated_at)
          VALUES
            (${personalBotId}, 'Sevro', 'personal', 'owner', 'Help.', 1, '{}',
              'approval-required', 'project:brain', '{"type":"root"}', ${TOOL_POLICY_JSON}, '{}',
              ${GATEWAY_JSON}, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
            (${teamBotId}, 'Ops', 'team', 'owner', 'Help team.', 1, '{}',
              'approval-required', 'project:brain', '{"type":"root"}', ${TOOL_POLICY_JSON}, '{}',
              ${GATEWAY_JSON}, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        `;

        const coworkerAsker = {
          channel: TEAM_RELAY_BOT_CHANNEL,
          id: "person-pat",
          email: "pat@example.test",
          displayName: "Pat Coworker",
        };
        const coworkerProof = encodeWakeProof(
          signEvent(new Uint8Array(32).fill(9), {
            kind: KIND.chat,
            created_at: 1_700_000_001,
            tags: [["h", "team-room"]],
            content: "check staging deploy",
          }),
        );
        const agentAsker = {
          channel: "agent",
          id: "thread:other-agent",
          displayName: "Another agent",
        };

        const ownerThread = ThreadId.make("thread:follow-up:owner");
        const scheduledThread = ThreadId.make("thread:follow-up:scheduled");
        const coworkerThread = ThreadId.make("thread:follow-up:coworker");
        const agentTaskThread = ThreadId.make("thread:follow-up:agent-task");

        const ownerParentRun = RunId.make("run:follow-up:owner:1");
        const ownerParentMsg = MessageId.make("msg:follow-up:owner:1");
        const scheduledParentRun = RunId.make("run:follow-up:scheduled:1");
        const scheduledParentMsg = MessageId.make("msg:follow-up:scheduled:1");
        const coworkerParentRun = RunId.make("run:follow-up:coworker:1");
        const coworkerParentMsg = MessageId.make("msg:follow-up:coworker:1");
        const agentParentRun = RunId.make("run:follow-up:agent:1");
        const agentParentMsg = MessageId.make("msg:follow-up:agent:1");

        yield* sql`
          INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
          VALUES
            (${personalBotId}, 't3', 'main', ${ownerThread},
              ${JSON.stringify(BotThreads.T3_OWNER_ASKER)}, CURRENT_TIMESTAMP),
            (${personalBotId}, 't3', 'scheduled-main', ${scheduledThread},
              ${JSON.stringify(BotThreads.T3_OWNER_ASKER)}, CURRENT_TIMESTAMP),
            (${teamBotId}, 'team-relay', 'team-room', ${coworkerThread},
              ${JSON.stringify(coworkerAsker)}, CURRENT_TIMESTAMP),
            (${personalBotId}, 't3', 'agent-main', ${agentTaskThread},
              ${JSON.stringify(BotThreads.T3_OWNER_ASKER)}, CURRENT_TIMESTAMP)
        `;
        yield* sql`
          INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
          VALUES
            (${ownerParentMsg}, ${personalBotId}, ${ownerThread},
              ${JSON.stringify(BotThreads.T3_OWNER_ASKER)}, NULL, CURRENT_TIMESTAMP),
            (${scheduledParentMsg}, ${personalBotId}, ${scheduledThread},
              ${JSON.stringify(BotThreads.AUTOMATED_OWNER_ASKER)}, NULL, CURRENT_TIMESTAMP),
            (${coworkerParentMsg}, ${teamBotId}, ${coworkerThread},
              ${JSON.stringify(coworkerAsker)}, ${coworkerProof}, CURRENT_TIMESTAMP),
            (${agentParentMsg}, ${personalBotId}, ${agentTaskThread},
              ${JSON.stringify(agentAsker)}, NULL, CURRENT_TIMESTAMP)
        `;

        yield* seedStartingRun({
          threadId: ownerThread,
          projectId: ProjectId.make("project:brain"),
          instanceId: codex,
          runId: ownerParentRun,
          messageId: ownerParentMsg,
        });
        yield* seedStartingRun({
          threadId: scheduledThread,
          projectId: ProjectId.make("project:brain"),
          instanceId: codex,
          runId: scheduledParentRun,
          messageId: scheduledParentMsg,
        });
        yield* seedStartingRun({
          threadId: coworkerThread,
          projectId: ProjectId.make("project:brain"),
          instanceId: claude,
          runId: coworkerParentRun,
          messageId: coworkerParentMsg,
        });
        yield* seedStartingRun({
          threadId: agentTaskThread,
          projectId: ProjectId.make("project:brain"),
          instanceId: claude,
          runId: agentParentRun,
          messageId: agentParentMsg,
        });

        const seedAllFollowUps = Effect.fn("seedAllFollowUps")(function* (input: {
          readonly tag: string;
          readonly threadId: ThreadId;
          readonly instanceId: ProviderInstanceId;
          readonly parentRunId: RunId;
        }) {
          const wakeRun = RunId.make(`run:follow-up:${input.tag}:wake`);
          const wakeMsg = MessageId.make(`msg:follow-up:${input.tag}:wake`);
          const helperRun = RunId.make(`run:follow-up:${input.tag}:helper`);
          const helperMsg = MessageId.make(`msg:follow-up:${input.tag}:helper`);
          const limitRun = RunId.make(`run:follow-up:${input.tag}:limit`);
          const limitMsg = MessageId.make(`msg:follow-up:${input.tag}:limit`);

          yield* seedFollowUpRun({
            threadId: input.threadId,
            instanceId: input.instanceId,
            runId: wakeRun,
            ordinal: 2,
            messageId: wakeMsg,
            createdBy: "agent",
            creationSource: "provider",
            notification: {
              source: { kind: "background_task" },
              sourceRunId: input.parentRunId,
              outcome: "updated",
              summary: "Background activity updated",
            },
          });
          yield* seedFollowUpRun({
            threadId: input.threadId,
            instanceId: input.instanceId,
            runId: helperRun,
            ordinal: 3,
            messageId: helperMsg,
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: input.parentRunId,
              generation: 1,
              taskIds: [NodeId.make(`node:helper:${input.tag}`)],
            },
          });
          yield* seedFollowUpRun({
            threadId: input.threadId,
            instanceId: input.instanceId,
            runId: limitRun,
            ordinal: 4,
            messageId: limitMsg,
            createdBy: "agent",
            creationSource: "server",
            usageLimitContinuationOfRunId: input.parentRunId,
          });
          return [
            { runId: wakeRun, messageId: wakeMsg },
            { runId: helperRun, messageId: helperMsg },
            { runId: limitRun, messageId: limitMsg },
          ] as const;
        });

        const ownerFollowUps = yield* seedAllFollowUps({
          tag: "owner",
          threadId: ownerThread,
          instanceId: codex,
          parentRunId: ownerParentRun,
        });
        const scheduledFollowUps = yield* seedAllFollowUps({
          tag: "scheduled",
          threadId: scheduledThread,
          instanceId: codex,
          parentRunId: scheduledParentRun,
        });
        const coworkerFollowUps = yield* seedAllFollowUps({
          tag: "coworker",
          threadId: coworkerThread,
          instanceId: claude,
          parentRunId: coworkerParentRun,
        });
        const agentFollowUps = yield* seedAllFollowUps({
          tag: "agent",
          threadId: agentTaskThread,
          instanceId: claude,
          parentRunId: agentParentRun,
        });

        // 1. Owner turn follow-ups on an unfenced provider (Codex): keep owner asker and gateway token.
        for (const item of ownerFollowUps) {
          const beforeTokens = tokenRequests.length;
          yield* turnStart.start({ threadId: ownerThread, runId: item.runId });
          assert.notStrictEqual((yield* store.getRun(ownerThread, item.runId))?.status, "failed");
          const asker = yield* botThreads.askerForMessage(ownerThread, item.messageId);
          assert.isTrue(BotThreads.ownerStarted(asker));
          assert.isUndefined(asker.automated);
          assert.strictEqual(tokenRequests.length, beforeTokens + 1);
          assert.strictEqual(tokenRequests.at(-1)?.subjectToken, "owner@example.test");
          const session = yield* mcpSessions.read(ownerThread);
          assert.isDefined(session?.tools?.servers.find((server) => server.name === "ops"));
        }

        // 2. Owner's scheduled task follow-ups on Codex: stay automated owner and keep gateway token.
        for (const item of scheduledFollowUps) {
          const beforeTokens = tokenRequests.length;
          yield* turnStart.start({ threadId: scheduledThread, runId: item.runId });
          assert.notStrictEqual(
            (yield* store.getRun(scheduledThread, item.runId))?.status,
            "failed",
          );
          const asker = yield* botThreads.askerForMessage(scheduledThread, item.messageId);
          assert.strictEqual(asker.automated, true);
          assert.strictEqual(asker.channel, BotThreads.T3_OWNER_ASKER.channel);
          assert.strictEqual(asker.id, BotThreads.T3_OWNER_ASKER.id);
          assert.strictEqual(tokenRequests.length, beforeTokens + 1);
          assert.strictEqual(tokenRequests.at(-1)?.subjectToken, "owner@example.test");
        }

        // 3. Coworker's question to a team bot: keep that person, their signed proof, and their gateway token.
        for (const item of coworkerFollowUps) {
          const beforeTokens = tokenRequests.length;
          yield* turnStart.start({ threadId: coworkerThread, runId: item.runId });
          assert.notStrictEqual(
            (yield* store.getRun(coworkerThread, item.runId))?.status,
            "failed",
          );
          const asker = yield* botThreads.askerForMessage(coworkerThread, item.messageId);
          assert.deepStrictEqual(asker, coworkerAsker);
          const proofRows = yield* sql<{ readonly wake_proof: string | null }>`
            SELECT wake_proof FROM bot_turn WHERE message_id = ${item.messageId}
          `;
          assert.strictEqual(proofRows[0]?.wake_proof, coworkerProof);
          assert.strictEqual(tokenRequests.length, beforeTokens + 1);
          assert.strictEqual(tokenRequests.at(-1)?.subjectToken, "pat@example.test");
        }

        // 4. Follow-ups of an agent-created task's run stay "Another agent" and never get a gateway token.
        for (const item of agentFollowUps) {
          const beforeTokens = tokenRequests.length;
          yield* turnStart.start({ threadId: agentTaskThread, runId: item.runId });
          const asker = yield* botThreads.askerForMessage(agentTaskThread, item.messageId);
          assert.strictEqual(asker.channel, "agent");
          assert.strictEqual(asker.displayName, "Another agent");
          assert.isFalse(BotThreads.ownerGatewayTurn(asker));
          assert.strictEqual(tokenRequests.length, beforeTokens);
        }
      }).pipe(Effect.provide(testLayer));
    }),
);
