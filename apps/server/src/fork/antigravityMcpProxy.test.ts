import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import {
  extractMcpToolCallIdentity,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { ServerConfig } from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { IssueService } from "../issue/IssueService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadImportService } from "../orchestration-v2/ThreadImportService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";

const environmentId = EnvironmentId.make("env-proxy-test");

const decodeToolsList = Schema.decodeUnknownEffect(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          description: Schema.optional(Schema.String),
          inputSchema: Schema.Unknown,
        }),
      ),
    }),
  }),
);

it("unwraps tool_call proxy invocations of send_to_user into native send_to_user identity", () => {
  const toolCall: AcpToolCallState = {
    toolCallId: "call_proxy_send_1",
    kind: "other",
    title: "Run mcp_t3-code_tool_call",
    status: "completed",
    data: {
      title: "Run mcp_t3-code_tool_call",
      rawInput: {
        name: "send_to_user",
        arguments: { message: "Hello" },
      },
    },
  };

  expect(extractMcpToolCallIdentity(toolCall)).toEqual({
    server: "t3-code",
    tool: "send_to_user",
    input: { message: "Hello" },
  });
});

it.effect(
  "deferred-proxy mode exposes direct orchestration and proxy tools while proxying optional tools",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "proxyToken",
          thread: {
            threadId: ThreadId.make("thread-proxy"),
            providerSessionId: "session-proxy",
            providerInstanceId: ProviderInstanceId.make("antigravity"),
          },
          client: undefined,
          capabilities: new Set([
            "preview",
            "orchestration",
            "worktree",
            "device",
            "pull-requests",
            "issues",
            "background-wait",
          ]),
          issuedAt: 1,
          forge: true,
          linkedEnvironments: false,
        };

        const serverLayer = McpHttpServer.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { [McpWebhookTransport.ALLOWED_HOSTS_ENV]: "127.0.0.1" },
                }),
              ),
              Layer.mock(AnalyticsService)({}),
              Layer.mock(AssetSigner)({}),
              Layer.mock(DeviceService)({}),
              Layer.mock(DocumentText)({}),
              Layer.mock(EnvironmentThemeService)({}),
              Layer.mock(FeedbackStore)({}),
              Layer.mock(GitManager)({}),
              Layer.mock(GitVcsDriver)({}),
              Layer.mock(GitWorkflowService)({}),
              Layer.mock(HostResources)({
                read: Effect.succeed({
                  sampledAt: 0,
                  cpuUtilization: 0.1,
                  cpuCount: 4,
                  availableMemoryBytes: 8e9,
                  totalMemoryBytes: 16e9,
                  diskFreeBytes: 100e9,
                  diskTotalBytes: 200e9,
                }),
                readPressure: Effect.succeed(CALM_HOST_PRESSURE),
              }),
              Layer.mock(IssueService)({}),
              Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
              Layer.mock(McpProviderSessions.McpProviderSessions)({
                toolResultEpoch: () => Effect.succeed(1),
                recordToolResult: () => Effect.void,
              }),
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: (token) => Effect.succeed(token === "proxyToken" ? scope : undefined),
              }),
              Layer.mock(MilestoneHub.MilestoneHub)({}),
              Layer.mock(OrchestratorV2)({}),
              Layer.mock(PeerForwarding)({}),
              Layer.mock(PeerLinkRequests)({}),
              Layer.mock(PeerLinks)({}),
              Layer.mock(PreviewAutomationBroker)({}),
              Layer.mock(PreviewBrowser)({}),
              Layer.mock(PreviewManager)({}),
              Layer.mock(ProjectCloneTracker)({}),
              Layer.mock(ProjectService)({}),
              Layer.mock(ProjectSetupScriptRunner)({}),
              Layer.mock(ProjectionStoreV2)({ getThreadShell: () => Effect.succeed(null) }),
              Layer.mock(ProviderAdapterRegistryV2)({}),
              Layer.mock(ProviderRegistry)({}),
              Layer.mock(PullRequestReviewGuideService)({}),
              Layer.mock(PullRequestService)({}),
              Layer.mock(RemoteDelegation)({}),
              Layer.mock(ScheduledTaskService)({}),
              Layer.mock(SecretRequests)({}),
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-antigravity-proxy-" }),
              Layer.mock(ServerEnvironment)({
                getDescriptor: Effect.succeed({
                  environmentId,
                  label: "Test",
                  serverVersion: "0.0.0-test",
                  platform: { os: "linux" as const, arch: "x64" as const },
                  capabilities: { repositoryIdentity: false },
                }),
              }),
              Layer.mock(ServerSecretStore)({}),
              ServerSettings.layerTest(),
              Layer.mock(SessionStore.SessionStore)({
                cookieName: "t3-session",
                legacyCookieName: undefined,
                awaitInvalidation: () => Effect.never,
              }),
              Layer.mock(SourceControlRepositoryService)({}),
              Layer.mock(TaskFolders)({}),
              Layer.mock(ThreadIssueService)({}),
              Layer.mock(ThreadLaunchService)({}),
              Layer.mock(ThreadImportService)({}),
              HandoffTestkit.layerUnused,
              ThreadViewers.layer,
              McpToolAccessTestkit.liveThreadsLayer,
              Layer.mock(ThreadSearch)({}),
              Layer.mock(VcsStatusBroadcaster)({}),
              Layer.mock(Workflows)({}),
            ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        );

        yield* HttpRouter.serve(serverLayer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = yield* HttpClient.HttpClient;
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: "Bearer proxyToken",
          "t3-tool-exposure": "deferred-proxy",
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
                clientInfo: { name: "antigravity-client", version: "1.0.0" },
              },
            }),
            "application/json",
          ),
        });
        const sessionHeaders = {
          ...headers,
          "mcp-session-id": init.headers["mcp-session-id"]!,
          "mcp-protocol-version": "2025-06-18",
        };

        const listed = yield* httpClient.post("/mcp", {
          headers: sessionHeaders,
          body: HttpBody.text(
            JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
            "application/json",
          ),
        });
        const tools = (yield* decodeToolsList(yield* listed.json)).result.tools;
        expect(tools.map((tool) => tool.name).sort()).toEqual([
          "delegate_task",
          "orchestrator_capabilities",
          "task_status",
          "tool_call",
          "tool_search",
        ]);
        const serializedBytes = tools.reduce(
          (sum, tool) =>
            sum +
            Buffer.byteLength(
              JSON.stringify({
                name: tool.name,
                description: tool.description ?? "",
                parameters: tool.inputSchema,
              }),
              "utf8",
            ),
          0,
        );
        expect(serializedBytes).toBeLessThan(10_000);

        const searchRes = yield* httpClient.post("/mcp", {
          headers: sessionHeaders,
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "tool_search", arguments: { query: "html_render" } },
            }),
            "application/json",
          ),
        });
        const searchBody = (yield* searchRes.json) as {
          result?: {
            structuredContent?: { tools?: ReadonlyArray<{ name: string; inputSchema?: unknown }> };
          };
        };
        expect(searchBody.result?.structuredContent?.tools).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "html_render", inputSchema: expect.any(Object) }),
          ]),
        );

        const callRes = yield* httpClient.post("/mcp", {
          headers: sessionHeaders,
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: {
                name: "tool_call",
                arguments: { name: "t3_environment_read", arguments: {} },
              },
            }),
            "application/json",
          ),
        });
        expect(callRes.status).toBe(200);
        const callBody = (yield* callRes.json) as {
          error?: unknown;
          result?: { isError?: boolean };
        };
        expect(callBody.error).toBeUndefined();
        expect(callBody.result?.isError).not.toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "deferred-proxy mode exposes chat_reply and chat_reply_edit directly on t3:chat threads while staying under the 8 KB schema cap",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chatScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "proxyChatToken",
          thread: {
            threadId: ThreadId.make("thread-proxy-chat"),
            providerSessionId: "session-proxy-chat",
            providerInstanceId: ProviderInstanceId.make("antigravity"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
          chatThread: true,
        };

        const serverLayer = McpHttpServer.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { [McpWebhookTransport.ALLOWED_HOSTS_ENV]: "127.0.0.1" },
                }),
              ),
              Layer.mock(AnalyticsService)({}),
              Layer.mock(AssetSigner)({}),
              Layer.mock(DeviceService)({}),
              Layer.mock(DocumentText)({}),
              Layer.mock(EnvironmentThemeService)({}),
              Layer.mock(FeedbackStore)({}),
              Layer.mock(GitManager)({}),
              Layer.mock(GitVcsDriver)({}),
              Layer.mock(GitWorkflowService)({}),
              Layer.mock(HostResources)({}),
              Layer.mock(IssueService)({}),
              Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
              Layer.mock(McpProviderSessions.McpProviderSessions)({
                toolResultEpoch: () => Effect.succeed(1),
                recordToolResult: () => Effect.void,
              }),
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: (token) =>
                  Effect.succeed(token === "proxyChatToken" ? chatScope : undefined),
              }),
              Layer.mock(MilestoneHub.MilestoneHub)({}),
              Layer.mock(OrchestratorV2)({}),
              Layer.mock(PeerForwarding)({}),
              Layer.mock(PeerLinkRequests)({}),
              Layer.mock(PeerLinks)({}),
              Layer.mock(PreviewAutomationBroker)({}),
              Layer.mock(PreviewBrowser)({}),
              Layer.mock(PreviewManager)({}),
              Layer.mock(ProjectCloneTracker)({}),
              Layer.mock(ProjectService)({}),
              Layer.mock(ProjectSetupScriptRunner)({}),
              Layer.mock(ProjectionStoreV2)({ getThreadShell: () => Effect.succeed(null) }),
              Layer.mock(ProviderAdapterRegistryV2)({}),
              Layer.mock(ProviderRegistry)({}),
              Layer.mock(PullRequestReviewGuideService)({}),
              Layer.mock(PullRequestService)({}),
              Layer.mock(RemoteDelegation)({}),
              Layer.mock(ScheduledTaskService)({}),
              Layer.mock(SecretRequests)({}),
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-antigravity-proxy-chat-" }),
              Layer.mock(ServerEnvironment)({}),
              Layer.mock(ServerSecretStore)({}),
              ServerSettings.layerTest(),
              Layer.mock(SessionStore.SessionStore)({
                cookieName: "t3-session",
                legacyCookieName: undefined,
                awaitInvalidation: () => Effect.never,
              }),
              Layer.mock(SourceControlRepositoryService)({}),
              Layer.mock(TaskFolders)({}),
              Layer.mock(ThreadIssueService)({}),
              Layer.mock(ThreadLaunchService)({}),
              Layer.mock(ThreadImportService)({}),
              HandoffTestkit.layerUnused,
              ThreadViewers.layer,
              McpToolAccessTestkit.liveThreadsLayer,
              Layer.mock(ThreadSearch)({}),
              Layer.mock(VcsStatusBroadcaster)({}),
              Layer.mock(Workflows)({}),
            ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        );

        yield* HttpRouter.serve(serverLayer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = yield* HttpClient.HttpClient;
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: "Bearer proxyChatToken",
          "t3-tool-exposure": "deferred-proxy",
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
                clientInfo: { name: "antigravity-client", version: "1.0.0" },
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
        const tools = (yield* decodeToolsList(yield* listed.json)).result.tools;
        expect(tools.map((tool) => tool.name).sort()).toEqual([
          "chat_reply",
          "chat_reply_edit",
          "delegate_task",
          "orchestrator_capabilities",
          "task_status",
          "tool_call",
          "tool_search",
        ]);
        const serializedBytes = tools.reduce(
          (sum, tool) =>
            sum +
            Buffer.byteLength(
              JSON.stringify({
                name: tool.name,
                description: tool.description ?? "",
                parameters: tool.inputSchema,
              }),
              "utf8",
            ),
          0,
        );
        expect(serializedBytes).toBeLessThan(8_000);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
