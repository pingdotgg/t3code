// @effect-diagnostics nodeBuiltinImport:off -- Tests create real temp files and inspect attachment storage on disk.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_THREAD_TAG,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolExposure from "../../mcp/McpToolExposure.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as HandoffTestkit from "../../peer/handoff/ThreadHandoff.testkit.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "../../provider/CodexDeveloperInstructions.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { refuseSendToUserInChatThread } from "./ChatReplyTools.ts";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde,
]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

const environmentId = EnvironmentId.make("env-chat-reply-tools");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const now = DateTime.makeUnsafe("2026-12-02T10:00:00.000Z");

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for chat tools tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "chat-tools-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "chat-tools-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const decodeToolsList = Schema.decodeUnknownEffect(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
        }),
      ),
    }),
  }),
);

it.effect(
  "lists chat_reply and chat_reply_edit only for t3:chat threads and hides send_to_user in Chat threads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const classicThreadId = ThreadId.make("thread:mcp-classic");
        const chatThreadId = ThreadId.make("thread:mcp-chat");
        const scopes = new Map<string, McpInvocationContext.McpThreadInvocationScope>([
          [
            "classicToken",
            {
              environmentId,
              requestNamespace: "classic-ns",
              thread: {
                threadId: classicThreadId,
                providerSessionId: "session-classic",
                providerInstanceId: instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
              chatThread: false,
            },
          ],
          [
            "chatToken",
            {
              environmentId,
              requestNamespace: "chat-ns",
              thread: {
                threadId: chatThreadId,
                providerSessionId: "session-chat",
                providerInstanceId: instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
              chatThread: true,
            },
          ],
        ]);
        const clientScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "outside-client-ns",
          thread: undefined,
          client: { sessionId: "outside-1", label: "CLI", access: "full-access" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const classicShell: OrchestrationV2ThreadShell =
          McpToolAccessTestkit.liveThreadShell(classicThreadId);
        const chatShell: OrchestrationV2ThreadShell = {
          ...McpToolAccessTestkit.liveThreadShell(chatThreadId),
          tags: [CHAT_THREAD_TAG],
        };

        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(McpHttpServer.layerMessageToolkit, McpHttpServer.layerChatReplyToolkit),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: (token) => Effect.succeed(scopes.get(token)),
              }),
              Layer.succeed(McpHttpServer.McpClientAuthenticator, {
                authenticate: (request) =>
                  Effect.succeed(
                    request.headers.authorization === "Bearer outsideToken"
                      ? clientScope
                      : undefined,
                  ),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: (id) =>
                  Effect.succeed(
                    id === chatThreadId ? chatShell : id === classicThreadId ? classicShell : null,
                  ),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (id) =>
                  Effect.succeed(
                    id === chatThreadId ? chatShell : id === classicThreadId ? classicShell : null,
                  ),
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(DocumentText.DocumentText)({}),
              ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-chat-mcp-list-" }),
              ServerSettings.layerTest(),
              Layer.mock(SessionStore.SessionStore)({
                cookieName: "t3-session",
                legacyCookieName: undefined,
                awaitInvalidation: () => Effect.never,
              }),
            ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        );

        yield* HttpRouter.serve(serverLayer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = yield* HttpClient.HttpClient;

        const listTools = (token: string, extraHeaders: Record<string, string> = {}) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
              ...extraHeaders,
            };
            const init = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "probe", version: "1.0.0" },
                  },
                }),
                "application/json",
              ),
            });
            const listed = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": init.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
                "application/json",
              ),
            });
            const decoded = yield* decodeToolsList(yield* listed.json);
            return decoded.result.tools.map((tool) => tool.name).sort();
          });

        expect(yield* listTools("outsideToken")).toEqual([]);
        expect(yield* listTools("classicToken")).toEqual(["send_to_user"]);
        expect(yield* listTools("chatToken")).toEqual(["chat_reply", "chat_reply_edit"]);
        // C1: deferred and deferred-proxy modes expose chat_reply and chat_reply_edit directly.
        const exposure = McpToolExposure.make(
          () => [],
          () => Effect.void,
        );
        assert.isTrue(exposure.isListed("session-chat", "chat_reply", "deferred"));
        assert.isTrue(exposure.isListed("session-chat", "chat_reply_edit", "deferred"));
        assert.isFalse(exposure.isListed("session-chat", "preview_snapshot", "deferred"));
        assert.isTrue(exposure.isListed("session-chat", "chat_reply", "deferred-proxy"));
        assert.isTrue(exposure.isListed("session-chat", "chat_reply_edit", "deferred-proxy"));
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "publishes, edits, deduplicates by clientRequestId, enforces run/session/mode guards, and keeps Classic send_to_user intact",
  () =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chat-tools-e2e-"));
        const workspace = NodePath.join(base, "repo");
        const tmpFiles = NodePath.join(base, "tmp");
        await NodeFSP.mkdir(workspace, { recursive: true });
        await NodeFSP.mkdir(tmpFiles, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(workspace, "shot.png"), PNG_BYTES);
        await NodeFSP.writeFile(NodePath.join(tmpFiles, "vector.svg"), SVG_BYTES);
        return { base, workspace, tmpFiles };
      }),
      ({ base, workspace, tmpFiles }) => {
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerOrchestrator = Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "chat-tools-e2e" },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        );
        const layerHarness = Layer.mergeAll(
          ThreadManagement.layer.pipe(
            Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
            Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
          ),
          McpProviderSessions.layer,
          ServerConfig.ServerConfig.layerTest(base, { prefix: "t3-chat-tools-srv-" }),
          Layer.mock(DocumentText.DocumentText)({ ensure: () => Effect.undefined }),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeedSome({
                id,
                name: "Repo",
                workspaceRoot: workspace,
              } as never),
          }),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        const layerServer = Layer.mergeAll(
          McpHttpServer.layerMessageToolkit,
          McpHttpServer.layerChatReplyToolkit,
        ).pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(layerHarness),
        );

        return Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          const server = yield* McpServer.McpServer;
          const config = yield* ServerConfig.ServerConfig;

          const projectId = ProjectId.make("project:chat-tools");
          const chatThreadId = ThreadId.make("thread:chat-tools");
          const classicThreadId = ThreadId.make("thread:classic-tools");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:create-chat"),
            threadId: chatThreadId,
            projectId,
            title: "Chat",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            chat: true,
            createdBy: "user",
            creationSource: "web",
          });

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:create-classic"),
            threadId: classicThreadId,
            projectId,
            title: "Classic",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });

          const seedRun = (threadId: ThreadId, runId: RunId, nodeId: NodeId, ordinal = 1) =>
            Effect.gen(function* () {
              const pThreadId = ProviderThreadId.make(`pthread:${runId}`);
              const attemptId = RunAttemptId.make(`attempt:${runId}`);
              const pTurnId = ProviderTurnId.make(`pturn:${runId}`);
              const pSessionId = ProviderSessionId.make(`psess:${runId}`);
              yield* projections.apply({
                id: EventId.make(`evt:run:${runId}`),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId,
                  ordinal,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: pThreadId,
                  userMessageId: MessageId.make(`user:${runId}`),
                  rootNodeId: nodeId,
                  activeAttemptId: attemptId,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              });
              yield* projections.apply({
                id: EventId.make(`evt:attempt:${runId}`),
                type: "run-attempt.created",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: attemptId,
                  runId,
                  attemptOrdinal: 1,
                  rootNodeId: nodeId,
                  providerInstanceId: instanceId,
                  providerThreadId: pThreadId,
                  providerTurnId: pTurnId,
                  reason: "initial",
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
              yield* projections.apply({
                id: EventId.make(`evt:turn:${runId}`),
                type: "provider-turn.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: pTurnId,
                  providerThreadId: pThreadId,
                  nodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
              yield* projections.apply({
                id: EventId.make(`evt:sess:${runId}`),
                type: "provider-session.attached",
                threadId,
                occurredAt: now,
                payload: {
                  id: pSessionId,
                  driver: adapter.driver,
                  providerInstanceId: instanceId,
                  status: "ready",
                  cwd: workspace,
                  model: modelSelection.model,
                  capabilities: CodexProviderCapabilitiesV2,
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
              });
            });

          yield* seedRun(chatThreadId, RunId.make("run:chat-1"), NodeId.make("node:chat-1"));
          yield* seedRun(
            classicThreadId,
            RunId.make("run:classic-1"),
            NodeId.make("node:classic-1"),
          );

          yield* mcpSessions.set({
            environmentId,
            threadId: chatThreadId,
            providerSessionId: "mcp-session-active",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: "Bearer test",
            browserToolsAvailable: false,
            capabilities: new Set(["orchestration"]),
          });

          const chatScope: McpInvocationContext.McpInvocationScope = {
            environmentId,
            requestNamespace: "mcp-session-active",
            thread: {
              threadId: chatThreadId,
              providerSessionId: "mcp-session-active",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
            chatThread: true,
          };
          const classicScope: McpInvocationContext.McpInvocationScope = {
            environmentId,
            requestNamespace: "mcp-session-classic",
            thread: {
              threadId: classicThreadId,
              providerSessionId: "mcp-session-classic",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const callTool = (
            name: string,
            args: Record<string, unknown>,
            scope: McpInvocationContext.McpInvocationScope,
          ) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                Effect.provideService(McpSchema.McpServerClient, mcpClient),
              );

          const classicSend = yield* callTool(
            "send_to_user",
            { message: "Classic hello" },
            classicScope,
          );
          expect(classicSend.isError).not.toBe(true);
          expect(classicSend.structuredContent).toEqual({
            sentMessage: "Classic hello",
            message: "Shown to the user. Don't repeat it.",
          });

          const hiddenSendError = yield* callTool(
            "send_to_user",
            { message: "Should be hidden" },
            chatScope,
          ).pipe(Effect.flip);
          expect(hiddenSendError).toMatchObject({ _tag: "InvalidParams" });
          const refusedSend = yield* refuseSendToUserInChatThread().pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, chatScope),
            Effect.flip,
          );
          expect(refusedSend).toMatchObject({ code: "invalid_request" });

          const hiddenChatError = yield* callTool(
            "chat_reply",
            { text: "Not a chat thread" },
            classicScope,
          ).pipe(Effect.flip);
          expect(hiddenChatError).toMatchObject({ _tag: "InvalidParams" });
          yield* mcpSessions.set({
            environmentId,
            threadId: classicThreadId,
            providerSessionId: "mcp-session-classic",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: "Bearer classic",
            browserToolsAvailable: false,
          });
          const refusedClassicChat = yield* callTool(
            "chat_reply",
            { text: "Not a chat thread" },
            { ...classicScope, chatThread: true },
          );
          expect(declaredFailure(refusedClassicChat)).toMatchObject({ code: "invalid_request" });

          const staleScope: McpInvocationContext.McpInvocationScope = {
            ...chatScope,
            thread: { ...chatScope.thread!, providerSessionId: "mcp-session-stale" },
          };
          const refusedStale = yield* callTool("chat_reply", { text: "Stale call" }, staleScope);
          expect(declaredFailure(refusedStale)).toMatchObject({ code: "parent_not_active" });

          const wrongProviderScope: McpInvocationContext.McpInvocationScope = {
            ...chatScope,
            thread: {
              ...chatScope.thread!,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            },
          };
          const refusedWrongProvider = yield* callTool(
            "chat_reply",
            { text: "Wrong provider" },
            wrongProviderScope,
          );
          expect(declaredFailure(refusedWrongProvider)).toMatchObject({
            code: "parent_not_active",
          });

          const refusedEmpty = yield* callTool("chat_reply", { text: "   " }, chatScope);
          expect(declaredFailure(refusedEmpty)).toMatchObject({ code: "invalid_request" });

          const svgPath = NodePath.join(tmpFiles, "vector.svg");
          const firstReply = yield* callTool(
            "chat_reply",
            {
              text: "Here are the files",
              paths: ["shot.png", svgPath],
              clientRequestId: "reply-req-1",
            },
            chatScope,
          );
          expect(firstReply.isError).not.toBe(true);
          const firstResult = firstReply.structuredContent as {
            ok: true;
            id: MessageId;
            message: string;
          };
          assert.isTrue(firstResult.id.startsWith(CHAT_REPLY_MESSAGE_ID_PREFIX));

          const filesAfterFirst = NodeFS.readdirSync(config.attachmentsDir).sort();
          expect(filesAfterFirst).toHaveLength(2);

          const replayReply = yield* callTool(
            "chat_reply",
            {
              text: "Here are the files",
              paths: ["shot.png", svgPath],
              clientRequestId: "reply-req-1",
            },
            chatScope,
          );
          expect(replayReply.isError).not.toBe(true);
          expect(replayReply.structuredContent).toEqual(firstResult);
          expect(NodeFS.readdirSync(config.attachmentsDir).sort()).toEqual(filesAfterFirst);

          // Cross-run retry in the same provider session with the same clientRequestId must deduplicate.
          yield* projections.apply({
            id: EventId.make("evt:run:chat-1:complete"),
            type: "run.updated",
            threadId: chatThreadId,
            runId: RunId.make("run:chat-1"),
            occurredAt: DateTime.makeUnsafe("2026-12-02T10:01:00.000Z"),
            payload: {
              id: RunId.make("run:chat-1"),
              threadId: chatThreadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: ProviderThreadId.make("pthread:run:chat-1"),
              userMessageId: MessageId.make("user:run:chat-1"),
              rootNodeId: NodeId.make("node:chat-1"),
              activeAttemptId: RunAttemptId.make("attempt:run:chat-1"),
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: DateTime.makeUnsafe("2026-12-02T10:01:00.000Z"),
              checkpointId: null,
              contextHandoffId: null,
            },
          });
          yield* seedRun(chatThreadId, RunId.make("run:chat-2"), NodeId.make("node:chat-2"), 2);
          const crossRunReplay = yield* callTool(
            "chat_reply",
            {
              text: "Here are the files",
              paths: ["shot.png", svgPath],
              clientRequestId: "reply-req-1",
            },
            chatScope,
          );
          expect(crossRunReplay.isError).not.toBe(true);
          expect(crossRunReplay.structuredContent).toEqual(firstResult);
          expect(NodeFS.readdirSync(config.attachmentsDir).sort()).toEqual(filesAfterFirst);

          const beforeEdit = yield* projections.getThreadRecords(chatThreadId, [
            "messages",
            "turnItems",
          ]);
          const storedMsg = beforeEdit.messages.find((m) => m.id === firstResult.id);
          expect(storedMsg?.attachments).toHaveLength(2);
          expect(storedMsg?.attachments[0]).toMatchObject({
            type: "image",
            name: "shot.png",
            mimeType: "image/png",
          });
          expect(storedMsg?.attachments[1]).toMatchObject({
            type: "file",
            name: "vector.svg",
            mimeType: "image/svg+xml",
          });
          for (const att of storedMsg!.attachments) {
            expect(
              resolveAttachmentPathById({
                attachmentsDir: config.attachmentsDir,
                attachmentId: att.id,
              }),
            ).not.toBeNull();
          }

          const edited = yield* callTool(
            "chat_reply_edit",
            {
              id: firstResult.id,
              text: "Updated files note",
              clientRequestId: "edit-req-1",
            },
            chatScope,
          );
          expect(edited.isError).not.toBe(true);
          expect(edited.structuredContent).toMatchObject({ ok: true, id: firstResult.id });

          const afterEdit = yield* projections.getThreadRecords(chatThreadId, [
            "messages",
            "turnItems",
          ]);
          const editedMsg = afterEdit.messages.find((m) => m.id === firstResult.id);
          expect(editedMsg).toMatchObject({
            text: "Updated files note",
            attachments: storedMsg!.attachments,
          });
          assert.isString(editedMsg?.editedAt);

          const refusedNonChatEdit = yield* callTool(
            "chat_reply_edit",
            { id: MessageId.make("msg:private-raw"), text: "Nope" },
            chatScope,
          );
          expect(declaredFailure(refusedNonChatEdit)).toMatchObject({ code: "invalid_request" });
        }).pipe(Effect.provide(layerServer));
      },
      ({ base }) =>
        Effect.promise(() => NodeFSP.rm(base, { recursive: true, force: true })).pipe(
          Effect.ignore,
        ),
    ),
);

it.effect(
  "cleans up ingested attachment files on rejected dispatch and preserves them on ambiguous dispatch failure",
  () =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chat-rollback-"));
        const workspace = NodePath.join(base, "repo");
        await NodeFSP.mkdir(workspace, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(workspace, "img.png"), PNG_BYTES);
        return { base, workspace };
      }),
      ({ base, workspace }) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread:chat-rollback");
          const runId = RunId.make("run:chat-rollback");
          const nodeId = NodeId.make("node:chat-rollback");
          const shell: OrchestrationV2ThreadShell = {
            ...McpToolAccessTestkit.liveThreadShell(threadId),
            tags: [CHAT_THREAD_TAG],
            activeRunId: runId,
          };
          const projection = {
            ...McpToolAccessTestkit.idleThreadProjection(shell),
            runs: [
              {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make("user:1"),
                rootNodeId: nodeId,
                activeAttemptId: null,
                status: "running" as const,
                createdAt: now,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            ],
          };
          const chatScope: McpInvocationContext.McpInvocationScope = {
            environmentId,
            requestNamespace: "rollback-ns",
            thread: {
              threadId,
              providerSessionId: "rollback-session",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
            chatThread: true,
          };

          const runWithDispatchError = (
            prefix: string,
            makeError: (commandId: CommandId) => Orchestrator.OrchestratorV2Error,
          ) =>
            Effect.gen(function* () {
              const config = yield* ServerConfig.ServerConfig;
              const server = yield* McpServer.McpServer;
              const res = yield* server
                .callTool({ name: "chat_reply", arguments: { paths: ["img.png"] } })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, chatScope),
                  Effect.provideService(McpSchema.McpServerClient, mcpClient),
                );
              expect(res.isError).toBe(true);
              return NodeFS.existsSync(config.attachmentsDir)
                ? NodeFS.readdirSync(config.attachmentsDir)
                : [];
            }).pipe(
              Effect.provide(
                McpHttpServer.layerChatReplyToolkit.pipe(
                  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
                  Layer.provideMerge(ServerConfig.ServerConfig.layerTest(base, { prefix })),
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.mock(DocumentText.DocumentText)({
                        ensure: () => Effect.undefined,
                      }),
                      Layer.mock(ProjectService.ProjectService)({
                        getById: (id) =>
                          Effect.succeedSome({
                            id,
                            name: "Repo",
                            workspaceRoot: workspace,
                          } as never),
                      }),
                      Layer.mock(ThreadManagement.ThreadManagementService)({
                        getThreadShell: () => Effect.succeed(shell),
                        getThreadRecords: () => Effect.succeed(projection as never),
                        hasReceipt: () => Effect.succeed(false),
                        dispatch: (command) => Effect.fail(makeError(command.commandId)),
                      }),
                    ),
                  ),
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            );

          const afterRejected = yield* runWithDispatchError(
            "t3-chat-rejected-",
            (commandId) =>
              new Orchestrator.OrchestratorCommandRejectedError({
                commandId,
                commandType: "chat.reply.publish",
                cause: "Rejected before commit",
              }),
          );
          expect(afterRejected).toEqual([]);

          const afterAmbiguous = yield* runWithDispatchError(
            "t3-chat-ambiguous-",
            (commandId) =>
              new Orchestrator.OrchestratorDispatchError({
                commandId,
                commandType: "chat.reply.publish",
                cause: "Ambiguous post-commit failure",
              }),
          );
          expect(afterAmbiguous).toHaveLength(1);

          // Fiber interruption while dispatch is in-flight before commit must release claimed attachments
          // only when CommandReceiptStore confirms no accepted receipt; errors fail closed and keep them.
          const runInterruptScenario = (
            prefix: string,
            getByCommandId: CommandReceiptStore.CommandReceiptStoreV2Shape["getByCommandId"],
          ) =>
            Effect.gen(function* () {
              const dispatchEntered = yield* Deferred.make<void>();
              return yield* Effect.gen(function* () {
                const config = yield* ServerConfig.ServerConfig;
                const server = yield* McpServer.McpServer;
                const fiber = yield* Effect.forkChild(
                  server
                    .callTool({ name: "chat_reply", arguments: { paths: ["img.png"] } })
                    .pipe(
                      Effect.provideService(McpInvocationContext.McpInvocationContext, chatScope),
                      Effect.provideService(McpSchema.McpServerClient, mcpClient),
                    ),
                );
                yield* Deferred.await(dispatchEntered);
                expect(NodeFS.readdirSync(config.attachmentsDir)).toHaveLength(1);
                yield* Fiber.interrupt(fiber);
                return NodeFS.existsSync(config.attachmentsDir)
                  ? NodeFS.readdirSync(config.attachmentsDir)
                  : [];
              }).pipe(
                Effect.provide(
                  McpHttpServer.layerChatReplyToolkit.pipe(
                    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
                    Layer.provideMerge(ServerConfig.ServerConfig.layerTest(base, { prefix })),
                    Layer.provide(
                      Layer.mergeAll(
                        Layer.mock(DocumentText.DocumentText)({ ensure: () => Effect.undefined }),
                        Layer.mock(ProjectService.ProjectService)({
                          getById: (id) =>
                            Effect.succeedSome({
                              id,
                              name: "Repo",
                              workspaceRoot: workspace,
                            } as never),
                        }),
                        Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
                          getByCommandId,
                        }),
                        Layer.mock(ThreadManagement.ThreadManagementService)({
                          getThreadShell: () => Effect.succeed(shell),
                          getThreadRecords: () => Effect.succeed(projection as never),
                          dispatch: () =>
                            Deferred.succeed(dispatchEntered, undefined).pipe(
                              Effect.andThen(Effect.never),
                            ),
                        }),
                      ),
                    ),
                    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                  ),
                ),
              );
            });

          const afterInterruptedNoReceipt = yield* runInterruptScenario(
            "t3-chat-interrupted-none-",
            () => Effect.succeedNone,
          );
          expect(afterInterruptedNoReceipt).toEqual([]);

          const afterInterruptedAccepted = yield* runInterruptScenario(
            "t3-chat-interrupted-accepted-",
            (commandId) =>
              Effect.succeedSome({
                commandId,
                threadId,
                commandType: "chat.reply.publish",
                acceptedAt: now,
                resultSequence: 1,
                status: "accepted",
                error: null,
              }),
          );
          expect(afterInterruptedAccepted).toHaveLength(1);

          const afterInterruptedReadError = yield* runInterruptScenario(
            "t3-chat-interrupted-err-",
            (commandId) =>
              Effect.fail(
                new CommandReceiptStore.CommandReceiptStoreReadError({
                  commandId,
                  cause: "sqlite busy",
                }),
              ),
          );
          expect(afterInterruptedReadError).toHaveLength(1);

          // Retry with paths + clientRequestId fails closed when CommandReceiptStore errors.
          const retryReadError = yield* Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const server = yield* McpServer.McpServer;
            const res = yield* server
              .callTool({
                name: "chat_reply",
                arguments: { paths: ["img.png"], clientRequestId: "retry-err-1" },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, chatScope),
                Effect.provideService(McpSchema.McpServerClient, mcpClient),
              );
            const files = NodeFS.existsSync(config.attachmentsDir)
              ? NodeFS.readdirSync(config.attachmentsDir)
              : [];
            return { res, files };
          }).pipe(
            Effect.provide(
              McpHttpServer.layerChatReplyToolkit.pipe(
                Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
                Layer.provideMerge(
                  ServerConfig.ServerConfig.layerTest(base, { prefix: "t3-chat-retry-err-" }),
                ),
                Layer.provide(
                  Layer.mergeAll(
                    Layer.mock(DocumentText.DocumentText)({ ensure: () => Effect.undefined }),
                    Layer.mock(ProjectService.ProjectService)({
                      getById: (id) =>
                        Effect.succeedSome({
                          id,
                          name: "Repo",
                          workspaceRoot: workspace,
                        } as never),
                    }),
                    Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
                      getByCommandId: (commandId) =>
                        Effect.fail(
                          new CommandReceiptStore.CommandReceiptStoreReadError({
                            commandId,
                            cause: "sqlite busy",
                          }),
                        ),
                    }),
                    Layer.mock(ThreadManagement.ThreadManagementService)({
                      getThreadShell: () => Effect.succeed(shell),
                      getThreadRecords: () => Effect.succeed(projection as never),
                    }),
                  ),
                ),
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
          );
          expect(declaredFailure(retryReadError.res)).toMatchObject({
            code: "orchestration_error",
          });
          expect(retryReadError.files).toEqual([]);
        }),
      ({ base }) =>
        Effect.promise(() => NodeFSP.rm(base, { recursive: true, force: true })).pipe(
          Effect.ignore,
        ),
    ),
);

it.effect(
  "refuseSendToUserInChatThread checks session-stamped scope.chatThread with zero DB lookups",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:fast-path");
      const baseScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "fast-path-ns",
        thread: {
          threadId,
          providerSessionId: "fast-path-session",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* refuseSendToUserInChatThread().pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...baseScope,
          chatThread: false,
        }),
      );

      yield* refuseSendToUserInChatThread().pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, baseScope),
      );

      const reject = yield* refuseSendToUserInChatThread().pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...baseScope,
          chatThread: true,
        }),
        Effect.flip,
      );
      expect(reject.code).toBe("invalid_request");
    }),
);

it("wires <t3_chat_mode> prompt into Claude (suppressing send_to_user instructions) and Codex under byte budget", () => {
  const claudeChat = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "claude-chat-prompt",
    resume: false,
    cwd: "/repo",
    chatMode: true,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  const claudeChatAppend =
    typeof claudeChat.systemPrompt === "object" && "append" in claudeChat.systemPrompt
      ? claudeChat.systemPrompt.append
      : "";
  assert.include(claudeChatAppend, "<t3_chat_mode>");
  assert.include(claudeChatAppend, "chat_reply");
  assert.notInclude(claudeChatAppend, "Text the user must read mid-turn");

  const claudeClassic = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "claude-classic-prompt",
    resume: false,
    cwd: "/repo",
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  const claudeClassicAppend =
    typeof claudeClassic.systemPrompt === "object" && "append" in claudeClassic.systemPrompt
      ? claudeClassic.systemPrompt.append
      : "";
  assert.notInclude(claudeClassicAppend, "<t3_chat_mode>");
  assert.include(claudeClassicAppend, "Text the user must read mid-turn");

  const codexChat = buildCodexAdditionalContext({ model: "gpt-5.1-codex", chatMode: true });
  const codexRuntimeText = codexChat.t3_code_runtime?.value ?? "";
  assert.include(codexRuntimeText, "<t3_chat_mode>");
  assert.isBelow(
    Buffer.byteLength(codexRuntimeText, "utf8"),
    CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  );
});

it.effect("t3_thread_launch forwards chat: true and returns a launched Chat thread", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const projectId = ProjectId.make("project:mcp-launch-chat");
    const launchedThreadId = ThreadId.make("thread:mcp-launch-chat");
    const callerScope: McpInvocationContext.McpInvocationScope = {
      environmentId,
      requestNamespace: "client:launch-chat",
      thread: undefined,
      client: { sessionId: "client-1", label: "CLI", access: "full-access" },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };

    const result = yield* server
      .callTool({
        name: "t3_thread_launch",
        arguments: {
          projectId,
          title: "Chat launch enabled",
          modelSelection,
          chat: true,
        },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    assert.isNotTrue(result.isError);
    expect(result.structuredContent).toMatchObject({
      threadId: launchedThreadId,
      projectId,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerProjectRegistration.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  name: "Repo",
                  workspaceRoot: "/repo",
                } as never),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "" }),
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
            Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([]),
            }),
            Layer.mock(DocumentText.DocumentText)({}),
            Layer.mock(ThreadImportService.ThreadImportService)({}),
            HandoffTestkit.layerUnused,
            ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-chat-launch-mcp-" }),
            ServerSettings.layerTest(),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: (input) => {
                expect(input.chat).toBe(true);
                return Effect.succeed({
                  threadId: ThreadId.make("thread:mcp-launch-chat"),
                  workspacePreparationPending: false,
                  projection: {
                    thread: {
                      id: ThreadId.make("thread:mcp-launch-chat"),
                      projectId: input.projectId,
                      title: input.title,
                      modelSelection: input.modelSelection,
                      runtimeMode: input.runtimeMode,
                      interactionMode: input.interactionMode,
                      tags: ["t3:chat"],
                    },
                    runs: [],
                  },
                } as never);
              },
            }),
          ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      ),
    ),
  ),
);

it.effect("McpSessionRegistry stamps top-level chatThread onto issued thread scopes (C4)", () =>
  Effect.gen(function* () {
    const registry = yield* McpSessionRegistry.__testing.make({ now: () => 1_000 }).pipe(
      Effect.provideService(
        HttpServer.HttpServer,
        HttpServer.HttpServer.of({
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
          serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
        }),
      ),
      Effect.provideService(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        }),
      ),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    const chatIssued = yield* registry.issue({
      threadId: ThreadId.make("thread:stamped-chat"),
      providerInstanceId: instanceId,
      chatThread: true,
    });
    const chatToken = chatIssued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    expect((yield* registry.resolve(chatToken))?.chatThread).toBe(true);

    const classicIssued = yield* registry.issue({
      threadId: ThreadId.make("thread:stamped-classic"),
      providerInstanceId: instanceId,
    });
    const classicToken = classicIssued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    expect((yield* registry.resolve(classicToken))?.chatThread).toBe(false);
  }),
);
