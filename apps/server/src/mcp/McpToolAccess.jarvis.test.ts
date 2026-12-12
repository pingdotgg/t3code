import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpServer } from "effect/ai";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Feedback from "../feedback/FeedbackService.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadImport from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as Project from "../project/ProjectService.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Settings from "../serverSettings.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as Repositories from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import * as EnvironmentHandlers from "./toolkits/environment/handlers.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import * as FeedbackHandlers from "./toolkits/feedback/handlers.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { SlackToolkit } from "./toolkits/slack/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import * as WorkflowHandlers from "./toolkits/workflow/handlers.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

const caller = liveThreadShell(ThreadId.make("thread:caller"));
const target = liveThreadShell(ThreadId.make("thread:target"));
const jarvisTags = ["jarvis", "jarvis:2026-12-01"];
const linkedEnvironment = EnvironmentId.make("environment:linked");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:local"),
  requestNamespace: "provider:caller",
  thread: {
    threadId: caller.id,
    providerSessionId: "provider:caller",
    providerInstanceId: caller.providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  linkedEnvironments: true,
  agentFeedback: "auto",
  workflows: true,
  issuedAt: 0,
};
const clientInfo = { name: "jarvis-test", version: "1" };
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});
const linkedClient = {
  sessionId: "link",
  label: "Linked test",
  access: "full-access",
  linked: true,
} as const;

const denial = {
  _tag: "OrchestratorMcpFailure",
  code: "capability_denied",
  message: "A Jarvis thread can only read and propose; the owner confirms actions in RuCode.",
};
const declaredFailure = (result: McpSchema.CallToolResult): unknown => {
  expect(result.isError).toBe(true);
  const part = result.content[0];
  expect(part?.type).toBe("text");
  return part?.type === "text" ? JSON.parse(part.text) : undefined;
};
const sentRunId = RunId.make("run:sent");
const sendArgs = { threadId: target.id, message: "Send to the target" };
const startWorkflow = { action: "start", workflow: "daily", idempotencyKey: "daily-once" };
const call = (name: string, args: Record<string, unknown>, invocation = scope) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const registrations = Layer.mergeAll(
  McpHttpServer.layerOrchestratorToolkit,
  McpHttpServer.layerThreadToolkit,
  McpHttpServer.layerProjectRegistration,
  McpHttpServer.toolkitRegistration(EnvironmentToolkit, EnvironmentHandlers.layer),
  McpHttpServer.toolkitRegistration(FeedbackToolkit, FeedbackHandlers.layer),
  McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer),
);

const withServer = Effect.fn("McpToolAccessJarvisTest.withServer")(function* <A, E>(
  test: (state: {
    readonly effects: Ref.Ref<ReadonlyArray<unknown>>;
    readonly shell: Ref.Ref<OrchestrationV2ThreadShell>;
  }) => Effect.Effect<
    A,
    E,
    | McpServer.McpServer
    | Workflows.Workflows
    | ThreadManagement.ThreadManagementService
    | SecureRandom.SecureRandom
  >,
  tags: ReadonlyArray<string> = jarvisTags,
) {
  const effects = yield* Ref.make<ReadonlyArray<unknown>>([]);
  const shell = yield* Ref.make<OrchestrationV2ThreadShell>({ ...caller, tags });
  const record = (event: unknown) => Ref.update(effects, (events) => [...events, event]);
  const unexpected = (event: string) => record(event).pipe(Effect.andThen(Effect.die(event)));
  const dependencies = Layer.mergeAll(
    NodeCrypto.layer,
    NodeServices.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-jarvis-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    ThreadCommandExecutor.layer,
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => (id === caller.id ? Ref.get(shell) : Effect.succeed(target)),
      getThreadRecords: () => Effect.succeed(idleThreadProjection(caller)),
      getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
      listProjectThreads: () => record("thread list").pipe(Effect.as([])),
      sendToThread: (input) =>
        record({
          threadId: input.threadId,
          senderThreadId: input.senderThreadId,
          text: input.text,
        }).pipe(
          Effect.as({
            run: { id: sentRunId, status: "running" },
            delivery: "started",
          } as ThreadManagement.ThreadManagementSendResult),
        ),
      submitRunOutput: ({ threadId, json }) =>
        record({ threadId, json }).pipe(Effect.as({ runId: sentRunId })),
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({ call: () => unexpected("forwarded call") }),
    Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
    Layer.mock(PeerLinks.PeerLinks)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(ThreadHandoff.ThreadHandoff)({ propose: () => unexpected("handoff proposal") }),
    Layer.mock(ThreadImport.ThreadImportService)({
      importThread: () => unexpected("thread import"),
    }),
    Layer.mock(HandoffImport.HandoffImport)({}),
    Layer.mock(Feedback.FeedbackService)({ submit: () => unexpected("feedback submission") }),
    Layer.mock(Workflows.Workflows)({
      start: () => unexpected("workflow start"),
      list: () => record("workflow list").pipe(Effect.as([])),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: record("settings read").pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
      updateSettings: () => unexpected("settings write"),
    }),
    Layer.mock(McpSignIn.McpSignIn)({ saveServer: () => unexpected("MCP server save") }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId: scope.environmentId,
        label: "Jarvis test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    Layer.mock(ScheduledTasks.ScheduledTaskService)({ upsert: () => unexpected("task creation") }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeedSome({
          id,
          title: "Jarvis test",
          workspaceRoot: "/repo",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
          deletedAt: null,
        }),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
    Layer.mock(ThreadSearch.ThreadSearch)({}),
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(Repositories.SourceControlRepositoryService)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(HostResources.HostResources)({}),
    Layer.mock(DocumentText.DocumentText)({}),
  );
  return yield* test({ effects, shell }).pipe(
    Effect.provide(
      registrations.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(dependencies),
      ),
    ),
  );
});

it.effect.each([
  ["local", sendArgs],
  ["linked", { ...sendArgs, environmentId: linkedEnvironment }],
] as const)("refuses t3_thread_send before dispatch to a %s target", ([, args]) =>
  withServer(({ effects }) =>
    Effect.gen(function* () {
      expect(declaredFailure(yield* call("t3_thread_send", args))).toEqual(denial);
      expect(yield* Ref.get(effects)).toEqual([]);
    }),
  ),
);

it.effect("refuses both concurrent sends from Claude with only the exact tag present", () =>
  withServer(
    ({ effects, shell }) =>
      Effect.gen(function* () {
        const providerInstanceId = ProviderInstanceId.make("claude");
        yield* Ref.update(shell, (thread) => ({
          ...thread,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-6" },
        }));
        const invocation = {
          ...scope,
          thread: {
            threadId: caller.id,
            providerSessionId: "provider:caller",
            providerInstanceId,
          },
        };
        const replies = yield* Effect.all(
          [
            call("t3_thread_send", sendArgs, invocation),
            call("t3_thread_send", sendArgs, invocation),
          ],
          { concurrency: "unbounded" },
        );
        expect(replies.map(declaredFailure)).toEqual([denial, denial]);
        expect(yield* Ref.get(effects)).toEqual([]);
      }),
    ["jarvis"],
  ),
);

it.effect.each([
  ["missing", { threadId: target.id }],
  ["empty", { threadId: target.id, message: "" }],
  ["malformed", { threadId: target.id, message: 42 }],
] as const)("keeps send argument validation for %s messages", ([, args]) =>
  withServer(({ effects }) =>
    Effect.gen(function* () {
      const error = yield* call("t3_thread_send", args).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "InvalidParams", code: -32602 });
      expect(error.message).toContain('at ["message"]');
      expect(yield* Ref.get(effects)).toEqual([]);
    }),
  ),
);

it.effect.each([
  [
    "t3_thread_handoff",
    { environmentId: linkedEnvironment, continuationPrompt: "Continue" },
    scope,
  ],
  ["t3_thread_fresh_handoff", { file: "/tmp/handoff.md" }, scope],
  [
    "t3_thread_import",
    {
      source: { environmentId: linkedEnvironment, threadId: target.id, handoffId: "move" },
      projectId: target.projectId,
      title: "Moved",
      modelSelection: target.modelSelection,
      messages: [],
    },
    { ...scope, client: linkedClient },
  ],
  ["t3_mcp_server_update", { name: "local", server: { command: "local-tool" } }, scope],
  [
    "t3_feedback",
    { kind: "bug", subject: "general", expected: "A", actual: "B", workaround: "" },
    scope,
  ],
  [
    "schedule_task",
    { prompt: "Work later", schedule: { type: "fixed_time", timeOfDay: "08:00" } },
    scope,
  ],
] as const)("refuses %s before any side effect", ([tool, args, invocation]) =>
  withServer(({ effects }) =>
    Effect.gen(function* () {
      expect(declaredFailure(yield* call(tool, args, invocation))).toEqual(denial);
      expect(yield* Ref.get(effects)).toEqual([]);
    }),
  ),
);

it.effect("keeps t3_workflow hidden from a Jarvis thread through MCP discovery", () =>
  withServer(({ effects }) =>
    Effect.gen(function* () {
      const error = yield* call("t3_workflow", startWorkflow).pipe(Effect.flip);
      expect(error.message).toBe("Tool 't3_workflow' not found");
      expect(yield* Ref.get(effects)).toEqual([]);
    }),
  ),
);

it.effect.each([startWorkflow, { action: "list" }] as const)(
  "refuses t3_workflow $action behind discovery",
  (args) =>
    withServer(({ effects }) =>
      Effect.gen(function* () {
        const toolkit = yield* WorkflowToolkit;
        const results = yield* toolkit
          .handle("t3_workflow", args)
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(results.at(-1)).toMatchObject({ isFailure: true, result: denial });
        expect(yield* Ref.get(effects)).toEqual([]);
      }).pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer)),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      ),
    ),
);

it.effect.each([
  [
    "t3_thread_list",
    { allProjects: true },
    {
      projectId: null,
      currentThreadId: caller.id,
      threads: [],
      nextCursor: null,
      total: 0,
    },
    ["thread list"],
  ],
  ["t3_mcp_servers_read", {}, { servers: {} }, ["settings read"]],
  [
    "t3_submit_output",
    { json: '{"answer":42}' },
    { runId: sentRunId },
    [{ threadId: caller.id, json: '{"answer":42}' }],
  ],
] as const)("allows read-only %s", ([tool, args, expected, sideEffects]) =>
  withServer(({ effects }) =>
    Effect.gen(function* () {
      const result = yield* call(tool, args);
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual(expected);
      expect(yield* Ref.get(effects)).toEqual(sideEffects);
    }),
  ),
);

const expectSent = (result: McpSchema.CallToolResult) => {
  expect(result.isError).toBe(false);
  expect(result.structuredContent).toMatchObject({
    threadId: target.id,
    runId: sentRunId,
    status: "running",
    delivery: "started",
  });
};
const sent = { threadId: target.id, senderThreadId: caller.id, text: sendArgs.message };

it.effect.each([
  ["missing tags", undefined],
  ["empty tags", []],
  ["capitalized tag", ["Jarvis"]],
  ["prefixed tag", ["jarvis-x"]],
  ["day tag alone", ["jarvis:2026-12-01"]],
] as const)("preserves t3_thread_send with %s", ([, tags]) =>
  withServer(({ effects, shell }) =>
    Effect.gen(function* () {
      yield* Ref.set(shell, { ...caller, tags });
      expectSent(yield* call("t3_thread_send", sendArgs));
      expect(yield* Ref.get(effects)).toEqual([sent]);
    }),
  ),
);

it.effect("preserves sends from outside clients", () =>
  withServer(({ effects }) =>
    Effect.gen(function* () {
      expectSent(
        yield* call("t3_thread_send", sendArgs, {
          ...scope,
          thread: undefined,
          client: { sessionId: "outside", label: "Outside test", access: "full-access" },
        }),
      );
      expect(yield* Ref.get(effects)).toEqual([{ ...sent, senderThreadId: undefined }]);
    }),
  ),
);

it.effect("checks tag additions and removals on the same session", () =>
  withServer(({ effects, shell }) =>
    Effect.gen(function* () {
      yield* Ref.set(shell, caller);
      expectSent(yield* call("t3_thread_send", sendArgs));
      yield* Ref.set(shell, { ...caller, tags: ["other", ...jarvisTags] });
      expect(declaredFailure(yield* call("t3_thread_send", sendArgs))).toEqual(denial);
      expect(yield* Ref.get(effects)).toEqual([sent]);
      yield* Ref.set(shell, caller);
      expectSent(yield* call("t3_thread_send", sendArgs));
      expect(yield* Ref.get(effects)).toEqual([sent, sent]);
    }),
  ),
);

const newTool = Tool.make("new_tool_without_readonly_annotation", {
  success: Schema.String,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});
const toolkits = [
  AttachmentToolkit,
  DeviceToolkit,
  EnvironmentToolkit,
  FeedbackToolkit,
  HtmlToolkit,
  IssuesToolkit,
  MessageToolkit,
  OrchestratorToolkit,
  PreviewToolkit,
  PreviewControlsToolkit,
  ProjectToolkit,
  PullRequestsToolkit,
  SlackToolkit,
  ThemeToolkit,
  ThreadToolkit,
  ToolSearchToolkit,
  WorkflowToolkit,
  WorktreeToolkit,
];
const writeTools: ReadonlyArray<Tool.Any> = [
  ...toolkits
    .flatMap(({ tools }) => Object.values<Tool.Any>(tools))
    .filter((tool) => Context.getOrUndefined(tool.annotations, Tool.Readonly) !== true),
  newTool,
];

const runProbe = Effect.fn("McpToolAccessJarvisTest.runProbe")(function* (
  tool: Tool.Any,
  getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"],
) {
  const reached = yield* Ref.make(false);
  const toolkit = Toolkit.make(tool);
  const declarations = {
    [tool.name]: McpToolAccess.reads(() => Ref.set(reached, true).pipe(Effect.as("ran"))),
  } satisfies McpToolAccess.Handlers<typeof toolkit.tools>;
  const built = yield* Layer.build(
    McpToolAccess.HandlersLayer.layer(McpToolAccess.toLayer(toolkit, declarations)),
  );
  // Exercise the routed handler independently of argument decoding and discovery.
  const handler = Context.getOrUndefined(built, Context.Service<Tool.Handler<string>>(tool.id));
  if (handler === undefined) return yield* Effect.die(`Missing handler for ${tool.name}`);
  const run: Effect.Effect<unknown, OrchestratorMcpFailure> = handler.handler(
    {},
    {
      toolCallId: "probe",
      preliminary: () => Effect.void,
    },
  );
  const result = yield* run.pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(Layer.mock(ThreadManagement.ThreadManagementService)({ getThreadShell })),
    Effect.match({
      onFailure: (error) => error,
      onSuccess: () => undefined,
    }),
  );
  return { result, reached: yield* Ref.get(reached) };
});

it.effect.each(writeTools)("stops $name before its handler body", (tool) =>
  Effect.gen(function* () {
    const outcome = yield* runProbe(tool, () => Effect.succeed({ ...caller, tags: jarvisTags }));
    expect(outcome.reached).toBe(false);
    expect(outcome.result).toMatchObject(denial);
  }),
);

it.effect.each([
  ["missing", () => Effect.succeed(null), "thread_not_found"],
  ["deleted", () => Effect.succeed({ ...caller, deletedAt: caller.updatedAt }), "thread_not_found"],
  [
    "unreadable",
    (id: ThreadId) =>
      Effect.fail(
        new OrchestratorProjectionError({
          threadId: id,
          cause: "unreadable",
        }),
      ),
    "orchestration_error",
  ],
] as const)(
  "fails closed before a handler when the caller shell is %s",
  ([, getThreadShell, code]) =>
    Effect.gen(function* () {
      const outcome = yield* runProbe(newTool, getThreadShell);
      expect(outcome.reached).toBe(false);
      expect(outcome.result).toMatchObject({ _tag: "OrchestratorMcpFailure", code });
    }),
);
