import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  BotId,
  CheckpointScopeId,
  DEFAULT_BOT_OWNER_GATEWAY,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  TeamRelayError,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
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
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { encodeWakeProof, TEAM_RELAY_BOT_CHANNEL } from "../teamRelay/wakeProof.ts";
import { KIND, signEvent } from "../teamRelay/nostr.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorktreeRestore from "../workspace/restoreMissingWorktree.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const capabilities = new Map<ProviderInstanceId, OrchestrationV2ProviderCapabilities>([
  [claude, ClaudeProviderCapabilitiesV2],
  [codex, CodexProviderCapabilitiesV2],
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
): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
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

it.effect(
  "never mints or attaches a bot gateway token for delegated bot helpers (fenced or unfenced) while preserving authenticated owner turns and non-bot subagents",
  () =>
    Effect.gen(function* () {
      const tokenRequests: Array<{ readonly subjectToken: string | null }> = [];
      let issuedTokens = 0;
      const openedPolicies = new Map<ThreadId, ProviderAdapter.ProviderAdapterV2RuntimePolicy>();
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
              ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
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
        serverSettingsLayer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-turn-start-" }),
        Layer.succeed(
          ContextHandoffService.ContextHandoffServiceV2,
          ContextHandoffService.ContextHandoffServiceV2.of({
            prepareLegacyImport: () => Effect.die("unused"),
            prepareForkDelta: () => Effect.die("unused"),
            prepareProviderHandoff: () => Effect.die("unused"),
            prepareSideChatContext: () => Effect.die("unused"),
          }),
        ),
        Layer.succeed(
          GitWorkflowService.GitWorkflowService,
          GitWorkflowService.GitWorkflowService.of({
            createWorktree: () => Effect.die("unused"),
            removeWorktree: () => Effect.void,
            pruneWorktrees: () => Effect.void,
          } as never),
        ),
        Layer.succeed(
          ProjectService.ProjectService,
          ProjectService.ProjectService.of({
            getById: () => Effect.succeedNone,
          } as never),
        ),
        Layer.succeed(
          ProjectSetupScriptRunner.ProjectSetupScriptRunner,
          ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
            runForThread: () => Effect.succeed({ status: "no-script" }),
          }),
        ),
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
          TaskFolders.TaskFolders,
          TaskFolders.TaskFolders.of({
            plan: () => Effect.succeed(null),
            find: () => Effect.succeed(null),
          } as never),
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
      );

      const testLayer = ProviderTurnStartService.layer.pipe(
        Layer.provideMerge(turnStartDeps),
        Layer.provideMerge(Layer.mergeAll(dbLayer, NodeServices.layer)),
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
        const openedPolicies = new Map<ThreadId, ProviderAdapter.ProviderAdapterV2RuntimePolicy>();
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
                ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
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
          serverSettingsLayer,
          ServerConfig.layerTest(brainPath, { prefix: "t3-owner-dm-start-" }),
          Layer.succeed(
            ContextHandoffService.ContextHandoffServiceV2,
            ContextHandoffService.ContextHandoffServiceV2.of({
              prepareLegacyImport: () => Effect.die("unused"),
              prepareForkDelta: () => Effect.die("unused"),
              prepareProviderHandoff: () => Effect.die("unused"),
              prepareSideChatContext: () => Effect.die("unused"),
            }),
          ),
          Layer.succeed(
            GitWorkflowService.GitWorkflowService,
            GitWorkflowService.GitWorkflowService.of({
              createWorktree: () => Effect.die("unused"),
              removeWorktree: () => Effect.void,
              pruneWorktrees: () => Effect.void,
            } as never),
          ),
          Layer.succeed(
            ProjectService.ProjectService,
            ProjectService.ProjectService.of({
              getById: () => Effect.succeedNone,
            } as never),
          ),
          Layer.succeed(
            ProjectSetupScriptRunner.ProjectSetupScriptRunner,
            ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
              runForThread: () => Effect.succeed({ status: "no-script" }),
            }),
          ),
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
            TaskFolders.TaskFolders,
            TaskFolders.TaskFolders.of({
              plan: () => Effect.succeed(null),
              find: () => Effect.succeed(null),
            } as never),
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
        );

        const testLayer = ProviderTurnStartService.layer.pipe(
          Layer.provideMerge(turnStartDeps),
          Layer.provideMerge(Layer.mergeAll(dbLayer, NodeServices.layer)),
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
            assert.include(refusalItem.failure.message, "Settings → Messaging");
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
