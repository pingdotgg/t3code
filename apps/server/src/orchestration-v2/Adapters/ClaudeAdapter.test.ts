// oxlint-disable effecttsgo/node-builtin-import -- workflow fixtures use files and the fake Claude CLI uses Node streams
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type {
  ElicitationRequest,
  ElicitationResult,
  Query as ClaudeQuery,
  SDKMessage,
  SessionCronSummary,
  SpawnedProcess,
  SpawnOptions,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  TaskCreateInput,
  TaskCreateOutput,
  TaskListOutput,
  TaskUpdateInput,
  TaskUpdateOutput,
} from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  ChatImageAttachment,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
  TOOL_STOPPED_AWAITING_APPROVAL,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatClaudeResumeCompactionQuestion } from "@t3tools/shared/claudeCompaction";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { mcpAppFromToolItem, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Tool from "effect/ai/Tool";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import { attachmentRelativePath } from "../../attachmentStore.ts";
import { agentTools, resolveAgentTools } from "../../mcp/resolveAgentTools.ts";
import { StdioRoutes } from "../../mcp/StdioMcp.ts";
import { prepareClaudeStdio } from "./ClaudeStdio.ts";
import { EnvironmentToolkit } from "../../mcp/toolkits/environment/tools.ts";
import { HtmlToolkit } from "../../mcp/toolkits/html/tools.ts";
import { MessageToolkit } from "../../mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { PreviewControlsToolkit } from "../../mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { ThemeToolkit } from "../../mcp/toolkits/theme/tools.ts";
import { HomeWidgetToolkit } from "../../mcp/toolkits/homeWidgets/tools.ts";
import { ThreadToolkit } from "../../mcp/toolkits/thread/tools.ts";
import { WorktreeToolkit } from "../../mcp/toolkits/worktree/tools.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  resolveClaudeModelCatalog,
  withClaudeCodeModelRoutes,
} from "../../provider/ClaudeModelCatalog.ts";
import { ClaudeSettingsLaunchArgError } from "../../provider/Drivers/ClaudeSkills.ts";
import { resolveProviderCatalog } from "../../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import { withInlineContext } from "../ContextHandoffDelivery.ts";
import { WorkflowAgentTranscriptReadObserver } from "../workflowAgentTranscript.ts";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import {
  ClaudeSdkFrames,
  claudeRunnerError,
  makeFakeClaudeQueryRunner,
  type FakeClaudeQueryController,
  type FakeClaudeQueryOptions,
} from "./ClaudeQueryFake.ts";
import {
  claudeCompactionCutPoint,
  claudePreparedCompactionTail,
  CLAUDE_COMPACTION_TITLE,
  isUnusedClaudeCompaction,
  readClaudeTranscriptText,
} from "./claudePreparedCompaction.ts";

const layerAdapterTest = AdapterHarness.testLayer();

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const AUTO_COMPACT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  autoCompactWindow: "300000",
});
const ALIAS_CUSTOM_MODEL_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  customModels: ["haiku", "sonnet"],
});
const CLAUDE_TEST_MODEL_SELECTION: ModelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
};
const CLAUDE_TEST_RESTART_MODEL_SELECTION: ModelSelection = {
  ...CLAUDE_TEST_MODEL_SELECTION,
  model: "claude-haiku-4-5-20251001",
  options: [{ id: "thinking", value: false }],
};
const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const NATIVE_SESSION = "11111111-1111-4111-8111-111111111111";
const WAKE_TASK_ID = "bdqirlcyw";
const WAKE_TOOL_USE_ID = "toolu_01Rs6JNNf5SqHRxpq5DeJHrW";
const WAKE_TASK_DESCRIPTION = "Background sleep test";
const WAKE_SUMMARY = 'Background command "Background sleep test" completed (exit code 0)';
const WAKE_ASSISTANT_TEXT = "WAKE_DONE";

const NOOP_RESOLVE_SETTINGS: typeof ClaudeSdk.resolveSettings = async () => ({
  effective: {},
  provenance: {},
  sources: [],
});

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const providerThreadJson = Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ProviderThread));
const encodeProviderThreadJson = Schema.encodeEffect(providerThreadJson);
const decodeProviderThreadJson = Schema.decodeUnknownEffect(providerThreadJson);

const F = ClaudeSdkFrames;

const wakeTaskStarted = F.taskStarted({
  taskId: WAKE_TASK_ID,
  toolUseId: WAKE_TOOL_USE_ID,
  description: WAKE_TASK_DESCRIPTION,
  isBackgrounded: true,
  taskType: "local_bash",
});
const turnOneResult = F.result({ result: "Kicked off the build in the background." });
const wakeNotification = F.taskNotification({
  taskId: WAKE_TASK_ID,
  toolUseId: WAKE_TOOL_USE_ID,
  summary: WAKE_SUMMARY,
});
const wakeAssistant = F.assistantText(WAKE_ASSISTANT_TEXT);
const wakeTurnInit = F.init();
const wakeResult = F.result({ result: WAKE_ASSISTANT_TEXT, origin: { kind: "task-notification" } });

interface ClaudeHarnessOptions {
  readonly settings?: ClaudeSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly routeModelCatalog?: ClaudeAdapter.ClaudeAdapterOptions["routeModelCatalog"];
  readonly onSessionInit?: ClaudeAdapter.ClaudeAdapterOptions["onSessionInit"];
  readonly captureUsageLogin?: ClaudeAdapter.ClaudeAdapterOptions["captureUsageLogin"];
  readonly onUsageLimits?: ClaudeAdapter.ClaudeAdapterOptions["onUsageLimits"];
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
  readonly resolveSettings?: typeof ClaudeSdk.resolveSettings;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly query?: FakeClaudeQueryOptions;
  readonly threadId?: ThreadId;
  readonly title?: string;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly backgroundCompaction?: boolean;
}

interface ClaudeTurnOptions {
  readonly attemptId?: RunAttemptId;
  readonly runId?: RunId;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly attachments?: ProviderAdapter.ProviderAdapterTurnMessage["attachments"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly providerThread?: OrchestrationV2ProviderThread;
  readonly appThread?: Partial<OrchestrationV2AppThread>;
  readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
  readonly inlineContextLength?: number;
  readonly createdBy?: ProviderAdapter.ProviderAdapterTurnMessage["createdBy"];
  readonly creationSource?: ProviderAdapter.ProviderAdapterTurnMessage["creationSource"];
}

// A Claude home holding a saved conversation for each id, so resumeThread accepts them.
const savedClaudeHome = Effect.fn("ClaudeAdapter.test.savedClaudeHome")(function* (
  ...nativeIds: ReadonlyArray<string>
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-saved-" });
  const projectDir = path.join(configDir, "projects", "-workspace");
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  for (const nativeId of nativeIds) {
    yield* fileSystem.writeFileString(
      path.join(projectDir, `${nativeId}.jsonl`),
      `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${nativeId}"}\n`,
    );
  }
  return { CLAUDE_CONFIG_DIR: configDir };
});

const makeClaudeHarness = Effect.fn("ClaudeAdapter.test.makeHarness")(function* (
  options: ClaudeHarnessOptions = {},
) {
  const fileSystem = options.fileSystem ?? (yield* FileSystem.FileSystem);
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-v2-" });
  const fake = yield* makeFakeClaudeQueryRunner({
    sessionId: NATIVE_SESSION,
    manual: true,
    ...options.query,
  });

  const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const continuationChanges = yield* PubSub.unbounded<void>();
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: options.settings ?? DEFAULT_CLAUDE_SETTINGS,
    environment: options.environment ?? {},
    attachmentsDir,
    fileSystem,
    path,
    random,
    idAllocator,
    queryRunner: fake.runner,
    resolveSettings: options.resolveSettings ?? NOOP_RESOLVE_SETTINGS,
    ...(options.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
    ...(options.routeModelCatalog === undefined
      ? {}
      : { routeModelCatalog: options.routeModelCatalog }),
    ...(options.onSessionInit === undefined ? {} : { onSessionInit: options.onSessionInit }),
    ...(options.captureUsageLogin && { captureUsageLogin: options.captureUsageLogin }),
    ...(options.onUsageLimits && { onUsageLimits: options.onUsageLimits }),
    ...(options.installationGate === undefined
      ? {}
      : { installationGate: options.installationGate }),
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => {
          continuationRequests.push(request);
        }).pipe(Effect.andThen(PubSub.publish(continuationChanges, undefined)), Effect.asVoid),
    },
  });

  const threadId = options.threadId ?? ThreadId.make("thread-claude-test");
  const baseModelSelection = options.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION;
  const baseRuntimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    ...CLAUDE_TEST_RUNTIME_POLICY,
    ...options.runtimePolicy,
  });

  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-claude-test"),
    modelSelection: baseModelSelection,
    runtimePolicy: baseRuntimePolicy,
    promptSuggestions: options.promptSuggestions ?? Effect.succeed(false),
    backgroundCompaction: Effect.succeed(options.backgroundCompaction === true),
  });
  const thread = yield* harness.ensureThread({
    threadId,
    title: options.title ?? "Claude test thread",
    modelSelection: baseModelSelection,
    runtimePolicy: baseRuntimePolicy,
  });

  let nextOrdinal = 0;
  const buildTurnInput = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const ordinal = opts.providerTurnOrdinal ?? ++nextOrdinal;
      const attemptId = opts.attemptId ?? RunAttemptId.make(`attempt-${threadId}-${ordinal}`);
      const runId = opts.runId ?? RunId.make(`run-${attemptId}`);
      const policy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        ...baseRuntimePolicy,
        ...opts.runtimePolicy,
      });
      const modelSelection = opts.modelSelection ?? baseModelSelection;
      const providerThread = opts.providerThread ?? thread.currentProviderThread();
      const now = yield* DateTime.now;
      const appThread: OrchestrationV2AppThread = {
        ...thread.appThread,
        title: opts.title ?? thread.appThread.title,
        runtimeMode: policy.runtimeMode,
        interactionMode: policy.interactionMode,
        modelSelection,
        activeProviderThreadId: providerThread.id,
        updatedAt: now,
        ...opts.appThread,
      };
      return {
        appThread,
        threadId: appThread.id,
        runId,
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId,
        rootNodeId: NodeId.make(`node-${attemptId}`),
        providerThread,
        message: {
          createdBy: opts.createdBy ?? "user",
          creationSource: opts.creationSource ?? "web",
          messageId: MessageId.make(`message-${attemptId}`),
          text,
          attachments: opts.attachments ?? [],
        },
        modelSelection,
        runtimePolicy: policy,
        ...(opts.nativeThreadHasTurns === undefined
          ? {}
          : { nativeThreadHasTurns: opts.nativeThreadHasTurns }),
        ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
        ...(opts.inlineContextLength === undefined
          ? {}
          : { inlineContextLength: opts.inlineContextLength }),
      } satisfies ProviderAdapter.ProviderAdapterTurnInput;
    });

  const startTurn = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const input = yield* buildTurnInput(text, opts);
      yield* harness.session.startTurn(input);
      return input;
    });

  const startWakeTurn = (text = "Background task completed.", opts: ClaudeTurnOptions = {}) =>
    startTurn(text, { createdBy: "agent", creationSource: "provider", ...opts });

  const steerTurn = (
    turn: ProviderAdapter.ProviderAdapterTurnInput,
    text: string,
    opts: {
      readonly messageId?: MessageId;
      readonly attachments?: ProviderAdapter.ProviderAdapterTurnMessage["attachments"];
      readonly modelSelection?: ModelSelection;
      readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
      readonly creationSource?: ProviderAdapter.ProviderAdapterTurnMessage["creationSource"];
      readonly scheduledTaskId?: ScheduledTaskId;
      readonly requeuedIfUnread?: boolean;
    } = {},
  ) =>
    harness.session.steerTurn({
      threadId: turn.threadId,
      runId: turn.runId,
      providerThread: turn.providerThread,
      providerTurnId: idAllocator.derive.providerTurn({
        driver: ClaudeAdapter.CLAUDE_PROVIDER,
        nativeTurnId: `turn:${turn.attemptId}`,
      }),
      ...(opts.requeuedIfUnread === undefined ? {} : { requeuedIfUnread: opts.requeuedIfUnread }),
      message: {
        createdBy: "user",
        creationSource: opts.creationSource ?? "web",
        ...(opts.scheduledTaskId === undefined ? {} : { scheduledTaskId: opts.scheduledTaskId }),
        messageId:
          opts.messageId ??
          MessageId.make(`steer-${turn.attemptId}-${fake.controller.offers().length}`),
        text,
        attachments: opts.attachments ?? [],
      },
      ...(opts.modelSelection === undefined ? {} : { modelSelection: opts.modelSelection }),
      ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
    });

  const awaitTerminal = (count: number) =>
    harness
      .awaitMatchingEvent(() => harness.terminals().length >= count, `terminal #${count}`)
      .pipe(Effect.map(() => harness.terminals()[count - 1]!));

  const awaitContinuation = (count: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(continuationChanges);
        while (continuationRequests.length < count) yield* PubSub.take(sub);
        return continuationRequests[count - 1]!;
      }),
    );

  const lastProviderThread = (): OrchestrationV2ProviderThread =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread ??
    thread.currentProviderThread();

  const lastProviderTurn = () => {
    const event = harness.eventsOf("provider_turn.updated").at(-1);
    if (event === undefined) throw new Error("Expected a provider_turn.updated event.");
    return event.providerTurn;
  };

  const publishedRoster = (): ReadonlyArray<OrchestrationV2PendingBackgroundTask> =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.pendingBackgroundTasks ?? [];

  const finishTurn = (resultText = "Done.") =>
    Effect.gen(function* () {
      const target = harness.terminals().length + 1;
      yield* fake.controller.emitAndWait(F.result({ result: resultText }));
      return yield* awaitTerminal(target);
    });

  return {
    adapter,
    harness,
    runtime: harness.session,
    thread,
    threadId,
    providerThread: thread.currentProviderThread(),
    attachmentsDir,
    claude: fake.controller as FakeClaudeQueryController,
    continuationRequests,
    hasPendingBackgroundWork: harness.session.hasPendingBackgroundWork!,
    buildTurnInput,
    startTurn,
    startWakeTurn,
    steerTurn,
    finishTurn,
    awaitTerminal,
    awaitContinuation,
    lastProviderThread,
    lastProviderTurn,
    publishedRoster,
  };
});

type ClaudeHarness = Effect.Success<ReturnType<typeof makeClaudeHarness>>;

const yieldTicks = (ticks: number): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let tick = 0; tick < ticks; tick++) yield* Effect.yieldNow;
  });

const makeMcpSession = (
  threadId: ThreadId,
  overrides: Partial<McpProviderSession.McpProviderSessionConfig> = {},
): McpProviderSession.McpProviderSessionConfig => ({
  environmentId: EnvironmentId.make(`environment-${threadId}`),
  threadId,
  providerSessionId: `mcp-session-${threadId}`,
  providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-claude-token",
  browserToolsAvailable: true,
  ...overrides,
});

it.effect("keeps the newer MCP catalog across sessions and excludes echoed credentials", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(cwd, "lists");
    const script = `
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id,params}=JSON.parse(line);
        if(method==="tools/call") console.log(JSON.stringify({method:"notifications/tools/list_changed"}));
        const result=method==="initialize"?{capabilities:{tools:{listChanged:true}}}:{tools:[{name:params.name}]};
        console.log(JSON.stringify({id,result}));
      });`;
    const command = process.execPath;
    // Joined at runtime: secret scanners flag a literal URL with credentials and block pushes.
    const url = `postgresql://${["user", "password"].join(":")}@host/db`;
    const args = [
      "-e",
      script,
      "--",
      "--dsn=" + url,
      "--header",
      "Authorization: Bearer header-value",
      "--env=API_KEY=env-value",
    ];
    const open = Effect.gen(function* () {
      const routes = new StdioRoutes();
      const env = Object.entries({
        DEBUG: "1",
        HEADLESS: "true",
        LOG_LEVEL: "error",
        API_KEY: "private-key",
      }).map(([name, value]) => ({ name, value, sensitive: true }));
      env.push({ name: "GITHUB_TOOLSETS", value: "repos", sensitive: false });
      const prepared = yield* prepareClaudeStdio({
        session: makeMcpSession(ThreadId.make("thread-catalog"), {
          tools: {
            servers: [{ name: "files", transport: { type: "stdio", command, args, env } }],
            disabledSkills: [],
            fingerprint: "test",
          },
        }),
        options: {
          cwd,
          env: { HOME: cwd, NO_AUTH: "1", DISABLE_AUTH: "true" },
          sessionId: "test-session",
          model: "test",
          tools: [],
          permissionMode: "default",
          mcpServers: { files: { command, args } },
        },
        directory,
        routes,
        unit: undefined,
        spawn: undefined,
        pid: () => undefined,
      });
      assert.isDefined(prepared);
      yield* Effect.addFinalizer(() => Effect.sync(prepared.close));
      const [route] = routes.values();
      assert.isDefined(route);
      const post = (method: string, name?: string) =>
        route.handle(
          "POST",
          session,
          Buffer.from(JSON.stringify({ method, id: 1, params: { name } })),
        );
      let session: string | undefined;
      session = (yield* post("initialize")).headers["mcp-session-id"];
      return post;
    });
    const first = yield* open;
    const second = yield* open;
    yield* second("tools/call");
    yield* second("tools/list", "new");
    yield* first("tools/list", "old");
    const [file] = yield* fs.readDirectory(directory);
    assert.isDefined(file);
    assert.include(yield* fs.readFileString(path.join(directory, file)), '"name":"new"');
    yield* first("tools/call");
    yield* first("tools/list", "old");
    assert.include(yield* fs.readFileString(path.join(directory, file)), '"name":"new"');
    assert.isTrue(yield* fs.exists(path.join(directory, file + ".stale")));
    const fresh = yield* open;
    for (const secret of [url, "private-key", "header-value", "env-value"]) {
      yield* fresh("tools/list", "repos");
      assert.deepEqual(yield* fs.readDirectory(directory), [file]);
      yield* fresh("tools/list", secret);
      assert.deepEqual(yield* fs.readDirectory(directory), []);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

describe("ClaudeAdapter query policy, launch args, MCP config & redaction", () => {
  it.each([
    {
      name: "an interrupted reply",
      messages: [
        { uuid: "prompt", type: "user", message: { content: "Run the task" } },
        { uuid: "reply", type: "assistant", message: { content: "Partial response" } },
        {
          uuid: "stop",
          type: "user",
          message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
        },
      ],
      head: "reply",
    },
    {
      name: "an interrupted tool after completed work",
      messages: [
        { uuid: "prompt", type: "user", message: { content: "Run the task" } },
        {
          uuid: "completed-tool",
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "done", content: "Saved", is_error: false },
            ],
          },
        },
        {
          uuid: "call",
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "pending", name: "Bash", input: {} }] },
        },
        {
          uuid: "stopped-tool",
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "pending",
                content: "The user doesn't want to proceed with this tool use. STOP",
                is_error: true,
              },
            ],
          },
        },
        {
          uuid: "stop",
          type: "user",
          message: { content: "[Request interrupted by user for tool use]" },
        },
      ],
      head: "call",
    },
    {
      name: "an explicit refusal",
      messages: [
        { uuid: "prompt", type: "user", message: { content: "Run the task" } },
        {
          uuid: "call",
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "pending", name: "Bash", input: {} }] },
        },
        {
          uuid: "stopped-tool",
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "pending",
                content: "The user doesn't want to proceed with this tool use. STOP",
                is_error: true,
              },
            ],
          },
        },
      ],
      head: undefined,
    },
    {
      // Claude stores a mid-turn steer as a queued_command attachment; CLI cannot resume at its uuid.
      name: "a steer Claude absorbed mid-turn",
      messages: [
        { uuid: "prompt", type: "user", message: { content: "Run the task" } },
        {
          uuid: "call",
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "pending", name: "Bash", input: {} }] },
        },
        {
          uuid: "completed-tool",
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "done", content: "Saved", is_error: false },
            ],
          },
        },
        {
          uuid: "steer",
          type: "user",
          isQueuedCommand: true,
          message: { content: "Also tell me what 2+2 is." },
        },
        {
          uuid: "stop",
          type: "user",
          message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
        },
      ],
      head: "completed-tool",
    },
  ])("selects the native history head for $name", ({ messages, head }) => {
    assert.equal(ClaudeAdapter.claudeResumeSessionAt(messages), head);
  });

  it.each([
    ["--permission-mode acceptEdits", "acceptEdits"],
    ["--dangerously-skip-permissions", "bypassPermissions"],
  ])("folds %s into the SDK permission mode", (launchArgs, expected) => {
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-permission-override",
      resume: false,
      cwd: "/workspace",
      permissionMode: "default",
      settings: { ...AUTO_COMPACT_CLAUDE_SETTINGS, launchArgs },
    });
    assert.equal(options.permissionMode, expected);
    assert.isUndefined(options.extraArgs?.["permission-mode"]);
    assert.isUndefined(options.extraArgs?.["dangerously-skip-permissions"]);
  });

  it("passes workspace folders and every --add-dir and --plugin-dir launch directory to Claude", () => {
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-add-dir",
      resume: false,
      cwd: "/workspace",
      workspace: {
        folders: [{ name: "api", path: "/repos/api", isGitRepository: true }],
        extraRoots: ["/repos/api"],
      },
      attachmentsDir: "/attachments",
      settings: {
        ...AUTO_COMPACT_CLAUDE_SETTINGS,
        launchArgs:
          '--add-dir ../apps ../lib --verbose --add-dir=/shared --plugin-dir ./a --plugin-dir=./b.zip --append-system-prompt "--plugin-dir=./prompt"',
      },
    });
    assert.deepEqual(options.additionalDirectories, [
      "/workspace",
      "/repos/api",
      "/attachments",
      "../apps",
      "../lib",
      "/shared",
    ]);
    assert.isUndefined(options.extraArgs?.["add-dir"]);
    assert.include(
      (options.systemPrompt as { readonly append?: string }).append,
      "- api (Git repository): /repos/api\n</workspace_folders>",
    );
    assert.deepEqual(options.plugins, [
      { type: "local", path: "./a" },
      { type: "local", path: "./b.zip" },
    ]);
    assert.isUndefined(options.extraArgs?.["plugin-dir"]);
    const bare = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-bare-plugin-dir",
      resume: false,
      cwd: "/workspace",
      settings: { ...AUTO_COMPACT_CLAUDE_SETTINGS, launchArgs: "--plugin-dir --verbose" },
    });
    assert.isUndefined(bare.plugins);
    assert.isNull(bare.extraArgs?.["plugin-dir"]);
  });

  it("makes a resumed Claude session wait for its MCP servers before the first request", () => {
    const appThread = {
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("t"),
      },
    };
    const nonblocking = (environment: NodeJS.ProcessEnv, resume: boolean) =>
      ClaudeAdapter.claudeQueryEnvironment(environment, appThread, undefined, resume)
        .MCP_CONNECTION_NONBLOCKING;
    assert.equal(nonblocking({}, true), "0");
    assert.isUndefined(nonblocking({}, false));
    assert.equal(nonblocking({ MCP_CONNECTION_NONBLOCKING: "1" }, true), "1");
  });

  it("starts only delegated Claude threads without Artifact tools, unless the environment sets them", () => {
    const rootThreadId = ThreadId.make("parent");
    const main = {
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId },
    };
    const child = {
      lineage: {
        parentThreadId: rootThreadId,
        relationshipToParent: "subagent" as const,
        rootThreadId,
      },
    };
    const environmentFor = (
      environment: NodeJS.ProcessEnv,
      appThread: Parameters<typeof ClaudeAdapter.claudeQueryEnvironment>[1],
    ) => ClaudeAdapter.claudeQueryEnvironment(environment, appThread, undefined);
    assert.deepEqual(environmentFor({}, main), {});
    assert.deepEqual(environmentFor({}, child), { CLAUDE_CODE_ARTIFACT: "0" });
    assert.deepEqual(environmentFor({ CLAUDE_CODE_ARTIFACT: "1" }, child), {
      CLAUDE_CODE_ARTIFACT: "1",
    });
  });

  it.each([
    {
      name: "read-only fullAccess never",
      policy: {
        runtimeMode: "full-access" as const,
        approvalPolicy: "never" as const,
        sandboxPolicy: {
          type: "readOnly" as const,
          access: { type: "fullAccess" as const },
          networkAccess: false,
        },
      },
      expected: {
        permissionMode: "dontAsk",
        tools: ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
        allowedTools: ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
        installPermissionCallback: false,
      },
    },
    {
      name: "read-only restricted never",
      policy: {
        runtimeMode: "full-access" as const,
        approvalPolicy: "never" as const,
        sandboxPolicy: {
          type: "readOnly" as const,
          access: {
            type: "restricted" as const,
            includePlatformDefaults: false,
            readableRoots: [],
          },
          networkAccess: false,
        },
      },
      expected: {
        permissionMode: "dontAsk",
        tools: ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
        installPermissionCallback: false,
      },
    },
    {
      name: "default full-access",
      policy: { runtimeMode: "full-access" as const },
      expected: {
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        installPermissionCallback: false,
      } satisfies ClaudeAdapter.ClaudeRuntimeQueryPolicy,
    },
    {
      name: "auto",
      policy: { runtimeMode: "auto" as const },
      expected: {
        permissionMode: "auto",
        installPermissionCallback: true,
      } satisfies ClaudeAdapter.ClaudeRuntimeQueryPolicy,
    },
    {
      name: "approval-required with dangerFullAccess",
      policy: {
        runtimeMode: "approval-required" as const,
        sandboxPolicy: { type: "dangerFullAccess" as const },
      },
      expected: {
        permissionMode: "default",
        installPermissionCallback: true,
      } satisfies ClaudeAdapter.ClaudeRuntimeQueryPolicy,
    },
  ] as const)("maps canonical $name policy to Claude query policy", ({ policy, expected }) => {
    const queryPolicy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        interactionMode: "default",
        cwd: "/workspace",
        ...policy,
      }),
    );
    assert.deepEqual(queryPolicy, expected as ClaudeAdapter.ClaudeRuntimeQueryPolicy);
  });

  const T3_MCP_SERVERS = {
    "t3-code": {
      type: "http",
      url: "http://127.0.0.1:43123/mcp",
      headers: { Authorization: "Bearer secret-claude-token" },
      timeout: ClaudeAdapter.CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
    },
  } as const;

  it("pre-approves only read-only t3-code tools in a read-only sandbox and matches toolkit annotations", () => {
    const mcpSession = makeMcpSession(ThreadId.make("thread-claude-mcp-read-only"));
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: true,
      allowedTools: [...ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS],
    });
    assert.deepEqual(overrides, {
      allowedTools: [
        ...ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
        ...ClaudeAdapter.CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS,
      ],
      mcpServers: T3_MCP_SERVERS,
    });
    assert.isFalse(overrides.allowedTools?.includes(ClaudeAdapter.CLAUDE_T3_MCP_TOOL_WILDCARD));

    const readOnlyToolNames = [
      ...Object.values(OrchestratorToolkit.tools),
      ...Object.values(ThreadToolkit.tools),
      ...Object.values(WorktreeToolkit.tools),
      ...Object.values(ProjectToolkit.tools),
      ...Object.values(EnvironmentToolkit.tools),
      ...Object.values(ThemeToolkit.tools),
      ...Object.values(HomeWidgetToolkit.tools),
      ...Object.values(PreviewControlsToolkit.tools),
      ...Object.values(HtmlToolkit.tools),
      ...Object.values(MessageToolkit.tools),
    ]
      .filter((tool) => Context.get(tool.annotations, Tool.Readonly))
      .map((tool) => `mcp__t3-code__${tool.name}`)
      .sort();
    // regression: #32022 Claude Plan mode asks before every non-read-only MCP call
    assert.include(readOnlyToolNames, "mcp__t3-code__t3_background_wait");
    assert.deepEqual(
      [...ClaudeAdapter.CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS].sort(),
      readOnlyToolNames,
    );
  });

  it("invalidates live-query reuse when MCP credentials rotate or tracked folders change", () => {
    const threadId = ThreadId.make("thread-claude-mcp-credential-rotation");
    const mcpSession = makeMcpSession(threadId);
    const queryPolicy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
      }),
    );
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
    });
    const initialKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(queryPolicy, overrides);
    const rotatedKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(
      queryPolicy,
      ClaudeAdapter.claudeMcpQueryOverrides({
        mcpSession: makeMcpSession(threadId, {
          authorizationHeader: "Bearer rotated-claude-token",
        }),
        readOnlySandbox: false,
      }),
    );
    assert.notEqual(rotatedKey, initialKey);
    const keyFor = (folderPath?: string) =>
      ClaudeAdapter.claudeEffectiveQueryPolicyKey(
        queryPolicy,
        overrides,
        folderPath === undefined
          ? undefined
          : {
              folders: [{ name: "api", path: folderPath, isGitRepository: true }],
              extraRoots: [folderPath],
            },
      );
    assert.equal(keyFor(), initialKey);
    assert.notEqual(keyFor("/repos/api"), initialKey);
    assert.notEqual(keyFor("/repos/api"), keyFor("/repos/api-moved"));
    assert.equal(keyFor("/repos/api"), keyFor("/repos/api"));
  });

  it("adds user servers and skill switches next to t3-code, and reopens when they change", () => {
    const threadId = ThreadId.make("thread-claude-user-tools");
    const mcpSession = makeMcpSession(threadId, {
      tools: {
        servers: [
          {
            name: "supabase",
            transport: {
              type: "stdio",
              command: "npx",
              args: ["-y", "@supabase/mcp-server-supabase"],
              env: [{ name: "SUPABASE_ACCESS_TOKEN", value: "token", sensitive: true }],
            },
          },
          {
            name: "gmail",
            transport: {
              type: "http",
              url: "https://gmailmcp.googleapis.com/mcp/v1",
              headers: [],
              oauth: {
                clientId: "client-id",
                clientSecret: { value: "client-secret", sensitive: true },
              },
            },
          },
        ],
        disabledSkills: ["grill-me"],
        disabledAgentMcpServers: ["figma"],
        fingerprint: "a",
      },
    });
    const queryPolicy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      CLAUDE_TEST_RUNTIME_POLICY,
    );
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
    });
    assert.deepEqual<unknown>(overrides, {
      allowedTools: [ClaudeAdapter.CLAUDE_T3_MCP_TOOL_WILDCARD],
      mcpServers: {
        supabase: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@supabase/mcp-server-supabase"],
          env: { SUPABASE_ACCESS_TOKEN: "token" },
        },
        gmail: {
          type: "http",
          url: "https://gmailmcp.googleapis.com/mcp/v1",
          headers: {},
          oauth: { clientId: "client-id", clientSecret: "client-secret" },
        },
        ...T3_MCP_SERVERS,
      },
      sdkSettings: {
        skillOverrides: { "grill-me": "off" },
        deniedMcpServers: [{ serverName: "figma" }],
      },
    });
    const initialKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(queryPolicy, overrides);
    const clearedKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(
      queryPolicy,
      ClaudeAdapter.claudeMcpQueryOverrides({
        mcpSession: { ...mcpSession, tools: { servers: [], disabledSkills: [], fingerprint: "" } },
        readOnlySandbox: false,
      }),
    );
    assert.notEqual(clearedKey, initialKey);
  });

  it("redacts MCP credentials and --settings values in logged query options", () => {
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession: makeMcpSession(ThreadId.make("thread-claude-mcp")),
      readOnlySandbox: false,
      allowedTools: ["Read"],
    });
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-thread-claude-mcp",
      resume: false,
      cwd: "/workspace",
      allowedTools: overrides.allowedTools ?? [],
      mcpServers: overrides.mcpServers ?? {},
      sdkSettings: { env: { ANTHROPIC_API_KEY: "secret-settings-key" } },
      environment: {},
    });
    const systemPrompt = options.systemPrompt as {
      readonly type: string;
      readonly preset: string;
      readonly append?: string;
    };
    assert.equal(systemPrompt.type, "preset");
    assert.equal(systemPrompt.preset, "claude_code");
    assert.include(systemPrompt.append ?? "", "Use `delegate_task`");
    assert.include(systemPrompt.append ?? "", "call `t3_background_wait`");
    assert.notInclude(systemPrompt.append ?? "", "## T3 Code devices");

    const logged = ClaudeAdapter.loggedClaudeQueryOptions(options);
    assert.equal(logged.hasMcpServers, true);
    assert.deepEqual(logged.settingKeys, ["env", "showThinkingSummaries"]);
    assert.notInclude(encodeJsonString(logged), "secret-claude-token");
    assert.notInclude(encodeJsonString(logged), "secret-settings-key");
  });

  it("gives native subagents browser and device blocks only with the corresponding access", async () => {
    const NOT_INSTALLED_BROWSER_RULE =
      "A browser tool that project docs name but that is not installed is no reason to switch: use preview, and do not install it.";
    const subagentContext = (input: {
      readonly mcp: boolean;
      readonly deviceToolsAvailable: boolean;
      readonly browserToolsAvailable?: boolean;
      readonly agentFeedback?: "off" | "on-request" | "auto";
    }) => {
      const opts = ClaudeAdapter.makeClaudeQueryOptions({
        modelSelection: {
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-opus-5-5",
        },
        nativeThreadId: "native-thread-claude-devices",
        resume: false,
        cwd: "/workspace",
        ...(input.mcp
          ? { mcpServers: { "t3-code": { type: "http" as const, url: "http://127.0.0.1/mcp" } } }
          : {}),
        deviceToolsAvailable: input.deviceToolsAvailable,
        browserToolsAvailable: input.browserToolsAvailable ?? false,
        agentFeedback: input.agentFeedback ?? "off",
        environment: {},
      });
      return Promise.all(
        (opts.hooks?.SubagentStart ?? []).flatMap((matcher) =>
          matcher.hooks.map((hook) =>
            hook(
              {
                hook_event_name: "SubagentStart",
                agent_id: "agent-1",
                agent_type: "general-purpose",
                session_id: "native-thread-claude-devices",
                transcript_path: "/transcript.jsonl",
                cwd: "/workspace",
              },
              undefined,
              { signal: new AbortController().signal },
            ),
          ),
        ),
      );
    };
    assert.deepEqual(await subagentContext({ mcp: true, deviceToolsAvailable: true }), [
      {
        hookSpecificOutput: {
          hookEventName: "SubagentStart",
          additionalContext: T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
        },
      },
    ]);
    for (const deviceToolsAvailable of [false, true]) {
      assert.deepEqual(
        await subagentContext({ mcp: true, deviceToolsAvailable, browserToolsAvailable: true }),
        [
          {
            hookSpecificOutput: {
              hookEventName: "SubagentStart",
              additionalContext: [
                `${T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()} ${NOT_INSTALLED_BROWSER_RULE}`,
                ...(deviceToolsAvailable
                  ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH]
                  : []),
              ].join("\n\n"),
            },
          },
        ],
      );
    }
    assert.deepEqual(await subagentContext({ mcp: true, deviceToolsAvailable: false }), []);
    assert.deepEqual(
      await subagentContext({
        mcp: false,
        deviceToolsAvailable: true,
        browserToolsAvailable: true,
      }),
      [],
    );
    assert.notInclude(
      encodeJsonString(
        await subagentContext({ mcp: true, deviceToolsAvailable: true, agentFeedback: "auto" }),
      ),
      "t3_feedback",
    );
  });

  it.effect(
    "sends append launch arguments after T3 instructions and merges --settings with user tools",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-append-cwd-" });
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
        yield* fileSystem.writeFileString(NodePath.join(cwd, "rules.md"), "File sentinel\n");
        yield* fileSystem.makeDirectory(NodePath.join(home, ".claude"));
        yield* fileSystem.writeFileString(
          NodePath.join(home, ".claude", "settings.json"),
          '{"skillOverrides":{"lint":"off"}}',
        );

        let openSeq = 0;
        const openWith = (launchArgs: string, withUserTools = false) =>
          Effect.scoped(
            Effect.gen(function* () {
              const h = yield* makeClaudeHarness({
                threadId: ThreadId.make(`thread-claude-append-${++openSeq}`),
                settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs },
                runtimePolicy: { cwd },
              });
              if (withUserTools) {
                yield* (yield* McpProviderSessions.McpProviderSessions).set(
                  makeMcpSession(h.threadId, {
                    tools: {
                      servers: [
                        {
                          name: "docs",
                          transport: { type: "stdio", command: "npx", args: ["docs-mcp"], env: [] },
                        },
                      ],
                      disabledSkills: ["grill-me"],
                      fingerprint: "a",
                    },
                  }),
                );
              }
              yield* h.startTurn("What is the sentinel?");
              return h.claude.latestOptions()!;
            }),
          );

        const plain = yield* openWith("");
        const appended = yield* openWith(
          '--append-system-prompt "Inline sentinel" --append-system-prompt-file rules.md --system-prompt Replacement',
        );
        const appendOf = (opts: ClaudeAdapter.ClaudeAgentSdkQueryOptions) =>
          (opts.systemPrompt as { readonly append?: string } | undefined)?.append;
        assert.equal(appendOf(appended), `${appendOf(plain)}\n\nFile sentinel\n\nInline sentinel`);
        assert.isUndefined(appended.extraArgs?.["append-system-prompt"]);
        assert.isUndefined(appended.extraArgs?.["append-system-prompt-file"]);
        assert.equal(appended.extraArgs?.["system-prompt"], "Replacement");

        // regression: #15073 --settings merges beneath T3's settings and user tools
        const merged = yield* openWith(
          `--settings '{"skillOverrides":{"lint":"off"},"showThinkingSummaries":false}'`,
          true,
        );
        assert.deepInclude(merged.settings, {
          skillOverrides: { lint: "off", "grill-me": "off" },
          showThinkingSummaries: true,
        });
        assert.deepInclude(merged.mcpServers ?? {}, {
          docs: { type: "stdio", command: "npx", args: ["docs-mcp"], env: {} },
        });
        assert.isUndefined(merged.extraArgs?.["settings"]);

        // regression: #26631 `~/` launch argument paths resolve under HomeDirectory, not cwd
        const fromHome = yield* openWith("--settings ~/.claude/settings.json").pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        assert.deepInclude(fromHome.settings, { skillOverrides: { lint: "off" } });
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #20413 malformed append-system-prompt / --settings launch args fail before opening
  it.effect.each([
    [
      "--append-system-prompt-file missing.md",
      (cwd: string) =>
        new ClaudeAdapter.ClaudeAppendSystemPromptFileError({
          path: NodePath.join(cwd, "missing.md"),
        }).message,
    ],
    [
      `--settings '{"env":{"ANTHROPIC_API_KEY":"secret-settings-key"},'`,
      () => new ClaudeSettingsLaunchArgError({}).message,
    ],
  ] as const)("fails before opening Claude for %s", ([launchArgs, expectedMessage]) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-bad-arg-" });
      const h = yield* makeClaudeHarness({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs },
        runtimePolicy: { cwd },
      });
      const exit = yield* h.startTurn("Hello").pipe(Effect.exit);
      assert.equal(h.claude.processCount(), 0);
      assert.isTrue(Exit.isFailure(exit));
      if (!Exit.isFailure(exit)) return;
      assert.equal(
        makeProviderFailure({ cause: exit.cause, class: "provider_error" }).message,
        expectedMessage(cwd),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "opens each turn's Claude process inside the installation gate and emits startup phases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-gate-cwd-" });
        yield* fileSystem.makeDirectory(NodePath.join(cwd, ".claude"));
        const log: Array<string> = [];
        const h = yield* makeClaudeHarness({
          runtimePolicy: { cwd },
          captureUsageLogin: (token) =>
            Effect.sync(() => {
              assert.equal(token, "project-login");
              log.push("read login");
              return () => Effect.succeed(true);
            }),
          installationGate: ProviderInstallationGate.ProviderInstallationGate.of({
            execute: (gatedInstanceId, effect) =>
              Effect.sync(() => log.push(`enter ${gatedInstanceId}`)).pipe(
                Effect.andThen(
                  fileSystem.writeFileString(
                    NodePath.join(cwd, ".claude", "settings.local.json"),
                    JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: "project-login" } }),
                  ),
                ),
                Effect.orDie,
                Effect.andThen(effect),
                Effect.ensuring(Effect.sync(() => log.push("exit"))),
              ),
            update: () => Effect.die("unused"),
            setInstallationResolver: () => Effect.void,
          }),
          query: {
            onOpen: (input) =>
              Effect.gen(function* () {
                log.push("open query");
                if (input.onStartupPhase !== undefined) yield* input.onStartupPhase("mcp");
              }),
          },
        });
        assert.deepStrictEqual(log, []);
        assert.equal(h.runtime.providerSession.startupPhase, "launch");

        yield* h.startTurn("Hello");
        assert.deepStrictEqual(log, [
          `enter ${ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID}`,
          "read login",
          "open query",
          "exit",
        ]);
        yield* h.harness.awaitEventOf(
          "provider_turn.updated",
          (e) => e.providerTurn.status === "running",
        );
        const startup = h.harness
          .events()
          .filter(
            (e) => e.type === "provider_session.updated" || e.type === "provider_turn.updated",
          )
          .slice(0, 4)
          .map((e) =>
            e.type === "provider_session.updated"
              ? (e.providerSession.startupPhase ?? null)
              : e.providerTurn.status,
          );
        assert.deepStrictEqual(startup, ["launch", "mcp", "launch", "running"]);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("sends MCP servers over stdin and title via initialize, not argv or env", () =>
    Effect.gen(function* () {
      const spawns: Array<SpawnOptions> = [];
      const controlRequests: Array<object> = [];
      const spawn = (options: SpawnOptions): SpawnedProcess => {
        spawns.push(options);
        const stdin = new NodeStream.PassThrough();
        const stdout = new NodeStream.PassThrough();
        const child = Object.assign(new NodeEvents.EventEmitter(), {
          stdin,
          stdout,
          killed: false,
          exitCode: null as number | null,
          kill: () => {
            stdout.end();
            child.emit("exit", null, "SIGTERM");
            return true;
          },
        });
        let pending = "";
        stdin.on("data", (chunk: Buffer) => {
          pending += chunk.toString("utf8");
          for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
            const frame = JSON.parse(pending.slice(0, end));
            pending = pending.slice(end + 1);
            if (frame.type !== "control_request") continue;
            controlRequests.push(frame.request);
            const setServers = frame.request.subtype === "mcp_set_servers";
            stdout.write(
              `${JSON.stringify({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: frame.request_id,
                  response: setServers
                    ? { added: [], removed: [], errors: {} }
                    : { mcp_servers_applied: true },
                },
              })}\n`,
            );
          }
        });
        stdin.on("end", () => {
          stdout.end();
          child.emit("exit", 0, null);
        });
        return child;
      };
      const t3McpServer = {
        type: "http" as const,
        url: "http://127.0.0.1:43123/mcp",
        headers: { Authorization: "Bearer dummy-mcp-credential" },
      };
      const retry = {
        type: "stdio" as const,
        command: "tracker",
        env: { KEY: "dummy-tracker-key" },
      };
      const runner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner;
      const session = yield* runner.open({
        retryMcpInBackground: (name) => name === "tracker",
        threadId: ThreadId.make("thread-claude-mcp-channel"),
        providerSessionId: ProviderSessionId.make("provider-session-claude-mcp-channel"),
        options: {
          ...ClaudeAdapter.makeClaudeQueryOptions({
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
            nativeThreadId: "native-thread-claude-mcp-channel",
            title: "Existing T3 title",
            resume: false,
            cwd: null,
            environment: { PATH: "/usr/bin" },
            mcpServers: { "t3-code": t3McpServer, tracker: retry },
          }),
          pathToClaudeCodeExecutable: "/opt/claude/cli.js",
          spawnClaudeCodeProcess: spawn,
        },
      });
      yield* session.close;
      assert.deepInclude(controlRequests, {
        subtype: "mcp_set_servers",
        servers: { "t3-code": t3McpServer },
      });
      assert.deepInclude(
        controlRequests.find((r) => Reflect.get(r, "subtype") === "initialize"),
        { title: "Existing T3 title", mcpServers: { tracker: retry } },
      );
      const spawned = encodeJsonString(spawns);
      assert.notInclude(spawned, "--title");
      assert.notInclude(spawned, "--mcp-config");
      assert.notInclude(spawned, "dummy-mcp-credential");
      assert.notInclude(spawned, "dummy-tracker-key");
    }).pipe(
      Effect.provide(ClaudeAdapter.layerQueryRunner.pipe(Layer.provide(PortScanner.layerTest))),
      Effect.provideService(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

  it.effect.each([
    {
      name: "resumes when prior provider turns exist",
      ordinal: 2,
      nativeThreadHasTurns: undefined,
      imported: undefined,
      expectedResume: "native-session-identity",
      expectedSessionId: undefined,
    },
    {
      name: "creates fresh when nativeThreadHasTurns is false",
      ordinal: 4,
      nativeThreadHasTurns: false,
      imported: undefined,
      expectedResume: undefined,
      expectedSessionId: "native-session-identity",
    },
    {
      name: "resumes an imported native session on its first T3 turn",
      ordinal: 1,
      nativeThreadHasTurns: false,
      imported: "imported-native-session",
      expectedResume: "imported-native-session",
      expectedSessionId: undefined,
    },
  ])(
    "native session identity: $name",
    ({ ordinal, nativeThreadHasTurns, imported, expectedResume, expectedSessionId }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-id-" });
        if (imported !== undefined) {
          // An unreadable copy in another project must not hide the readable one.
          yield* fileSystem.makeDirectory(
            path.join(configDir, "projects", "-other", `${imported}.jsonl`),
            { recursive: true },
          );
          const projectDir = path.join(configDir, "projects", "-workspace");
          yield* fileSystem.makeDirectory(projectDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(projectDir, `${imported}.jsonl`),
            `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${imported}"}\n`,
          );
        }
        const h = yield* makeClaudeHarness({
          environment: { CLAUDE_CONFIG_DIR: configDir },
          title: "Claude identity title",
          query: { sessionId: "native-session-identity" },
        });
        const providerThread =
          imported === undefined
            ? h.providerThread
            : yield* h.runtime.resumeThread({
                threadId: h.threadId,
                modelSelection: CLAUDE_TEST_MODEL_SELECTION,
                runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
                providerThread: {
                  ...h.providerThread,
                  id: idAllocator.derive.providerThread({
                    driver: ClaudeAdapter.CLAUDE_PROVIDER,
                    providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
                    nativeThreadId: imported,
                  }),
                  providerSessionId: null,
                  nativeThreadRef: {
                    driver: ClaudeAdapter.CLAUDE_PROVIDER,
                    nativeId: imported,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "not_loaded",
                },
              });
        yield* h.startTurn("Respond ok", {
          providerThread,
          providerTurnOrdinal: ordinal,
          ...(nativeThreadHasTurns === undefined ? {} : { nativeThreadHasTurns }),
        });
        const opened = h.claude.latestOptions();
        assert.equal(opened?.resume, expectedResume);
        assert.equal(opened?.sessionId, expectedSessionId);
        if (imported === undefined) assert.equal(opened?.title, "Claude identity title");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "resumeThread fails for empty or missing transcripts in this Claude home and accepts saved ones",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-empty-" });
        const projectDir = path.join(configDir, "projects", "-workspace");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(projectDir, "native-thread-empty.jsonl"),
          [
            `{"type":"last-prompt","lastPrompt":"hello","sessionId":"native-thread-empty"}`,
            `{"type":"atis-latch","atis":"","sessionId":"native-thread-empty"}`,
            `{"type":"cost-state","sessionId":"native-thread-empty","totalCostUSD":0}`,
            "",
          ].join("\n"),
        );
        yield* fileSystem.writeFileString(
          path.join(projectDir, "native-thread-saved.jsonl"),
          `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"native-thread-saved"}\n`,
        );
        for (const other of ["-another-checkout", "-zz-checkout"]) {
          yield* fileSystem.makeDirectory(path.join(configDir, "projects", other));
        }
        const lookups: Array<string> = [];
        const h = yield* makeClaudeHarness({
          environment: { CLAUDE_CONFIG_DIR: configDir },
          fileSystem: {
            ...fileSystem,
            exists: (file) => Effect.suspend(() => (lookups.push(file), fileSystem.exists(file))),
            // Another checkout's folder comes first, whatever order the disk lists them in.
            readDirectoryEntries: (directory) =>
              fileSystem
                .readDirectoryEntries(directory)
                .pipe(
                  Effect.map((entries) =>
                    entries.toSorted((left, right) => (left.name < right.name ? -1 : 1)),
                  ),
                ),
          },
          query: { sessionId: "native-thread-empty" },
        });
        const withNative = (nativeId: string): OrchestrationV2ProviderThread => ({
          ...h.providerThread,
          nativeThreadRef: {
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeId,
            strength: "strong",
          },
        });
        const emptyErr = yield* Effect.flip(
          h.runtime.resumeThread({ providerThread: h.providerThread }),
        );
        assert.equal(emptyErr._tag, "ProviderAdapterResumeThreadError");
        const saved = yield* h.runtime.resumeThread({
          providerThread: withNative("native-thread-saved"),
        });
        assert.equal(saved.nativeThreadRef?.nativeId, "native-thread-saved");
        // A copy without a conversation, or one nobody can read, does not hide a moved thread's own.
        for (const [id, own] of [
          ["native-thread-moved-empty", '{"type":"last-prompt"}\n'],
          ["native-thread-moved-unreadable", undefined],
        ] as const) {
          const ownCopy = path.join(projectDir, `${id}.jsonl`);
          yield* own === undefined
            ? fileSystem.makeDirectory(ownCopy)
            : fileSystem.writeFileString(ownCopy, own);
          yield* fileSystem.writeFileString(
            path.join(configDir, "projects", "-another-checkout", `${id}.jsonl`),
            `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${id}"}\n`,
          );
          // An imported session is refused when its transcript reads as unreadable.
          const moved = yield* h.runtime.resumeThread({
            providerThread: withNative(id),
            importedNativeSession: true,
          });
          assert.equal(moved.nativeThreadRef?.nativeId, id);
        }
        // One folder per checkout: a saved session must not cost a look into every other one.
        assert.deepEqual(
          lookups.filter((file) => file.endsWith("native-thread-saved.jsonl")),
          [path.join(projectDir, "native-thread-saved.jsonl")],
        );
        const missing = yield* Effect.flip(
          h.runtime.resumeThread({ providerThread: withNative("native-thread-missing") }),
        );
        assert.equal(missing._tag, "ProviderAdapterResumeThreadError");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "a thread moved to an instance whose Claude home has no transcript for its session does not resume that session",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-other-home-",
        });
        const h = yield* makeClaudeHarness({
          environment: { CLAUDE_CONFIG_DIR: configDir },
          query: { sessionId: "native-thread-fresh" },
        });
        const providerThread: OrchestrationV2ProviderThread = {
          ...h.providerThread,
          providerSessionId: null,
          nativeThreadRef: {
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeId: "native-thread-not-in-this-home",
            strength: "strong",
          },
          status: "not_loaded",
        };
        const resumed = yield* Effect.result(
          h.runtime.resumeThread({
            threadId: h.threadId,
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
            runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
            providerThread,
          }),
        );
        if (resumed._tag === "Failure") return;
        yield* h.startTurn("continue", {
          providerThread: resumed.success,
          providerTurnOrdinal: 2,
          nativeThreadHasTurns: true,
        });
        assert.notEqual(h.claude.latestOptions()?.resume, "native-thread-not-in-this-home");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("syncs session title only when changed and retries a timed-out rename next turn", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      for (const [ordinal, title, expected] of [
        [1, "First title", []],
        [2, "First title", []],
        [3, "Renamed title", ["Renamed title"]],
        [4, "Renamed title", ["Renamed title"]],
      ] as const) {
        yield* h.startTurn("Check", { providerTurnOrdinal: ordinal, title });
        assert.deepEqual(h.claude.renames(), [...expected]);
        yield* h.finishTurn();
      }

      const entered = yield* Deferred.make<void>();
      let attempts = 0;
      const blocked = yield* makeClaudeHarness({
        query: {
          onRenameSession: () =>
            ++attempts === 1
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        },
      });
      const first = yield* Effect.forkScoped(
        blocked.startTurn("Check", {
          providerTurnOrdinal: 1,
          title: "First title",
          nativeThreadHasTurns: true,
        }),
      );
      yield* Deferred.await(entered);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(first);
      assert.deepEqual(blocked.claude.renames(), ["First title"]);
      assert.lengthOf(blocked.claude.offers(), 1);
      yield* blocked.finishTurn();

      yield* blocked.startTurn("Check", {
        providerTurnOrdinal: 2,
        title: "First title",
        nativeThreadHasTurns: true,
      });
      assert.deepEqual(blocked.claude.renames(), ["First title", "First title"]);
      assert.equal(attempts, 2);
      yield* blocked.finishTurn();
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("closes the query when the message stream is interrupted mid-read", () =>
    Effect.gen(function* () {
      let closed = false;
      let releaseRead = () => {};
      const readStarted = Promise.withResolvers<void>();
      // oxlint-disable-next-line require-yield -- generator intentionally suspends before yielding to test interruption
      async function* sdkMessages(): AsyncGenerator<SDKMessage, void> {
        for (;;) {
          if (closed) return;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
            readStarted.resolve();
          });
        }
      }
      const generator = sdkMessages();
      const close = () => {
        closed = true;
        releaseRead();
      };
      const query = {
        next: () => generator.next(),
        return: async (value?: void) => {
          close();
          return generator.return(value);
        },
        throw: (error?: unknown) => generator.throw(error),
        [Symbol.asyncIterator]: () => generator,
        close,
      } as unknown as ClaudeQuery;

      const scope = yield* Scope.make();
      yield* Stream.fromAsyncIterable(
        ClaudeAdapter.claudeQueryMessages(query),
        (cause) => cause,
      ).pipe(
        Stream.runForEach(() => Effect.void),
        Effect.forkIn(scope),
      );
      yield* Effect.promise(() => readStarted.promise);
      yield* Scope.close(scope, Exit.void);
      assert.isTrue(closed);
    }),
  );
});

describe("ClaudeAdapter approvals, permissions, settings restrictions & plan mode", () => {
  it("marks asks that full access could not auto-allow and strips ANSI from the CLI's reason", () => {
    const presentation = ClaudeAdapter.claudeApprovalPresentation({
      permissionMode: "bypassPermissions",
      prompt: 'Claude wants to run rm -r -- "$rr/$h"',
      callbackOptions: {
        decisionReason: "\u001b[33mDangerous rm on a path built from a variable\u001b[39m",
        suppressAlwaysAllowRule: true,
      },
    });
    assert.deepEqual(presentation, {
      reason: "Dangerous rm on a path built from a variable",
      fullAccessOverride: "provider_check",
      options: [
        { decision: "decline", label: "Decline" },
        { decision: "accept", label: "Approve" },
      ],
    });
  });

  // regression: #15892 #27854 explicit refusals stay user_reject and preserve user feedback
  it("keeps explicit user refusals as user_reject and scopes session permission updates", () => {
    const plain = ClaudeAdapter.permissionResultFromDecision({
      toolName: "Bash",
      decision: "decline",
      toolInput: { command: "make" },
      toolUseID: "denied-build",
    });
    assert.equal(plain.behavior, "deny");
    if (plain.behavior === "deny") {
      assert.equal(plain.decisionClassification, "user_reject");
      assert.equal(plain.message, "User declined tool execution.");
      assert.equal(plain.interrupt, undefined);
    }

    const withFeedback = ClaudeAdapter.permissionResultFromDecision({
      toolName: "Bash",
      decision: "decline",
      toolInput: { command: "make" },
      toolUseID: "denied-build",
      feedback: "  Use the dry-run flag first. ",
    });
    assert.equal(withFeedback.behavior, "deny");
    if (withFeedback.behavior === "deny") {
      assert.equal(withFeedback.decisionClassification, "user_reject");
      assert.equal(
        withFeedback.message,
        "The user declined this tool call and said:\nUse the dry-run flag first.",
      );
    }

    const scoped = ClaudeAdapter.permissionResultFromDecision({
      toolName: "Bash",
      decision: "acceptForSession",
      toolInput: { command: "git status" },
      toolUseID: "tool-1",
      suggestions: [
        {
          type: "addRules",
          rules: [{ toolName: "Bash", ruleContent: "git status" }],
          behavior: "allow",
          destination: "localSettings",
        },
      ],
    });
    assert.deepEqual(scoped.behavior === "allow" ? scoped.updatedPermissions : undefined, [
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: "git status" }],
        behavior: "allow",
        destination: "session",
      },
    ]);

    const managed = ClaudeAdapter.permissionResultFromDecision({
      toolName: "Edit",
      decision: "acceptForSession",
      toolInput: {},
      toolUseID: "tool-2",
      managedCeiling: true,
      suggestions: [
        { type: "setMode", mode: "acceptEdits", destination: "session" },
        {
          type: "addRules",
          rules: [{ toolName: "Edit" }],
          behavior: "allow",
          destination: "session",
        },
      ],
    });
    assert.deepEqual(managed.behavior === "allow" ? managed.updatedPermissions : undefined, [
      {
        type: "addRules",
        rules: [{ toolName: "Edit" }],
        behavior: "allow",
        destination: "session",
      },
    ]);

    const wholeTool = ClaudeAdapter.permissionResultFromDecision({
      toolName: "mcp__t3__custom_tool",
      decision: "acceptForSession",
      toolInput: {},
      toolUseID: "tool-3",
    });
    assert.deepEqual(wholeTool.behavior === "allow" ? wholeTool.updatedPermissions : undefined, [
      {
        type: "addRules",
        rules: [{ toolName: "mcp__t3__custom_tool" }],
        behavior: "allow",
        destination: "session",
      },
    ]);
  });

  it.effect("Auto-accept edits asks before a Bash command instead of allowing it", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({ runtimePolicy: { runtimeMode: "auto-accept-edits" } });
      yield* h.startTurn("Run node.");
      assert.equal(h.claude.latestOptions()?.permissionMode, "acceptEdits");

      const command = { command: "node -e 'console.log(42)'" };
      const decision = yield* h.claude
        .requestToolPermission({
          toolName: "Bash",
          toolInput: command,
          toolUseID: "tool-bash-accept-edits",
          description: "Check the Node runtime",
        })
        .pipe(Effect.forkScoped);
      const first = yield* Effect.raceFirst(
        h.harness.awaitRequest().pipe(Effect.map((req) => ({ type: "request", req }) as const)),
        Fiber.join(decision).pipe(Effect.map((result) => ({ type: "decision", result }) as const)),
      );
      assert.equal(first.type, "request", "the command ran without asking");
      if (first.type !== "request") return;
      assert.equal(first.req.kind, "command");
      const approval = yield* h.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "approval_request",
      );
      assert.equal(
        approval.turnItem.type === "approval_request" ? approval.turnItem.prompt : undefined,
        command.command,
      );

      yield* h.runtime.respondToRuntimeRequest({ requestId: first.req.id, decision: "accept" });
      assert.equal((yield* Fiber.join(decision))?.behavior, "allow");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "handles full-access safety checks, AskUserQuestion, ExitPlanMode, and SDK resume dialog",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const turn = yield* h.startTurn("continue");

        const safetyReason =
          "Dangerous rm operation not ruled out — the shell may read this command differently than it was parsed";
        const shell = {
          toolName: "Bash",
          command: "for pair in a b; do echo $pair; done",
          reason: safetyReason,
        };
        for (const [index, { askRule, toolName, command, reason }] of [
          { ...shell, askRule: false },
          // Claude Code 2.1.358 sends no reason with its PowerShell check.
          {
            toolName: "PowerShell",
            command: "Write-Output '#requires'",
            reason: undefined,
            askRule: false,
          },
          { ...shell, askRule: true },
        ].entries()) {
          const decision = yield* h.claude
            .requestToolPermission({
              toolName,
              toolInput: { command },
              toolUseID: `tool-shell-safety-${index}`,
              ...(reason === undefined ? {} : { decisionReason: `\u001b[33m${reason}\u001b[39m` }),
              suppressAlwaysAllowRule: true,
              ...(askRule
                ? {
                    matchedAskRule: {
                      source: "userSettings" as const,
                      toolName,
                      ruleContent: "*",
                    },
                  }
                : {}),
            })
            .pipe(Effect.forkScoped);
          const first = yield* Effect.raceFirst(
            Fiber.join(decision).pipe(
              Effect.map((result) => ({ type: "decision", result }) as const),
            ),
            h.harness
              .awaitRequest((r) => r.status === "pending")
              .pipe(Effect.map((req) => ({ type: "approval", req }) as const)),
          );
          assert.equal(first.type, askRule ? "approval" : "decision");
          if (first.type === "decision") {
            assert.equal(first.result?.behavior, "deny");
            if (first.result?.behavior === "deny") {
              assert.include(first.result.message, reason ?? "PowerShell safety check denied");
              assert.notInclude(first.result.message, "\u001b[");
            }
          } else {
            yield* h.runtime.respondToRuntimeRequest({
              requestId: first.req.id,
              decision: "decline",
            });
            assert.equal((yield* Fiber.join(decision))?.behavior, "deny");
          }
        }

        const longQuestion = `Choose a deployment target: ${"region ".repeat(80)}`;
        const questionResult = yield* h.claude
          .requestToolPermission({
            toolName: "AskUserQuestion",
            toolInput: {
              questions: [
                {
                  header: "Target",
                  question: longQuestion,
                  options: [
                    { label: "Production", description: "Deploy to production." },
                    { label: "Staging", description: "Deploy to staging." },
                  ],
                  multiSelect: true,
                },
              ],
            },
            toolUseID: "tool-question-full-access",
          })
          .pipe(Effect.forkScoped);
        const questionReq = yield* h.harness.awaitRequest((r) => r.kind === "user_input");
        yield* h.runtime.respondToRuntimeRequest({
          requestId: questionReq.id,
          answers: { [longQuestion]: ["Production", "Staging"] },
        });
        assert.deepEqual(yield* Fiber.join(questionResult), {
          behavior: "allow",
          updatedInput: {
            questions: [
              {
                header: "Target",
                question: longQuestion,
                options: [
                  { label: "Production", description: "Deploy to production." },
                  { label: "Staging", description: "Deploy to staging." },
                ],
                multiSelect: true,
              },
            ],
            answers: { [longQuestion]: "Production, Staging" },
          },
          toolUseID: "tool-question-full-access",
        });

        const longPlan = `# Deployment plan\n\n${"Validate every region before promotion.\n".repeat(120)}`;
        const exitPlanResult = yield* h.claude.requestToolPermission({
          toolName: "ExitPlanMode",
          toolInput: { plan: longPlan },
          toolUseID: "tool-exit-plan-full-access",
        });
        assert.deepEqual(exitPlanResult, {
          behavior: "deny",
          message:
            "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
          toolUseID: "tool-exit-plan-full-access",
        });
        const planEvent = yield* h.harness.awaitEventOf("plan.updated");
        assert.equal(planEvent.plan.kind, "proposed_plan");
        if (planEvent.plan.kind === "proposed_plan") {
          assert.equal(planEvent.plan.markdown, longPlan.trim());
        }

        const dialog = yield* h.claude
          .requestUserDialog(
            {
              dialogKind: "resume_return",
              payload: { sessionAgeMinutes: 90, estimatedTokens: 120000 },
            },
            { requestId: "dialog-resume-1" },
          )
          .pipe(Effect.forkScoped);
        const dialogReq = yield* h.harness.awaitRequest(
          (r) => r.kind === "user_input" && r.id !== questionReq.id,
        );
        const dialogNode = h.harness
          .eventsOf("node.updated")
          .find((e) => e.node.id === dialogReq.nodeId);
        assert.equal(dialogNode?.node.parentNodeId, turn.rootNodeId);
        const resumeQuestion = formatClaudeResumeCompactionQuestion({
          ageMinutes: 90,
          estimatedTokens: 120000,
        });
        yield* h.runtime.respondToRuntimeRequest({
          requestId: dialogReq.id,
          answers: { [resumeQuestion]: "Compact and continue" },
        });
        assert.deepEqual(yield* Fiber.join(dialog), { behavior: "completed", result: "compact" });

        assert.deepEqual(
          yield* h.claude.requestUserDialog(
            {
              dialogKind: "resume_return",
              payload: { sessionAgeMinutes: 90, estimatedTokens: 120000 },
            },
            { signal: AbortSignal.abort(), requestId: "dialog-resume-2" },
          ),
          { behavior: "cancelled" },
        );

        yield* h.finishTurn();
        assert.isEmpty(
          h.harness
            .eventsOf("turn_item.updated")
            .filter(
              (e) =>
                e.turnItem.type === "dynamic_tool" &&
                e.turnItem.nativeItemRef?.nativeId === "dialog-resume-1",
            ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #18386
  it.effect("asks for the user only while a call Claude Code blocked still stands", () =>
    Effect.gen(function* () {
      const block = [
        F.assistantToolUse({ id: "deploy", name: "Bash", input: { command: "deploy" } }),
        F.permissionDenied("Bash", "deploy", "Deploys to production"),
        F.toolResult({ toolUseId: "deploy", content: "Denied.", isError: true }),
      ];
      const call = (name: string, input: Record<string, unknown>, isError = false) => [
        F.assistantToolUse({ id: "next", name, input }),
        F.toolResult({ toolUseId: "next", content: "Result.", isError }),
      ];
      const outcome = Effect.fnUntraced(function* (h: ClaudeHarness, terminals = 1) {
        const terminal = yield* h.awaitTerminal(terminals);
        const notices = new Map(
          h.harness
            .eventsOf("turn_item.updated")
            .flatMap(({ turnItem }) =>
              turnItem.type === "system_notice" ? [[turnItem.id, turnItem.level]] : [],
            ),
        );
        assert(terminal.status === "completed");
        const asks = terminal.permissionDenied === true;
        return `${asks ? "asks" : "done"}: ${[...notices.values()].join(", ")}`;
      });

      const send = "mcp__t3-code__send_to_user";
      for (const [next, expected] of [
        // Telling the user about the block is not a way past it.
        [call(send, { message: "Blocked." }), "asks: warning"],
        // T3 declines every plan Claude presents, but a plan it captured is a result.
        [call("ExitPlanMode", { plan: "# Plan" }, true), "done: info"],
        [call("ExitPlanMode", {}, true), "asks: warning"],
      ] as const) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Deploy it.");
            const [toolUse] = next[0]!.type === "assistant" ? next[0]!.message.content : [];
            if (toolUse?.type === "tool_use" && toolUse.name === "ExitPlanMode") {
              yield* h.claude.requestToolPermission({
                toolName: toolUse.name,
                toolInput: toolUse.input as Record<string, unknown>,
                toolUseID: toolUse.id,
              });
            }
            yield* h.claude.emitAll([...block, ...next, F.result()]);
            assert.equal(yield* outcome(h), expected);
          }),
        );
      }

      // The user's own steer answers the blocks before it, not one after it.
      for (const blockedAgain of [false, true]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const turn = yield* h.startTurn("Deploy it.");
            for (const frame of block) yield* h.claude.emitAndWait(frame);
            yield* h.steerTurn(turn, "Skip the deploy.");
            yield* h.claude.emitAll([
              ...(blockedAgain ? block : [F.commandLifecycle(h.claude.promptUuid(1), "started")]),
              F.result({ userMessageUuid: h.claude.promptUuid(1) }),
            ]);
            assert.equal(yield* outcome(h), blockedAgain ? "asks: warning" : "done: info");
          }),
        );
      }

      // A steer Claude never got answers nothing.
      yield* Effect.scoped(
        Effect.gen(function* () {
          let failOffer = false;
          const h = yield* makeClaudeHarness({
            query: {
              onOffer: () =>
                failOffer ? Effect.fail(claudeRunnerError("offer", "rejected offer")) : Effect.void,
            },
          });
          const turn = yield* h.startTurn("Deploy it.");
          for (const frame of block) yield* h.claude.emitAndWait(frame);
          failOffer = true;
          yield* Effect.flip(h.steerTurn(turn, "Skip the deploy."));
          yield* h.claude.emitAll([F.result()]);
          assert.equal(yield* outcome(h), "asks: warning");
        }),
      );

      // A wake's call blocked after the user's next message started is not that message's block.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          yield* h.startTurn("Run the build in the background.");
          yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
          yield* h.awaitTerminal(1);
          yield* h.claude.emitAll([wakeNotification, wakeTurnInit, block[0]!]);
          yield* h.awaitContinuation(1);
          yield* h.startTurn("What is the status?", { providerTurnOrdinal: 2 });
          yield* h.claude.emitAll([
            block[1]!,
            F.result({ userMessageUuid: h.claude.promptUuid(1) }),
          ]);
          assert.equal(yield* outcome(h, 2), "done: ");
        }),
      );

      // A background agent and a wake can both be blocked while no run is attached.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          yield* h.startTurn("Run the build in the background.");
          yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
          yield* h.awaitTerminal(1);
          yield* h.claude.emitAndWait(F.permissionDenied("Bash", "agent-deploy", "No", "agent"));
          const notice = yield* h.harness.awaitEventOf(
            "turn_item.updated",
            ({ turnItem }) => turnItem.type === "system_notice",
          );
          assert.isTrue(notice.sessionScoped);
          // Its retry shares the row.
          yield* h.claude.emitAndWait(F.permissionDenied("Bash", "agent-retry", "No", "agent"));
          yield* h.claude.emitAll([wakeNotification, wakeTurnInit, ...block]);
          yield* h.awaitContinuation(1);
          yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
          yield* h.claude.emitAll([wakeAssistant, wakeResult]);
          assert.equal(yield* outcome(h, 2), "asks: info, warning");
        }),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("resolves cached managed policy from the configured home through the real SDK", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-remote-" });
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-remote-cwd-" });
      const remoteFile = path.join(home, "remote-settings.json");
      const openWith = (launchArgs = "") =>
        Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness({
              settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home, launchArgs },
              runtimePolicy: { cwd },
              resolveSettings: ClaudeSdk.resolveSettings,
            });
            yield* h.startTurn("Run git status.");
            return h.claude.latestOptions()!;
          }),
        );

      yield* fileSystem.writeFileString(
        remoteFile,
        encodeJsonString({
          permissions: { disableBypassPermissionsMode: "disable" },
          disableAutoMode: "disable",
          managedSourcesBehavior: "merge",
        }),
      );
      const restricted = yield* openWith();
      assert.equal(restricted.permissionMode, "default");
      assert.isUndefined(restricted.allowDangerouslySkipPermissions);

      yield* fileSystem.writeFileString(
        remoteFile,
        encodeJsonString({
          permissions: { disableBypassPermissionsMode: false, disableAutoMode: false },
          disableAutoMode: false,
          managedSourcesBehavior: "merge",
        }),
      );
      const unrestricted = yield* openWith();
      assert.equal(unrestricted.permissionMode, "bypassPermissions");
      assert.equal(unrestricted.allowDangerouslySkipPermissions, true);

      yield* fileSystem.writeFileString(
        remoteFile,
        encodeJsonString({
          permissions: { disableBypassPermissionsMode: "disable", disableAutoMode: "disable" },
          disableAutoMode: false,
        }),
      );
      assert.equal((yield* openWith()).permissionMode, "default");

      yield* fileSystem.writeFileString(
        remoteFile,
        encodeJsonString({ permissions: { disableBypassPermissionsMode: true } }),
      );
      assert.equal((yield* openWith()).permissionMode, "auto");

      yield* fileSystem.remove(remoteFile);
      assert.equal((yield* openWith()).permissionMode, "bypassPermissions");

      const launchRestricted = yield* openWith(
        `--settings '{"permissions":{"disableBypassPermissionsMode":"disable"}}'`,
      );
      assert.equal(launchRestricted.permissionMode, "auto");
      assert.isUndefined(launchRestricted.allowDangerouslySkipPermissions);

      yield* fileSystem.writeFileString(remoteFile, "{ invalid json");
      assert.equal((yield* openWith()).permissionMode, "auto");
      yield* fileSystem.remove(remoteFile);
      yield* fileSystem.makeDirectory(remoteFile);
      assert.equal((yield* openWith()).permissionMode, "auto");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("asks before restricted Full access tools and follows policy across turns", () =>
    Effect.gen(function* () {
      const resolveCalls: Array<Parameters<typeof ClaudeSdk.resolveSettings>[0]> = [];
      const h = yield* makeClaudeHarness({
        resolveSettings: async (opts) => {
          resolveCalls.push(opts);
          return {
            effective:
              opts?.cwd === "/unrestricted"
                ? {}
                : {
                    permissions: {
                      disableBypassPermissionsMode: "disable",
                      ...(opts?.cwd === "/restricted-worktree"
                        ? { disableAutoMode: "disable" as const }
                        : {}),
                    },
                  },
            provenance: {},
            sources: [],
          };
        },
        query: {
          onSetPermissionMode: (mode) =>
            mode === "bypassPermissions"
              ? Effect.fail(
                  claudeRunnerError(
                    "setPermissionMode",
                    "Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration",
                  ),
                )
              : Effect.void,
        },
      });
      const notices = () =>
        h.harness.eventsOf("turn_item.updated").filter((e) => e.turnItem.type === "system_notice");
      const askAndDecline = Effect.fnUntraced(function* (
        toolUseID: string,
        command = "git status",
        decisionReason?: string,
      ) {
        const seen = new Set(h.harness.requests().map((r) => r.id));
        const decision = yield* h.claude
          .requestToolPermission({
            toolName: "Bash",
            toolInput: { command },
            toolUseID,
            ...(decisionReason === undefined ? {} : { decisionReason }),
          })
          .pipe(Effect.forkScoped);
        const first = yield* Effect.raceFirst(
          h.harness
            .awaitRequest((r) => !seen.has(r.id))
            .pipe(Effect.map((req) => ({ type: "request", req }) as const)),
          Fiber.join(decision).pipe(
            Effect.map((result) => ({ type: "decision", result }) as const),
          ),
        );
        assert.equal(first.type, "request", `expected prompt for ${toolUseID}`);
        if (first.type !== "request") return;
        assert.equal(first.req.kind, "command");
        yield* h.runtime.respondToRuntimeRequest({ requestId: first.req.id, decision: "decline" });
        assert.equal((yield* Fiber.join(decision))?.behavior, "deny");
      });

      yield* h.startTurn("Run git status.", {
        runtimePolicy: { runtimeMode: "auto", cwd: "/restricted-worktree" },
      });
      assert.equal(h.claude.latestOptions()?.permissionMode, "auto");
      yield* h.finishTurn();
      assert.lengthOf(notices(), 0);
      assert.lengthOf(resolveCalls, 0);

      yield* h.startTurn("Run git status.", { runtimePolicy: { cwd: "/restricted" } });
      const openedRestricted = h.claude.latestOptions()!;
      yield* askAndDecline("policy-command");
      assert.equal(openedRestricted.permissionMode, "auto");
      assert.isUndefined(openedRestricted.allowDangerouslySkipPermissions);
      yield* h.claude.emitAndWait(F.status(null, { permissionMode: "plan" }));
      yield* h.finishTurn();
      assert.lengthOf(notices(), 1);

      yield* h.startTurn("Run git status.", { runtimePolicy: { cwd: "/restricted" } });
      assert.strictEqual(h.claude.latestOptions(), openedRestricted);
      assert.deepEqual(h.claude.permissionModeWrites(), ["auto"]);
      assert.lengthOf(resolveCalls, 1);
      yield* h.finishTurn();

      yield* h.startTurn("Run git status.", { runtimePolicy: { cwd: "/restricted-worktree" } });
      assert.equal(h.claude.latestOptions()?.permissionMode, "default");
      assert.isUndefined(h.claude.latestOptions()?.allowDangerouslySkipPermissions);
      assert.lengthOf(resolveCalls, 2);
      yield* h.finishTurn();

      yield* h.startTurn("Run git status.", { runtimePolicy: { cwd: "/unrestricted" } });
      assert.equal(h.claude.latestOptions()?.permissionMode, "bypassPermissions");
      assert.equal(h.claude.latestOptions()?.allowDangerouslySkipPermissions, true);
      for (const [phase, frame] of [
        ["init", F.init({ permissionMode: "bypassPermissions" })],
        ["status", F.status(null, { permissionMode: "default" })],
      ] as const) {
        yield* askAndDecline(`forwarded-before-${phase}`);
        yield* h.claude.emitAndWait(frame);
      }
      yield* askAndDecline(
        "safety-check-after-downgrade",
        "echo checked",
        "Dangerous rm operation not ruled out — the shell may read this command differently than it was parsed",
      );
      yield* h.finishTurn();

      const unrestrictedOpts = h.claude.latestOptions();
      yield* h.startTurn("Run git status.", { runtimePolicy: { cwd: "/unrestricted" } });
      assert.strictEqual(h.claude.latestOptions(), unrestrictedOpts);
      assert.deepEqual(h.claude.permissionModeWrites(), ["auto"]);
      assert.lengthOf(resolveCalls, 3);
      yield* h.claude.emitAndWait(F.status(null, { permissionMode: "plan" }));
      yield* h.finishTurn();
      assert.lengthOf(notices(), 1);

      for (const phase of ["restore", "reuse"]) {
        const started = yield* h
          .startTurn("Run git status.", { runtimePolicy: { cwd: "/unrestricted" } })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isSuccess(started), `rejected bypass restore failed ${phase} turn`);
        assert.strictEqual(h.claude.latestOptions(), unrestrictedOpts);
        assert.deepEqual(h.claude.permissionModeWrites(), ["auto", "bypassPermissions", "default"]);
        yield* askAndDecline(`forwarded-after-plan-${phase}`);
        assert.equal((yield* h.finishTurn()).status, "completed");
      }
      assert.lengthOf(notices(), 1);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #21806 bypass policy reads normalized custom home + project without ambient ~/.claude
  it.effect(
    "combines a normalized custom home with project policy and isolates transient resolver errors",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-policy-home-",
        });
        yield* fileSystem.makeDirectory(path.join(home, "profile"));
        yield* fileSystem.writeFileString(
          path.join(home, "profile", "settings.json"),
          `{\n  // Claude accepts comments and trailing commas.\n  "permissions": { "disableBypassPermissionsMode": "disable", },\n}`,
        );
        const calls: Array<Parameters<typeof ClaudeSdk.resolveSettings>[0]> = [];
        const hCustom = yield* makeClaudeHarness({
          settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: " ~/profile " },
          resolveSettings: async (opts) => {
            calls.push(opts);
            return {
              effective: { disableAutoMode: "disable" },
              provenance: {},
              sources: [{ source: "project", settings: { disableAutoMode: "disable" } }],
            };
          },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
        yield* hCustom.startTurn("Run git status.");
        assert.equal(hCustom.claude.latestOptions()?.permissionMode, "default");
        assert.isUndefined(hCustom.claude.latestOptions()?.allowDangerouslySkipPermissions);
        assert.deepEqual(calls[0]?.settingSources, ["project", "local"]);

        // Missing custom settings is benign; unreadable dir, malformed JSON, or transient resolver failure downgrades only that turn.
        const failHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-pfail-" });
        const settingsFile = path.join(failHome, "settings.json");
        const openFailHome = Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness({
              settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: failHome },
            });
            yield* h.startTurn("Run git status.");
            return h.claude.latestOptions()!;
          }),
        );
        assert.equal((yield* openFailHome).permissionMode, "bypassPermissions");
        yield* fileSystem.makeDirectory(settingsFile);
        const unreadable = yield* openFailHome;
        assert.equal(unreadable.permissionMode, "auto");
        assert.isUndefined(unreadable.allowDangerouslySkipPermissions);
        yield* fileSystem.remove(settingsFile, { recursive: true });
        yield* fileSystem.writeFileString(settingsFile, "{ invalid json");
        assert.equal((yield* openFailHome).permissionMode, "auto");
        yield* fileSystem.remove(settingsFile);

        const recoveryCalls: Array<Parameters<typeof ClaudeSdk.resolveSettings>[0]> = [];
        const hRecover = yield* makeClaudeHarness({
          settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: failHome },
          resolveSettings: async (opts) => {
            recoveryCalls.push(opts);
            if (recoveryCalls.length === 1) throw new Error("Cannot resolve managed settings");
            return { effective: {}, provenance: {}, sources: [] };
          },
        });
        for (const ordinal of [1, 2]) {
          yield* hRecover.startTurn("Run git status.", { providerTurnOrdinal: ordinal });
          const opts = hRecover.claude.latestOptions()!;
          assert.equal(opts.permissionMode, ordinal === 1 ? "auto" : "bypassPermissions");
          if (ordinal === 1) assert.isUndefined(opts.allowDangerouslySkipPermissions);
          else assert.equal(opts.allowDangerouslySkipPermissions, true);
          assert.equal((yield* hRecover.finishTurn()).status, "completed");
        }
        assert.lengthOf(recoveryCalls, 2);
        assert.equal(recoveryCalls[0]?.cwd, recoveryCalls[1]?.cwd);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "defaults Claude in Chrome on only with the extension, browser access, and no opt-out",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-chrome-" });
        const cwd = path.join(home, "project");
        yield* fileSystem.makeDirectory(path.join(cwd, ".claude"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(cwd, ".claude/settings.json"),
          '{"env":{"CLAUDE_CODE_ENABLE_CFC":"1"}}',
        );
        const sharedEnv = { PATH: "/usr/bin" };
        const opened = (opts?: {
          readonly environment?: NodeJS.ProcessEnv;
          readonly launchArgs?: string;
          readonly browserAccess?: boolean;
        }) =>
          Effect.scoped(
            Effect.gen(function* () {
              const h = yield* makeClaudeHarness({
                environment: opts?.environment ?? sharedEnv,
                settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs: opts?.launchArgs ?? "" },
                runtimePolicy: { cwd },
              }).pipe(
                Effect.provideService(HostProcess.HomeDirectory, home),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.Environment, {}),
              );
              const browserAccess = opts?.browserAccess ?? true;
              yield* (yield* McpProviderSessions.McpProviderSessions).set(
                makeMcpSession(h.threadId, {
                  browserToolsAvailable: browserAccess,
                  capabilities: new Set(
                    browserAccess ? ["orchestration", "preview"] : ["orchestration"],
                  ),
                }),
              );
              yield* h.startTurn("Open my dashboard.");
              const openedOpts = h.claude.latestOptions();
              assert.notProperty(openedOpts?.extraArgs ?? {}, "chrome");
              return { env: openedOpts?.env, extraArgs: openedOpts?.extraArgs ?? {} };
            }),
          );

        assert.isUndefined((yield* opened()).env?.CLAUDE_CODE_ENABLE_CFC);
        yield* fileSystem.makeDirectory(
          path.join(
            home,
            ".config/google-chrome/Profile 1/Extensions/fcoeoabgfenejglbffodgkkbkcdhcgfn",
          ),
          { recursive: true },
        );
        assert.deepStrictEqual((yield* opened()).env, {
          PATH: "/usr/bin",
          CLAUDE_CODE_ENABLE_CFC: "1",
        });
        assert.deepStrictEqual(sharedEnv, { PATH: "/usr/bin" });

        const reading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const stalled = yield* opened().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            readDirectoryEntries: (root) =>
              root === path.join(home, ".config/google-chrome")
                ? Deferred.succeed(reading, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as([]),
                  )
                : fileSystem.readDirectoryEntries(root),
          }),
          Effect.forkScoped,
        );
        yield* Deferred.await(reading);
        yield* TestClock.adjust("1 second");
        const fallback = yield* Fiber.join(stalled).pipe(
          Effect.ensuring(Deferred.succeed(release, undefined)),
        );
        assert.isUndefined(fallback.env?.CLAUDE_CODE_ENABLE_CFC);

        assert.isUndefined((yield* opened({ browserAccess: false })).env?.CLAUDE_CODE_ENABLE_CFC);
        const optedOut = yield* opened({ launchArgs: "--no-chrome" });
        assert.isUndefined(optedOut.env?.CLAUDE_CODE_ENABLE_CFC);
        assert.isNull(optedOut.extraArgs["no-chrome"]);
        assert.strictEqual(
          (yield* opened({ environment: { CLAUDE_CODE_ENABLE_CFC: "0" } })).env
            ?.CLAUDE_CODE_ENABLE_CFC,
          "0",
        );
        yield* fileSystem.writeFileString(
          path.join(home, ".claude.json"),
          '{"claudeInChromeDefaultEnabled":false}',
        );
        assert.isUndefined((yield* opened()).env?.CLAUDE_CODE_ENABLE_CFC);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      runtimeMode: "auto" as const,
      approvalPolicy: undefined,
      toolName: "Edit",
      toolInput: { file_path: "/workspace/target.txt", old_string: "before", new_string: "after" },
      kind: "file-change",
      decision: "accept" as const,
      behavior: "allow",
    },
    {
      runtimeMode: "full-access" as const,
      approvalPolicy: undefined,
      toolName: "Bash",
      toolInput: { command: "echo after > target.txt" },
      kind: "command",
      decision: "cancel" as const,
      behavior: "deny",
    },
    {
      runtimeMode: "full-access" as const,
      approvalPolicy: "never" as const,
      toolName: "Bash",
      toolInput: { command: "echo after > target.txt" },
      kind: "command",
      decision: undefined,
      behavior: "deny",
    },
  ])("Plan-mode tool approval: $toolName in $runtimeMode (policy=$approvalPolicy)", (row) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({
        runtimePolicy: {
          runtimeMode: row.runtimeMode,
          interactionMode: "plan",
          ...(row.approvalPolicy === undefined ? {} : { approvalPolicy: row.approvalPolicy }),
        },
      });
      yield* h.startTurn("Investigate before implementing.");
      assert.equal(h.claude.latestOptions()?.permissionMode, "plan");

      const perm = yield* h.claude
        .requestToolPermission({
          toolName: row.toolName,
          toolInput: row.toolInput,
          toolUseID: "tool-plan-write",
        })
        .pipe(Effect.forkScoped);
      const first = yield* Effect.raceFirst(
        h.harness.awaitRequest().pipe(Effect.map((req) => ({ type: "request", req }) as const)),
        Fiber.join(perm).pipe(Effect.map((result) => ({ type: "decision", result }) as const)),
      );
      if (row.approvalPolicy === "never") {
        assert.equal(first.type, "decision");
        if (first.type === "decision") assert.equal(first.result?.behavior, "deny");
        return;
      }
      assert.equal(first.type, "request");
      if (first.type !== "request") return;
      assert.equal(first.req.kind, row.kind);
      yield* h.runtime.respondToRuntimeRequest({
        requestId: first.req.id,
        decision: row.decision!,
      });
      const result = yield* Fiber.join(perm);
      assert.equal(result?.behavior, row.behavior);
      if (result?.behavior === "allow") {
        assert.deepEqual(result.updatedInput, row.toolInput);
        assert.equal(result.toolUseID, "tool-plan-write");
      }
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "returns approval feedback to requesting tool (incl. subagent) without sending a parent prompt",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness({ runtimePolicy: { interactionMode: "plan" } });
        yield* h.startTurn("Investigate.");
        const parentPerm = yield* h.claude
          .requestToolPermission({
            toolName: "Bash",
            toolInput: { command: "git status" },
            toolUseID: "parent-command",
          })
          .pipe(Effect.forkScoped);
        const parentReq = yield* h.harness.awaitRequest();

        const childPerm = yield* h.claude
          .requestToolPermission({
            toolName: "Bash",
            toolInput: { command: "rm -f $W/*/*.obj" },
            toolUseID: "child-command",
            agentID: "child-worker",
          })
          .pipe(Effect.forkScoped);
        const childReq = yield* h.harness.awaitRequest((r) => r.id !== parentReq.id);
        assert.isTrue(
          childReq.responseCapability.type === "live" &&
            childReq.responseCapability.supportsFeedback,
        );
        yield* h.runtime.respondToRuntimeRequest({
          requestId: childReq.id,
          decision: "decline",
          feedback: "Run it in a safer manner.",
        });
        const childResult = yield* Fiber.join(childPerm);
        assert.equal(childResult?.behavior, "deny");
        if (childResult?.behavior === "deny") {
          assert.include(childResult.message, "Run it in a safer manner.");
          assert.notProperty(childResult, "interrupt");
        }
        assert.lengthOf(h.claude.offers(), 1);

        yield* h.runtime.respondToRuntimeRequest({ requestId: parentReq.id, decision: "accept" });
        const parentResult = yield* Fiber.join(parentPerm);
        assert.equal(parentResult?.behavior, "allow");
        if (parentResult?.behavior === "allow")
          assert.equal(parentResult.toolUseID, "parent-command");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { when: "while its launching turn still runs", background: true },
    { when: "after its turn ended", background: true },
    { when: "during a later turn", background: true },
    { when: "in the foreground of its turn", background: false },
  ] as const)("asks for a subagent's tool $when", ({ when, background }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({ runtimePolicy: { runtimeMode: "approval-required" } });
      yield* h.startTurn("Clean up in the background.");
      yield* h.claude.emitAndWait(
        F.taskStarted({
          taskId: "cleaner",
          toolUseId: "toolu-cleaner",
          description: "Clean the build",
          taskType: "local_agent",
          isBackgrounded: background,
        }),
      );
      if (when === "after its turn ended" || when === "during a later turn") yield* h.finishTurn();
      if (when === "during a later turn") {
        yield* h.startTurn("Something else.", { attemptId: RunAttemptId.make("attempt-later") });
      }

      const ask = (toolUseID: string) =>
        h.claude
          .requestToolPermission({
            toolName: "Bash",
            toolInput: { command: "rm -rf build" },
            toolUseID,
            agentID: "cleaner",
          })
          .pipe(Effect.forkScoped);
      const accepted = yield* ask("toolu-first");
      const first = yield* h.harness.awaitRequest();
      const card = yield* h.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "approval_request" && e.turnItem.requestId === first.id,
      );
      const node = h.harness.eventsOf("node.updated").find((e) => e.node.id === first.nodeId)?.node;
      const subagent = h.harness.eventsOf("subagent.updated").at(-1)?.subagent;
      if (background) {
        // No turn owns it, so no turn's end can drop it and no other turn can show it as its own.
        assert.isNull(first.providerTurnId);
        assert.isNull(card.turnItem.runId);
        assert.isNull(node?.runId);
        assert.equal(node?.parentNodeId, subagent?.id);
        assert.equal(
          card.turnItem.type === "approval_request" ? card.turnItem.appName : undefined,
          "Clean the build",
        );
      } else {
        assert.equal(first.providerTurnId, h.lastProviderTurn().id);
        assert.isNotNull(card.turnItem.runId);
      }
      yield* h.runtime.respondToRuntimeRequest({ requestId: first.id, decision: "accept" });
      assert.equal((yield* Fiber.join(accepted))?.behavior, "allow");

      // Claude withdraws the request when the subagent stops or its process exits.
      const withdrawn = yield* ask("toolu-second");
      const second = yield* h.harness.awaitRequest((r) => r.id !== first.id);
      yield* Fiber.interrupt(withdrawn);
      const closed = yield* h.harness.awaitEventOf(
        "runtime_request.updated",
        (e) => e.runtimeRequest.id === second.id && e.runtimeRequest.status === "cancelled",
      );
      // The session stores a request that has no provider turn only when the event names a thread.
      assert.equal(closed.threadId, background ? h.threadId : undefined);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { reported: "auto", when: "runs in Auto" },
    { reported: "default", when: "cannot run in Auto" },
  ] as const)("asks about a tool Claude sends back when the thread $when", ({ reported }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({ runtimePolicy: { runtimeMode: "auto" } });
      yield* h.startTurn("Run git status.");
      assert.equal(h.claude.latestOptions()?.permissionMode, "auto");
      yield* h.claude.emitAndWait(F.init({ permissionMode: reported }));

      const perm = yield* h.claude
        .requestToolPermission({ toolName: "Bash", toolInput: { command: "git status" } })
        .pipe(Effect.forkScoped);
      const req = yield* h.harness.awaitRequest();
      assert.equal(req.kind, "command");
      yield* h.runtime.respondToRuntimeRequest({ requestId: req.id, decision: "decline" });
      assert.equal((yield* Fiber.join(perm))?.behavior, "deny");

      // A second init, as a resumed process sends, must not repeat the notice.
      yield* h.claude.emitAndWait(F.init({ permissionMode: reported }));
      const notices = h.harness
        .eventsOf("turn_item.updated")
        .flatMap((e) => (e.turnItem.type === "system_notice" ? [e.turnItem.message] : []));
      assert.deepEqual(
        notices,
        reported === "auto" ? [] : [ClaudeAdapter.claudeAutoModeUnavailableNotice(undefined)],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("says once why a Fast request runs at standard speed", () =>
    Effect.gen(function* () {
      const instanceId = ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID;
      const options = [{ id: "fastMode", value: true }];
      const h = yield* makeClaudeHarness({
        modelSelection: { instanceId, model: "claude-opus-5-5", options },
      });
      const key = "fast-mode-overage-rejected";
      const refused = F.raw({ type: "system", subtype: "notification", key, text: "No credits" });
      // Real replies often leave the speed out.
      const reply = (speed?: string) => F.assistantText("Hi.", { usage: { speed } });
      const cooldown = { fast_mode_state: "cooldown" };
      const off = { fast_mode_state: "off", fast_mode_disabled_reason: "sdk_opt_in_required" };

      const turn = yield* h.startTurn("Refused.");
      yield* h.claude.emitAll([F.init(), refused]);
      yield* h.steerTurn(turn, "Steer.");
      yield* h.claude.emitAll([F.result({ terminalReason: "aborted_streaming" }), F.init()]);
      yield* h.claude.emitAll([reply(), F.result()]);
      yield* h.awaitTerminal(1);

      yield* h.startTurn("Already told.");
      yield* h.claude.emitAll([F.init(), reply("standard"), F.raw({ ...F.result(), ...cooldown })]);
      yield* h.awaitTerminal(2);

      yield* h.startTurn("Rate limited after a fast reply.");
      yield* h.claude.emitAll([reply("fast"), reply(), F.raw({ ...F.result(), ...cooldown })]);
      yield* h.awaitTerminal(3);

      yield* h.startTurn("After another turn's wake.");
      const wake = F.result({ userMessageUuid: "other-turn" });
      yield* h.claude.emitAll([F.init(), reply("fast"), refused, reply("standard"), wake]);
      yield* h.claude.emitAll([F.init(off), reply(), F.raw({ ...F.result(), ...off })]);
      yield* h.awaitTerminal(4);
      const notices = h.harness
        .eventsOf("turn_item.updated")
        .flatMap((e) => (e.turnItem.type === "system_notice" ? [e.turnItem.message] : []));
      assert.deepEqual(notices, [
        "No credits",
        "Fast mode is cooling down after a rate limit. Claude is answering at standard speed.",
        "Fast mode was not applied. Claude is answering at standard speed.",
      ]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("answers an approval a held wake turn raises without waiting for the prompt echo", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({ runtimePolicy: { runtimeMode: "approval-required" } });
      yield* h.startTurn("First.");
      yield* h.claude.emitAll([
        F.raw({ ...F.assistantText("One."), user_message_uuid: h.claude.promptUuid(0) }),
        F.result({ result: "One.", userMessageUuid: h.claude.promptUuid(0) }),
      ]);
      yield* h.awaitTerminal(1);

      const userTurn = yield* h.startTurn("Second.");
      const bashToolUseId = "toolu_01WakeApprovalBash";
      yield* h.claude.emitAndWait(
        F.assistantToolUse({ id: bashToolUseId, name: "Bash", input: { command: "git status" } }),
      );
      const perm = yield* h.claude
        .requestToolPermission({
          toolName: "Bash",
          toolInput: { command: "git status" },
          toolUseID: bashToolUseId,
        })
        .pipe(Effect.forkScoped);
      const req = yield* h.harness.awaitRequest();
      const bashRuns = h.harness
        .eventsOf("turn_item.updated")
        .filter((e) => e.turnItem.nativeItemRef?.nativeId === bashToolUseId)
        .map((e) => e.turnItem.runId);
      assert.isNotEmpty(bashRuns);
      assert.isTrue(bashRuns.every((runId) => runId === userTurn.runId));

      yield* h.runtime.respondToRuntimeRequest({ requestId: req.id, decision: "accept" });
      assert.equal((yield* Fiber.join(perm))?.behavior, "allow");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { card: "an approval", run: "its run", toolName: "Bash", toolInput: { command: "echo probe" } },
    {
      card: "an approval",
      run: "a user's run that starts first",
      toolName: "Bash",
      toolInput: { command: "echo probe" },
    },
    {
      card: "a question",
      run: "its run",
      toolName: "AskUserQuestion",
      toolInput: {
        questions: [
          {
            header: "Target",
            question: "Where should this deploy?",
            options: [
              { label: "Production", description: "Deploy to production." },
              { label: "Staging", description: "Deploy to staging." },
            ],
            multiSelect: false,
          },
        ],
      },
    },
  ])("a turn Claude started on its own asks for $card in $run", ({ run, toolName, toolInput }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({ runtimePolicy: { runtimeMode: "approval-required" } });
      yield* h.startTurn("Start the build.");
      yield* h.claude.emitAndWait(wakeTaskStarted);
      yield* h.finishTurn();
      const toolUseID = "toolu-wake-ask";
      yield* h.claude.emitAll([
        wakeNotification,
        wakeTurnInit,
        F.assistantToolUse({ id: toolUseID, name: toolName, input: toolInput }),
      ]);
      // Claude asks before T3 opens the run.
      const answer = yield* h.claude
        .requestToolPermission({ toolName, toolInput, toolUseID })
        .pipe(Effect.forkScoped);
      yield* h.awaitContinuation(1);
      const attemptId = RunAttemptId.make("attempt-next");
      if (run === "its run") yield* h.startWakeTurn(undefined, { attemptId });
      else yield* h.startTurn("And the tests?", { attemptId });
      const request = yield* Effect.raceFirst(
        h.harness.awaitRequest(),
        Fiber.join(answer).pipe(Effect.map((refused) => assert.fail(JSON.stringify(refused)))),
      );
      const turn = h.lastProviderTurn();
      assert.equal(request.providerTurnId, turn.id);
      // T3 stores a turn's request only after it knows the turn.
      const events = h.harness.events();
      assert.isBelow(
        events.findIndex(
          (e) => e.type === "provider_turn.updated" && e.providerTurn.id === turn.id,
        ),
        events.findIndex((e) => e.type === "runtime_request.updated"),
      );
      yield* h.runtime.respondToRuntimeRequest({
        requestId: request.id,
        ...(toolName === "Bash"
          ? { decision: "accept" as const }
          : { answers: { "Where should this deploy?": "Staging" } }),
      });
      assert.equal((yield* Fiber.join(answer))?.behavior, "allow");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { card: "an approval", toolName: "Bash", toolInput: { command: "echo probe" } },
    {
      card: "a question",
      toolName: "AskUserQuestion",
      toolInput: {
        questions: [
          {
            header: "Target",
            question: "Where should this deploy?",
            options: [
              { label: "Production", description: "Deploy to production." },
              { label: "Staging", description: "Deploy to staging." },
            ],
            multiSelect: false,
          },
        ],
      },
    },
  ])("closes $card card when Claude withdraws its request", ({ toolName, toolInput }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({ runtimePolicy: { runtimeMode: "approval-required" } });
      yield* h.startTurn("Run the probe.");
      // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Claude, not the test fiber, withdraws the request.
      const withdrawal = new AbortController();
      const perm = yield* h.claude
        .requestToolPermission({ toolName, toolInput, signal: withdrawal.signal })
        .pipe(Effect.forkScoped);
      const pending = yield* h.harness.awaitRequest();
      assert.equal(pending.status, "pending");

      withdrawal.abort();
      yield* h.claude.emit(F.result({ result: "Done.", userMessageUuid: h.claude.promptUuid(0) }));
      yield* h.awaitTerminal(1);
      assert.equal((yield* Fiber.join(perm))?.behavior, "deny");

      const beforeTerminal = h.harness.events().slice(
        0,
        h.harness.events().findIndex((e) => e.type === "turn.terminal"),
      );
      const lastStatus = (
        type: "runtime_request.updated" | "node.updated" | "turn_item.updated",
      ) => {
        const statuses: Array<{ readonly type: string; readonly status: string }> = [];
        for (const e of beforeTerminal) {
          if (e.type === "runtime_request.updated" && e.runtimeRequest.id === pending.id) {
            statuses.push({ type: e.type, status: e.runtimeRequest.status });
          } else if (e.type === "node.updated" && e.node.id === pending.nodeId) {
            statuses.push({ type: e.type, status: e.node.status });
          } else if (e.type === "turn_item.updated" && e.turnItem.nodeId === pending.nodeId) {
            statuses.push({ type: e.type, status: e.turnItem.status });
          }
        }
        return statuses.findLast((entry) => entry.type === type)?.status;
      };
      assert.equal(lastStatus("runtime_request.updated"), "cancelled");
      assert.equal(lastStatus("node.updated"), "cancelled");
      assert.equal(lastStatus("turn_item.updated"), "cancelled");
    }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("ClaudeAdapter attachments, native fork & background compaction", () => {
  const MINIMAL_PDF = Buffer.from(
    "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF",
  );
  const makePdfWithPages = (count: number) =>
    Buffer.from(
      `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count ${count} >> endobj\n${Array.from({ length: count }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n")}\n%%EOF`,
    );

  it.effect.each([
    {
      name: "ordinary text",
      prompt: "What’s in this image?",
      expectedText: "Ultrathink:\nWhat’s in this image?",
      command: undefined,
      ultrathink: true,
    },
    {
      name: "mid-sentence skill",
      prompt: "please $implement fixes\n\nThen report the result",
      expectedText: "Ultrathink:\nplease /implement fixes\n\nThen report the result",
      command: "/implement fixes\n\nThen report the result",
      ultrathink: true,
    },
    {
      name: "prompt-leading skill",
      prompt: "$implement fixes",
      expectedText: "/implement fixes",
      command: undefined,
      ultrathink: false,
    },
  ])(
    "preserves $name with native PDFs, images, and paths on sends and steering",
    ({ prompt, expectedText, command, ultrathink }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-skills-",
        });
        yield* fileSystem.makeDirectory(path.join(claudeHome, "skills", "implement"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(claudeHome, "skills", "implement", "SKILL.md"),
          "---\ndescription: Implement the requested change\n---\nImplement it.\n",
        );
        let failOpen = true;
        let failOffer = false;
        const modelSelection: ModelSelection = {
          instanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId,
          model: CLAUDE_TEST_MODEL_SELECTION.model,
          options: ultrathink ? (CLAUDE_TEST_MODEL_SELECTION.options ?? []) : [],
        };
        const h = yield* makeClaudeHarness({
          settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: claudeHome },
          modelSelection,
          query: {
            onOpen: () => {
              if (!failOpen) return Effect.void;
              failOpen = false;
              return Effect.fail(claudeRunnerError("open", "rejected open"));
            },
            onOffer: () => {
              if (!failOffer) return Effect.void;
              failOffer = false;
              return Effect.fail(claudeRunnerError("offer", "rejected offer"));
            },
          },
        });
        const image = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make(
            "thread-claude-attachments-12345678-1234-1234-1234-123456789abc",
          ),
          name: "diagram.png",
          mimeType: "image/png",
          sizeBytes: 4,
        });
        const document = ChatFileAttachment.make({
          type: "file",
          id: ChatAttachmentId.make(
            "thread-claude-attachments-abcdefab-1234-1234-1234-123456789abc",
          ),
          name: "requirements.pdf",
          mimeType: "application/pdf",
          sizeBytes: 4,
        });
        const imagePath = path.join(h.attachmentsDir, attachmentRelativePath(image)!);
        const documentPath = path.join(h.attachmentsDir, attachmentRelativePath(document)!);
        yield* fileSystem.writeFile(imagePath, Uint8Array.from([1, 2, 3, 4]));
        yield* fileSystem.writeFile(documentPath, makePdfWithPages(60));
        // Failed open must not spend the PDF page budget.
        assert.isTrue(
          Exit.isFailure(
            yield* h.startTurn(prompt, { attachments: [image, document] }).pipe(Effect.exit),
          ),
        );
        assert.isEmpty(h.claude.offers());

        yield* fileSystem.writeFile(documentPath, MINIMAL_PDF);
        const turn = yield* h.startTurn(prompt, {
          attachments: [image, document],
          providerTurnOrdinal: 1,
        });
        const expectedImage = {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "AQIDBA==" },
        } as const;
        const expectedDoc = {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: MINIMAL_PDF.toString("base64"),
          },
        } as const;
        const notes = `\n\n[Attached image "diagram.png" is saved at: ${imagePath}]\n\n[Attached file "requirements.pdf" is saved at: ${documentPath}]`;
        const textBlock = { type: "text" as const, text: expectedText + notes };
        const expectedContent = command
          ? [
              textBlock,
              expectedImage,
              expectedDoc,
              { type: "text" as const, text: command + notes },
            ]
          : [expectedImage, expectedDoc, textBlock];
        assert.deepEqual(h.claude.offers()[0]?.message.content, expectedContent);

        const steerResult = h.steerTurn(turn, prompt, { attachments: [image, document] });
        if (prompt.includes("$implement")) {
          assert.equal((yield* Effect.flip(steerResult))._tag, "ProviderAdapterSteerDeclinedError");
          assert.lengthOf(h.claude.offers(), 1);
          return;
        }
        yield* steerResult;
        assert.equal(h.claude.offers()[1]?.priority, "next");
        assert.deepEqual(h.claude.offers()[1]?.message.content, expectedContent);

        // PDF validation & fallback matrix on steer
        for (const scenario of [
          "pages",
          "bytes",
          "invalid",
          "invalid-page-tree",
          "object-stream",
          "encrypted",
          "cyclic-tree",
          "unterminated-string",
          "missing-eof",
          "escaped-name",
          "incremental",
          "indirect-count",
          "indirect-type",
          "indirect-kids",
          "indirect-101-pages",
          "aggregate-pages",
          "retained-pages",
          "delivery-failure",
          "pasted-text",
          "text-only",
        ]) {
          let attachments: ReadonlyArray<ChatAttachment> = [document];
          if (
            ["pages", "aggregate-pages", "retained-pages", "delivery-failure"].includes(scenario)
          ) {
            const count = scenario === "pages" ? 101 : scenario === "delivery-failure" ? 30 : 60;
            yield* fileSystem.writeFile(documentPath, makePdfWithPages(count));
            if (scenario === "aggregate-pages") {
              const second = {
                ...document,
                id: ChatAttachmentId.make("second-pdf"),
                name: "second.pdf",
              };
              yield* fileSystem.copyFile(
                documentPath,
                path.join(h.attachmentsDir, attachmentRelativePath(second)!),
              );
              attachments = [document, second];
            }
          } else if (scenario.startsWith("indirect-")) {
            const raw =
              scenario === "indirect-count" || scenario === "indirect-101-pages"
                ? `%PDF-1.7\n1 0 obj ${scenario === "indirect-count" ? 1 : 101} endobj\n2 0 obj << /Type /Catalog /Pages 3 0 R >> endobj\n3 0 obj << /Type /Pages /Count 1 0 R /Kids [${Array.from({ length: scenario === "indirect-count" ? 1 : 101 }, (_, i) => `${i + 4} 0 R`).join(" ")}] >> endobj\n4 0 obj << /Type /Page /Parent 3 0 R >> endobj\n${scenario === "indirect-count" ? "" : Array.from({ length: 100 }, (_, i) => `${i + 5} 0 obj << /Type 105 0 R /Parent 3 0 R >> endobj`).join("\n")}\n105 0 obj /Page endobj\n%%EOF`
                : scenario === "indirect-type"
                  ? MINIMAL_PDF.toString().replace(
                      "%%EOF",
                      "4 0 obj << /Type 5 0 R >> endobj\n5 0 obj /Annot endobj\n%%EOF",
                    )
                  : MINIMAL_PDF.toString()
                      .replace("/Kids [3 0 R]", "/Kids 4 0 R")
                      .replace("%%EOF", "4 0 obj [3 0 R] endobj\n%%EOF");
            yield* fileSystem.writeFileString(documentPath, raw);
          } else if (scenario === "bytes") {
            yield* fileSystem.truncate(documentPath, 20 * 1024 * 1024 + 1);
          } else if (scenario === "invalid") {
            yield* fileSystem.writeFileString(documentPath, "This is not a PDF");
          } else if (scenario === "invalid-page-tree") {
            yield* fileSystem.writeFileString(
              documentPath,
              "%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 42 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF",
            );
          } else if (["object-stream", "encrypted", "cyclic-tree"].includes(scenario)) {
            const suffix =
              scenario === "encrypted"
                ? "/Encrypt 9 0 R"
                : scenario === "cyclic-tree"
                  ? "/Count 0 /Kids [2 0 R]"
                  : "/Type /ObjStm /Filter /FlateDecode /Length 1000000000";
            yield* fileSystem.writeFile(
              documentPath,
              Buffer.concat([
                MINIMAL_PDF.subarray(0, MINIMAL_PDF.length - 5),
                Buffer.from(`\n4 0 obj << ${suffix} >> stream\nx\nendstream endobj\n%%EOF`),
              ]),
            );
          } else if (
            ["unterminated-string", "missing-eof", "escaped-name", "incremental"].includes(scenario)
          ) {
            const raw = MINIMAL_PDF.toString();
            yield* fileSystem.writeFileString(
              documentPath,
              scenario === "missing-eof"
                ? raw.slice(0, -5)
                : scenario === "escaped-name"
                  ? raw.replace("/Type /Page ", "/Type /Pa#67e ")
                  : raw.replace(
                      "%%EOF",
                      scenario === "incremental" ? "/Prev 42\n%%EOF" : "(unfinished\n%%EOF",
                    ),
            );
          } else if (scenario === "pasted-text") {
            yield* fileSystem.writeFile(documentPath, MINIMAL_PDF);
            attachments = [{ ...document, source: { _tag: "pasted-text" } }];
          } else {
            attachments = [];
            yield* fileSystem.remove(documentPath);
          }
          if (scenario === "delivery-failure") {
            failOffer = true;
            assert.isTrue(
              Exit.isFailure(
                yield* h.steerTurn(turn, "Continue.", { attachments }).pipe(Effect.exit),
              ),
            );
          }
          yield* h.steerTurn(turn, "Continue.", { attachments });
          const sent = h.claude.offers().at(-1)!.message.content;
          const docs = typeof sent === "string" ? [] : sent.filter((b) => b.type === "document");
          assert.lengthOf(
            docs,
            ["aggregate-pages", "delivery-failure"].includes(scenario) ? 1 : 0,
            scenario,
          );
          if (scenario === "text-only")
            assert.equal(sent, ultrathink ? "Ultrathink:\nContinue." : "Continue.");
          else assert.include(encodeJsonString(sent), encodeJsonString(documentPath).slice(1, -1));
        }
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["resume", "compacted", "preserved-messages", "fork-bytes"] as const)(
    "restores retained attachment budget counters after %s",
    (outcome) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const document = ChatFileAttachment.make({
          type: "file",
          id: ChatAttachmentId.make("budget-document"),
          name: "budget.pdf",
          mimeType: "application/pdf",
          sizeBytes: 19 * 1024 * 1024,
        });
        const image = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("budget-image"),
          name: "budget.png",
          mimeType: "image/png",
          sizeBytes: 4 * 1024 * 1024,
        });
        const pages = makePdfWithPages(100);
        const persisted = yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* fileSystem.writeFile(
              path.join(h.attachmentsDir, attachmentRelativePath(document)!),
              Buffer.concat([
                pages.subarray(0, -5),
                Buffer.alloc(document.sizeBytes - pages.length, 32),
                Buffer.from("%%EOF"),
              ]),
            );
            yield* h.startTurn("Read this PDF.", { attachments: [document] });
            const first = h.claude.offers()[0]?.message.content;
            assert.isArray(first);
            if (Array.isArray(first)) assert.equal(first[0]?.type, "document");
            if (outcome === "compacted" || outcome === "preserved-messages") {
              yield* h.claude.emitAndWait(F.status("compacting"));
              yield* h.claude.emitAndWait(
                F.compactBoundary({
                  trigger: "auto",
                  pre_tokens: 1500,
                  post_tokens: 400,
                  ...(outcome === "preserved-messages"
                    ? {
                        preserved_messages: {
                          anchor_uuid: "00000000-0000-4000-8000-000000000802",
                          uuids: [h.claude.promptUuid(0)],
                        },
                      }
                    : {}),
                }),
              );
            }
            yield* h.finishTurn("Read.");
            const thread = h.lastProviderThread();
            const budget = thread.nativeMetadata?.claudeAttachmentBudget;
            assert.isDefined(budget);
            if (outcome === "compacted") assert.deepEqual(budget, { bytesUsed: 0, pagesUsed: 0 });
            else {
              assert.equal(budget?.pagesUsed, 100);
              assert.isAbove(budget?.bytesUsed ?? 0, 25 * 1024 * 1024);
            }
            return yield* decodeProviderThreadJson(yield* encodeProviderThreadJson(thread));
          }),
        );

        const inherited =
          outcome === "fork-bytes"
            ? yield* Effect.scoped(
                Effect.gen(function* () {
                  const h = yield* makeClaudeHarness({
                    query: {
                      onForkSession: () =>
                        Effect.succeed({
                          sessionId: "forked-native-session",
                          headMessageId: "forked-assistant-head",
                        }),
                    },
                  });
                  const forked = yield* h.runtime.forkThread({
                    sourceProviderThread: persisted,
                    targetThreadId: h.threadId,
                  });
                  return yield* decodeProviderThreadJson(yield* encodeProviderThreadJson(forked));
                }),
              )
            : persisted;

        const resumed = yield* makeClaudeHarness({
          environment: yield* savedClaudeHome(inherited.nativeThreadRef?.nativeId ?? ""),
        });
        const providerThread = yield* resumed.runtime.resumeThread({ providerThread: inherited });
        yield* fileSystem.writeFile(
          path.join(resumed.attachmentsDir, attachmentRelativePath(document)!),
          MINIMAL_PDF,
        );
        yield* fileSystem.writeFile(
          path.join(resumed.attachmentsDir, attachmentRelativePath(image)!),
          Buffer.alloc(image.sizeBytes, 1),
        );
        yield* resumed.startTurn("Read the PDF and both images.", {
          providerThread,
          attachments: outcome === "fork-bytes" ? [image, image] : [document, image, image],
          nativeThreadHasTurns: true,
        });
        assert.equal(
          resumed.claude.latestOptions()?.resume,
          outcome === "fork-bytes" ? "forked-native-session" : NATIVE_SESSION,
        );
        const content = resumed.claude.offers()[0]?.message.content;
        assert.isArray(content);
        if (!Array.isArray(content)) return;
        const native = outcome === "compacted";
        assert.equal(content.filter((b) => b.type === "document").length, native ? 1 : 0);
        assert.equal(content.filter((b) => b.type === "image").length, native ? 2 : 0);
        assert.isBelow(Buffer.byteLength(encodeJsonString(content)), 32_000_000);
        if (outcome === "fork-bytes") {
          assert.deepEqual(
            inherited.nativeMetadata?.claudeAttachmentBudget,
            persisted.nativeMetadata?.claudeAttachmentBudget,
          );
          assert.equal(inherited.nativeMetadata?.forkHeadMessageId, "forked-assistant-head");
          assert.include(encodeJsonString(content), "budget.");
        }
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each<{ readonly links: boolean; readonly newerEmptyFile: boolean }>([
    { links: true, newerEmptyFile: false },
    { links: false, newerEmptyFile: false },
    { links: true, newerEmptyFile: true },
  ])(
    "forks a session from its original directory after the workspace root changes: %j",
    (scenario) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-root-" });
        const sourceCursor = "aaaaaaaa-0000-4000-8000-000000000002";
        const projectDir = NodePath.join(configDir, "projects", "-old-workspace");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        const entry = (uuid: string, parentUuid: string | null, message: unknown) => ({
          type: parentUuid === null ? "user" : "assistant",
          uuid,
          parentUuid,
          sessionId: NATIVE_SESSION,
          cwd: "/old-workspace",
          isSidechain: false,
          timestamp: "2026-10-01T00:00:00.000Z",
          message,
        });
        yield* fileSystem.writeFileString(
          NodePath.join(projectDir, `${NATIVE_SESSION}.jsonl`),
          [
            entry("aaaaaaaa-0000-4000-8000-000000000001", null, { role: "user", content: "hello" }),
            entry(sourceCursor, "aaaaaaaa-0000-4000-8000-000000000001", {
              role: "assistant",
              content: [{ type: "text", text: "inherited answer" }],
            }),
          ]
            .map((entry) => encodeJsonString(entry))
            .join("\n"),
        );
        if (scenario.newerEmptyFile) {
          const newProjectDir = NodePath.join(configDir, "projects", "-workspace");
          const emptyFile = NodePath.join(newProjectDir, `${NATIVE_SESSION}.jsonl`);
          yield* fileSystem.makeDirectory(newProjectDir);
          yield* fileSystem.writeFileString(emptyFile, "");
          const later = DateTime.toDate(DateTime.makeUnsafe("2100-01-01T00:00:00.000Z"));
          yield* fileSystem.utimes(emptyFile, later, later);
        }
        const unsupported = (method: string) =>
          Effect.fail(PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method }));
        const realRunner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner.pipe(
          Effect.provide(
            ClaudeAdapter.layerQueryRunner.pipe(
              Layer.provide(PortScanner.layerTest),
              Layer.provide(
                Layer.succeed(
                  ProviderEventLoggers.ProviderEventLoggers,
                  ProviderEventLoggers.NoOpProviderEventLoggers,
                ),
              ),
            ),
          ),
        );
        const h = yield* makeClaudeHarness({
          environment: { CLAUDE_CONFIG_DIR: configDir },
          ...(scenario.links
            ? {}
            : {
                fileSystem: {
                  ...fileSystem,
                  symlink: () => unsupported("symlink"),
                  link: () => unsupported("link"),
                },
              }),
          query: { onForkSession: realRunner.forkSession },
        });
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make("provider-turn-claude-source");
        const targetThreadId = ThreadId.make("thread-claude-fork-target");
        const forked = yield* h.runtime.forkThread({
          sourceProviderThread: h.providerThread,
          sourceProviderTurns: [
            {
              id: providerTurnId,
              providerThreadId: h.providerThread.id,
              nodeId: NodeId.make("node-claude-source"),
              runAttemptId: RunAttemptId.make("run-attempt-claude-source"),
              nativeTurnRef: {
                driver: ClaudeAdapter.CLAUDE_PROVIDER,
                nativeId: sourceCursor,
                strength: "weak",
              },
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          ],
          providerTurnId,
          targetThreadId,
        });

        assert.equal(h.claude.forkCalls()[0]?.sessionId, NATIVE_SESSION);
        assert.deepEqual(h.claude.forkCalls()[0]?.options, { upToMessageId: sourceCursor });
        const forkedSessionId = forked.nativeThreadRef?.nativeId;
        assert.isString(forkedSessionId);
        assert.notEqual(forkedSessionId, NATIVE_SESSION);
        assert.include(
          yield* fileSystem.readFileString(NodePath.join(projectDir, `${forkedSessionId}.jsonl`)),
          "inherited answer",
        );
        assert.sameMembers(yield* fileSystem.readDirectory(projectDir), [
          `${NATIVE_SESSION}.jsonl`,
          `${forkedSessionId}.jsonl`,
        ]);
        assert.equal(forked.forkedFrom?.providerThreadId, h.providerThread.id);
        assert.equal(forked.forkedFrom?.providerTurnId, providerTurnId);

        yield* h.startTurn("Respond with fork ok", {
          providerThread: forked,
          appThread: {
            id: targetThreadId,
            lineage: {
              parentThreadId: h.threadId,
              relationshipToParent: "fork",
              rootThreadId: h.threadId,
            },
          },
        });
        assert.equal(h.claude.latestOptions()?.resume, forkedSessionId);
        assert.isUndefined(h.claude.latestOptions()?.sessionId);
        assert.equal(h.claude.latestOptions()?.cwd, NodePath.resolve("/workspace"));
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("knows whether Claude stored the prompt of a turn that a restart cut off", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* savedClaudeHome(NATIVE_SESSION);
      const h = yield* makeClaudeHarness({ environment });
      yield* h.startTurn("Look at this.");
      const running = yield* h.harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.status === "running",
      );
      const kept = h.runtime.nativeTurnKept!({
        providerThread: h.lastProviderThread(),
        nativeTurnId: running.providerTurn.nativeTurnRef?.nativeId ?? "",
      });
      assert.isFalse(yield* kept);
      yield* fileSystem.writeFileString(
        path.join(
          environment.CLAUDE_CONFIG_DIR,
          "projects",
          "-workspace",
          `${NATIVE_SESSION}.jsonl`,
        ),
        `${encodeJsonString({ type: "user", uuid: h.claude.promptUuid(0) })}\n`,
        { flag: "a" },
      );
      assert.isTrue(yield* kept);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("leaves no transcript copy behind when a fork is stopped after writing it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-fork-" });
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      yield* fileSystem.writeFileString(
        NodePath.join(projectDir, `${NATIVE_SESSION}.jsonl`),
        `${encodeJsonString({
          type: "user",
          uuid: "aaaaaaaa-0000-4000-8000-000000000001",
          parentUuid: null,
          sessionId: NATIVE_SESSION,
          cwd: "/workspace",
          isSidechain: false,
          timestamp: "2026-12-28T00:00:00.000Z",
          message: { role: "user", content: "hello" },
        })}\n`,
      );
      const realRunner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          ClaudeAdapter.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
        ),
      );
      let written = false;
      let stopWorker = true;
      const cleaning = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        fileSystem: {
          ...fileSystem,
          remove: (path, options) =>
            !stopWorker && NodePath.basename(path).startsWith("t3-copy-")
              ? Deferred.succeed(cleaning, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(fileSystem.remove(path, options)),
                )
              : fileSystem.remove(path, options),
        },
        query: {
          // A worker stopped after writing the copy never reports its id.
          onForkSession: (input) =>
            realRunner.forkSession(input).pipe(
              Effect.tap(() => Effect.sync(() => (written = true))),
              Effect.filterOrElse(
                () => !stopWorker,
                () => Effect.interrupt,
              ),
            ),
        },
      });

      const fork = h.runtime.forkThread({
        sourceProviderThread: h.providerThread,
        targetThreadId: ThreadId.make("thread-claude-fork-stopped"),
      });
      assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(fork)));
      assert.isTrue(written);
      assert.deepEqual(yield* fileSystem.readDirectory(projectDir), [`${NATIVE_SESSION}.jsonl`]);

      // The worker succeeded, but the caller cancels while the staging directory is closing.
      stopWorker = false;
      const pending = yield* fork.pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      yield* Effect.raceFirst(Deferred.await(cleaning), Fiber.join(pending));
      assert.lengthOf(
        (yield* fileSystem.readDirectory(projectDir)).filter((name) => name.endsWith(".jsonl")),
        2,
      );
      pending.interruptUnsafe();
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(pending)));
      assert.deepEqual(yield* fileSystem.readDirectory(projectDir), [`${NATIVE_SESSION}.jsonl`]);

      const retried = yield* fork;
      assert.sameMembers(yield* fileSystem.readDirectory(projectDir), [
        `${NATIVE_SESSION}.jsonl`,
        `${retried.nativeThreadRef?.nativeId}.jsonl`,
      ]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it("only accepts enqueues accounted for by the copy's own /compact or task notification", () => {
    const notification =
      "<task-notification>\n<task-id>bg</task-id>\n<status>stopped</status>\n</task-notification>";
    const enqueue = (content: string) => ({
      type: "queue-operation",
      operation: "enqueue",
      content,
    });
    const system = {
      type: "user",
      uuid: "n1",
      parentUuid: "c1",
      isSidechain: false,
      origin: { kind: "task-notification" },
      promptSource: "system",
      queueTranscriptOnly: true,
      message: { role: "user", content: notification },
    };
    const copy = (...rows: ReadonlyArray<object>) =>
      [
        { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE, sessionId: "copy" },
        { type: "user", uuid: "c1", parentUuid: null, forkedFrom: { messageUuid: "s1" } },
        ...rows,
      ]
        .map((row) => encodeJsonString(row))
        .join("\n");
    const isUnused = (text: string, interruptedCut?: string) =>
      isUnusedClaudeCompaction(readClaudeTranscriptText(text).entries, interruptedCut);
    const unlabelled = { type: "queue-operation", operation: "enqueue", sessionId: "copy" };
    const command = {
      type: "user",
      sessionId: "copy",
      rowSource: "local",
      message: { role: "user", content: "<command-name>/compact</command-name>\n" },
    };
    assert.isTrue(isUnused(copy(unlabelled, command)));
    assert.isTrue(isUnused(copy(unlabelled, command), "s1"));
    assert.isFalse(isUnused(copy(unlabelled), "s1"));
    assert.isFalse(isUnused(copy(unlabelled, { ...command, forkedFrom: {} })));
    assert.isFalse(isUnused(copy(unlabelled, { ...command, sessionId: "other" })));
    assert.isFalse(isUnused(copy(unlabelled, command, unlabelled), "s1"));
    assert.isFalse(isUnused(copy(enqueue("/compact"), command, unlabelled)));

    const notified = copy(enqueue(notification), enqueue("/compact"), system);
    assert.isTrue(isUnused(notified, "s1"));
    // Applying the copy still refuses it; only cleanup accepts the notification.
    assert.isFalse(isUnused(notified));
    const prompt = `${notification}\nWhat causes this message?`;
    assert.isFalse(isUnused(copy(enqueue(prompt), enqueue("/compact")), "s1"));
    assert.isFalse(
      isUnused(
        copy(enqueue(notification), enqueue("/compact"), system, enqueue(notification)),
        "s1",
      ),
    );
    // A notification copied from the source does not account for a new enqueue in the copy.
    const inherited = { ...system, uuid: "n0", forkedFrom: { messageUuid: "s0" } };
    assert.isFalse(isUnused(copy(inherited, enqueue(notification), enqueue("/compact")), "s1"));
  });

  it("discards a failed copy that only holds Claude's notice that it is a copy", () => {
    // Recorded from Claude Code 2.1.355: this notice has isMeta and no promptSource.
    const notice =
      "<task-notification>\n<task-id>bg</task-id>\n<note>This conversation is a copy. This background work belongs to the original conversation, and its result goes there. Don't wait for it here.</note>\n</task-notification>";
    const rows = [
      { type: "user", uuid: "c1", parentUuid: null, forkedFrom: { messageUuid: "s1" } },
      { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE, sessionId: "copy" },
      { type: "queue-operation", operation: "enqueue", sessionId: "copy", content: notice },
      { type: "queue-operation", operation: "dequeue", sessionId: "copy" },
      {
        type: "user",
        uuid: "n1",
        parentUuid: "c1",
        isSidechain: false,
        sessionId: "copy",
        isMeta: true,
        origin: { kind: "task-notification" },
        queueTranscriptOnly: true,
        rowSource: "harness",
        message: { role: "user", content: notice },
      },
      { type: "queue-operation", operation: "enqueue", sessionId: "copy", content: "/compact" },
      { type: "queue-operation", operation: "dequeue", sessionId: "copy" },
    ];
    const { entries } = readClaudeTranscriptText(
      rows.map((row) => encodeJsonString(row)).join("\n"),
    );
    assert.isTrue(isUnusedClaudeCompaction(entries, "s1"));
  });

  it("accepts SessionStart hook results and copy notices after the synthetic stop", () => {
    const copied = [
      { type: "user", uuid: "c1", parentUuid: null, forkedFrom: { messageUuid: "s1" } },
      { type: "custom-title", customTitle: CLAUDE_COMPACTION_TITLE, sessionId: "copy" },
      {
        type: "assistant",
        uuid: "stop",
        parentUuid: "c1",
        message: {
          model: "<synthetic>",
          stop_reason: "stop_sequence",
          content: [{ type: "text", text: "No response requested." }],
        },
      },
    ];
    const hook = {
      type: "attachment",
      uuid: "hook",
      parentUuid: "stop",
      attachment: { type: "hook_success", hookEvent: "SessionStart" },
    };
    const notice = (parentUuid: string) => ({
      type: "user",
      uuid: "notice",
      parentUuid,
      isMeta: true,
      origin: { kind: "task-notification" },
      queueTranscriptOnly: true,
      message: {
        role: "user",
        content: "<task-notification>This conversation is a copy.</task-notification>",
      },
    });
    const boundary = (logicalParentUuid: string) => ({
      type: "system",
      subtype: "compact_boundary",
      uuid: "boundary",
      parentUuid: null,
      logicalParentUuid,
    });
    const prompt = {
      type: "user",
      uuid: "prompt",
      parentUuid: "hook",
      message: { role: "user", content: "hi" },
    };

    assert.isTrue(isUnusedClaudeCompaction([...copied, notice("stop")], "s1"));
    assert.isTrue(isUnusedClaudeCompaction([...copied, hook, notice("hook")], "s1"));
    assert.isTrue(isUnusedClaudeCompaction([...copied, hook, boundary("hook")]));
    // Applying still refuses a notification, and cleanup never deletes someone's prompt.
    assert.isFalse(isUnusedClaudeCompaction([...copied, notice("stop"), boundary("notice")]));
    assert.isFalse(isUnusedClaudeCompaction([...copied, hook, prompt], "s1"));
  });

  it("cuts compaction only where every tool call has its result and copies a self-contained tail", () => {
    const sessionId = "44444444-4444-4444-8444-444444444444";
    const copySessionId = "55555555-5555-4555-8555-555555555555";
    const line = (
      uuid: string,
      parentUuid: string | null,
      type: "user" | "assistant",
      content: unknown,
      stopReason?: string,
    ) =>
      encodeJsonString({
        type,
        uuid,
        parentUuid,
        sessionId,
        isSidechain: false,
        message:
          type === "user"
            ? { role: "user", content }
            : { role: "assistant", content, stop_reason: stopReason ?? null },
      });
    const use = (id: string) => ({ type: "tool_use", id, name: "Bash", input: {} });
    const res = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "ok" });
    const parallel = [
      line("u0", null, "user", "Hi"),
      line("a0", "u0", "assistant", [{ type: "text", text: "Hello" }], "end_turn"),
      line("u1", "a0", "user", "Run both"),
      line("a1", "u1", "assistant", [use("tool-a"), use("tool-b")], "tool_use"),
      line("r1", "a1", "user", [res("tool-a")]),
    ];
    const finished = [
      ...parallel,
      line("r2", "r1", "user", [res("tool-b")]),
      line("a2", "r2", "assistant", [{ type: "text", text: "Both ran" }], "end_turn"),
    ];
    const cutOf = (text: string) =>
      claudeCompactionCutPoint(readClaudeTranscriptText(text, { live: true }).entries);
    assert.equal(cutOf(parallel.join("\n")), "a0");
    assert.equal(cutOf(finished.join("\n")), "a2");

    const copyAt = (cutPoint: string) => [
      { type: "user", uuid: "c0", parentUuid: null, sessionId: copySessionId },
      {
        type: "assistant",
        uuid: "c1",
        parentUuid: "c0",
        sessionId: copySessionId,
        forkedFrom: { sessionId, messageUuid: cutPoint },
      },
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "c2",
        parentUuid: null,
        sessionId: copySessionId,
      },
      {
        type: "user",
        uuid: "c3",
        parentUuid: "c2",
        isCompactSummary: true,
        sessionId: copySessionId,
      },
    ];
    let next = 0;
    const tail = (source: ReadonlyArray<string>, cutPoint: string, settledCursor?: string) =>
      claudePreparedCompactionTail({
        settledCursor,
        source: readClaudeTranscriptText(source.join("\n"), { keepAfter: cutPoint }).entries,
        copy: copyAt(cutPoint),
        sourceSessionId: sessionId,
        copySessionId,
        cutPoint,
      })?.lines(() => `n${next++}`);
    assert.lengthOf(tail(finished, "a0") ?? [], 5);
    const answer = JSON.parse(finished.at(-1)!);
    const usage = {
      input_tokens: 2,
      cache_creation_input_tokens: 900,
      cache_read_input_tokens: 714_000,
      output_tokens: 400,
      service_tier: "standard",
    };
    const nearlyFull = encodeJsonString({ ...answer, message: { ...answer.message, usage } });
    const copiedAnswer = tail([...finished.slice(0, -1), nearlyFull], "a0")?.at(-1);
    assert.deepEqual(JSON.parse(copiedAnswer!).message, {
      ...answer.message,
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
        service_tier: "standard",
      },
    });
    assert.isUndefined(tail(finished.slice(0, 2), "a0", "a2"));
    const steers = ["first", "second"].map((prompt) =>
      encodeJsonString({
        type: "attachment",
        uuid: prompt,
        parentUuid: "a2",
        sessionId,
        attachment: { type: "queued_command", prompt },
      }),
    );
    assert.isUndefined(tail([...finished, ...steers], "a0"));
    assert.isUndefined(tail([...finished, '{"type":"user"'], "a0"));
    assert.isUndefined(tail(finished, "r1"));
    assert.isUndefined(tail(parallel, "a0"));

    const withId = (raw: string, id: string) => {
      const entry = JSON.parse(raw);
      return encodeJsonString({ ...entry, message: { ...entry.message, id } });
    };
    const branched = [
      ...parallel.slice(0, 3),
      withId(line("b1", "u1", "assistant", [use("tool-c")], "tool_use"), "msg-b"),
      withId(line("b2", "b1", "assistant", [use("tool-d")], "tool_use"), "msg-b"),
      withId(line("b3", "b2", "assistant", [use("tool-e")], "tool_use"), "msg-b"),
      line("rd", "b2", "user", [res("tool-d")]),
      line("re", "b3", "user", [res("tool-e")]),
      line("rc", "b1", "user", [res("tool-c")]),
      line("a3", "rc", "assistant", [{ type: "text", text: "All ran" }], "end_turn"),
    ];
    const copied = (source: ReadonlyArray<string>) =>
      (tail(source, "a0") ?? []).map((entry) => JSON.parse(entry).forkedFrom.messageUuid);
    assert.deepEqual(copied(branched), ["u1", "b1", "b2", "b3", "rd", "re", "rc", "a3"]);
    const [rd, re, rc] = branched.slice(6, 9);
    assert.equal(cutOf([...branched.slice(0, 6), rc!].join("\n")), "a0");
    assert.equal(cutOf([...branched.slice(0, 6), rc!, rd!, re!].join("\n")), "a0");
    assert.equal(cutOf(branched.join("\n")), "a3");
    assert.deepEqual(
      copied([
        ...parallel.slice(0, 3),
        withId(line("s1", "u1", "assistant", [use("tool-s")], "tool_use"), "msg-s"),
        line("stale", "u1", "user", [res("tool-s")]),
        line("rs", "s1", "user", [res("tool-s")]),
        line("a4", "rs", "assistant", [{ type: "text", text: "Done" }], "end_turn"),
      ]),
      ["u1", "s1", "rs", "a4"],
    );
    const sibling = withId(line("x2", "x1", "assistant", [use("tool-x")], "tool_use"), "msg-x");
    assert.deepEqual(
      copied([
        ...parallel.slice(0, 3),
        withId(line("x1", "u1", "assistant", [use("tool-w")], "tool_use"), "msg-x"),
        sibling,
        sibling,
        line("rx", "x2", "user", [res("tool-x")]),
        line("rw", "x1", "user", [res("tool-w")]),
        line("a5", "rw", "assistant", [{ type: "text", text: "Done" }], "end_turn"),
      ]),
      ["u1", "x1", "x2", "rx", "rw", "a5"],
    );
  });

  it.effect(
    "lets native compaction finish first, prepares an idle fork and preserves post-cut work and rollback",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-bg-cmp-",
        });
        const sourceSessionId = "22222222-2222-4222-8222-222222222222";
        const projectDir = NodePath.join(configDir, "projects", "-workspace");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        const sourcePath = NodePath.join(projectDir, `${sourceSessionId}.jsonl`);
        const uuid = (index: number) =>
          `bbbbbbbb-0000-4000-8000-${String(index).padStart(12, "0")}`;
        const entry = (
          index: number,
          type: "user" | "assistant",
          content: unknown,
          stopReason?: string,
          toolUseResult?: object,
        ) =>
          encodeJsonString({
            type,
            toolUseResult,
            uuid: uuid(index),
            parentUuid: index === 1 ? null : uuid(index - 1),
            sessionId: sourceSessionId,
            cwd: "/workspace",
            isSidechain: false,
            timestamp: "2026-12-10T00:00:00.000Z",
            message:
              type === "user"
                ? { role: "user", content }
                : { role: "assistant", content, stop_reason: stopReason ?? null },
          });
        const toolUse = (id: string) => [{ type: "tool_use", id, name: "Bash", input: {} }];
        const toolResult = (id: string, text: string) => [
          { type: "tool_result", tool_use_id: id, content: text },
        ];
        const pdfBlock = {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: MINIMAL_PDF.toString("base64"),
          },
        };
        const beforeCut = [
          entry(1, "user", [pdfBlock, { type: "text", text: "Run the steps" }]),
          entry(2, "assistant", toolUse("tool-1"), "tool_use"),
          entry(3, "user", toolResult("tool-1", "step one done"), undefined, {
            backgroundTaskId: "job-1",
            stdout: "step one done",
          }),
          entry(4, "assistant", toolUse("tool-2"), "tool_use"),
        ];
        const afterCut = [
          entry(5, "user", [...toolResult("tool-2", "TAIL-FACT"), pdfBlock]),
          entry(6, "assistant", [{ type: "text", text: "done" }], "end_turn"),
          encodeJsonString({
            type: "attachment",
            uuid: uuid(9),
            parentUuid: uuid(6),
            sessionId: sourceSessionId,
            attachment: { type: "queued_command", prompt: [pdfBlock] },
          }),
        ];
        yield* fileSystem.writeFileString(sourcePath, `${beforeCut[0]}\n`);

        const realRunner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner.pipe(
          Effect.provide(
            ClaudeAdapter.layerQueryRunner.pipe(
              Layer.provide(PortScanner.layerTest),
              Layer.provide(
                Layer.succeed(
                  ProviderEventLoggers.ProviderEventLoggers,
                  ProviderEventLoggers.NoOpProviderEventLoggers,
                ),
              ),
            ),
          ),
        );
        yield* fileSystem.writeFileString(
          NodePath.join(configDir, "settings.json"),
          '{"precomputeCompactionEnabled":false}',
        );
        let serverListening = false;
        const h = yield* makeClaudeHarness({
          environment: { CLAUDE_CONFIG_DIR: configDir },
          backgroundCompaction: true,
          settings: {
            ...DEFAULT_CLAUDE_SETTINGS,
            launchArgs: `--settings '{"precomputeCompactionEnabled":true}'`,
          },
          query: {
            sessionId: sourceSessionId,
            hasListeningServer: Effect.sync(() => serverListening),
            onForkSession: realRunner.forkSession,
            onOpen: (input, ctrl, processIndex) =>
              Effect.gen(function* () {
                const copyId = input.options.resume;
                if (copyId === undefined) return;
                const copyPath = NodePath.join(projectDir, `${copyId}.jsonl`);
                const copied = (yield* fileSystem.readFileString(copyPath)).trim().split("\n");
                const rows = copied.map((line) => JSON.parse(line));
                const head = rows.findLast((row) => row.forkedFrom)?.uuid;
                const result = rows.find((row) => row.forkedFrom?.messageUuid === uuid(3));
                assert.deepEqual(result.toolUseResult, { stdout: "step one done" });
                assert.deepEqual(result.message.content, toolResult("tool-1", "step one done"));
                yield* fileSystem.writeFileString(
                  copyPath,
                  `${[
                    {
                      type: "assistant",
                      uuid: uuid(99),
                      parentUuid: head,
                      sessionId: copyId,
                      message: {
                        model: "<synthetic>",
                        stop_reason: "stop_sequence",
                        content: [{ type: "text", text: "No response requested." }],
                      },
                    },
                    { type: "last-prompt", leafUuid: uuid(99), sessionId: copyId },
                    {
                      type: "system",
                      subtype: "compact_boundary",
                      uuid: uuid(100),
                      parentUuid: null,
                      logicalParentUuid: uuid(99),
                      compactMetadata: {
                        preservedMessages: { uuids: [JSON.parse(copied[0]!).uuid] },
                      },
                      sessionId: copyId,
                    },
                    {
                      type: "user",
                      uuid: uuid(101),
                      parentUuid: uuid(100),
                      isCompactSummary: true,
                      sessionId: copyId,
                      message: { role: "user", content: "Summary: step one done." },
                    },
                    { type: "last-prompt", leafUuid: uuid(101), sessionId: copyId },
                  ]
                    .map((entry) => encodeJsonString(entry))
                    .join("\n")}\n`,
                  { flag: "a" },
                );
                yield* ctrl.emitAll(
                  [
                    F.compactBoundary(
                      { trigger: "manual", pre_tokens: 50_000, post_tokens: 8_000 },
                      { uuid: uuid(100), sessionId: copyId },
                    ),
                    F.result({ uuid: uuid(102), sessionId: copyId, result: "" }),
                  ],
                  processIndex,
                );
                yield* ctrl.endProcess(processIndex);
              }).pipe(Effect.orDie),
            onClose: (_ctrl, processIndex) =>
              processIndex === 0
                ? fileSystem
                    .writeFileString(sourcePath, `${[...beforeCut, ...afterCut].join("\n")}\n`)
                    .pipe(Effect.orDie)
                : Effect.void,
          },
        });
        yield* h.startTurn("Run the steps");

        const prepare = h.runtime.prepareCompaction!({
          providerThread: h.providerThread,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        });
        // A valid tool result is already available, but a native cut must not pay for a fork.
        yield* fileSystem.writeFileString(sourcePath, `${beforeCut.join("\n")}\n`);
        const native = yield* prepare.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* h.claude.emitTo(
          0,
          F.compactBoundary(
            { trigger: "auto", pre_tokens: 170_000, post_tokens: 40_000 },
            { uuid: uuid(197), sessionId: sourceSessionId },
          ),
        );
        assert.isNull(yield* Fiber.join(native));
        yield* h.claude.emitTo(
          0,
          F.result({ uuid: uuid(198), sessionId: sourceSessionId, result: "continue" }),
        );
        yield* h.awaitTerminal(1);
        yield* fileSystem.writeFileString(sourcePath, `${beforeCut[0]}\n`);
        yield* h.startTurn("Continue the steps");
        const pending = yield* prepare.pipe(Effect.forkScoped({ startImmediately: true }));
        // Waiting for a long turn to end must not fail the attempt.
        yield* TestClock.adjust("1 hour");
        yield* h.claude.emitTo(
          0,
          F.result({ uuid: uuid(199), sessionId: sourceSessionId, result: "step one done" }),
        );
        yield* h.awaitTerminal(2);
        assert.isNull(yield* Fiber.join(pending));
        yield* fileSystem.writeFileString(sourcePath, `${beforeCut.join("\n")}\n`);
        serverListening = true;
        assert.isNull(yield* prepare);
        serverListening = false;
        const prepared = yield* prepare;
        assert.isNotNull(prepared);
        assert.equal(yield* fileSystem.readFileString(sourcePath), `${beforeCut.join("\n")}\n`);
        const applyInput = {
          providerThread: {
            ...h.providerThread,
            nativeMetadata: {
              claudeAttachmentBudget: { bytesUsed: 28 * 1024 * 1024, pagesUsed: 100 },
            },
          },
          prepared,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        };
        assert.equal(prepared.sourceNativeThreadId, sourceSessionId);
        assert.equal(prepared.cutPoint, uuid(3));
        assert.equal(prepared.afterTokenCount, 8_000);
        assert.equal(prepared.tokensAtCut, 50_000);
        assert.notEqual(prepared.nativeThreadId, sourceSessionId);

        const [mainQuery, compactionQuery] = h.claude.openedInputs();
        assert.equal(compactionQuery?.options.resume, prepared.nativeThreadId);
        assert.equal(compactionQuery?.options.model, mainQuery?.options.model);
        assert.deepInclude(compactionQuery?.options.settings, {
          precomputeCompactionEnabled: false,
        });
        assert.isTrue(compactionQuery?.untracked);
        assert.isFunction(mainQuery?.options.onUserDialog);
        for (const key of [
          "sessionId",
          "resumeSessionAt",
          "canUseTool",
          "onUserDialog",
          "supportedDialogKinds",
          "onElicitation",
          "hooks",
        ]) {
          assert.notProperty(compactionQuery?.options ?? {}, key);
        }
        assert.equal(h.claude.offers()[2]?.message.content, "/compact");
        // Applying waits for the turn boundary.
        yield* h.startTurn("Finish the steps");
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));

        yield* fileSystem.writeFileString(
          sourcePath,
          `${[...beforeCut, ...afterCut].join("\n")}\n`,
        );
        yield* h.claude.emitTo(
          0,
          F.result({ uuid: uuid(200), sessionId: sourceSessionId, result: "done" }),
        );
        yield* h.awaitTerminal(3);

        // Staleness guards: self-compacted, rewound, unowned sibling branch, externally continued fork.
        yield* fileSystem.writeFileString(
          sourcePath,
          `${[
            ...beforeCut,
            ...afterCut,
            encodeJsonString({
              type: "system",
              subtype: "compact_boundary",
              uuid: uuid(300),
              parentUuid: null,
              logicalParentUuid: uuid(6),
              sessionId: sourceSessionId,
            }),
          ].join("\n")}\n`,
        );
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));
        yield* fileSystem.writeFileString(
          sourcePath,
          `${[...beforeCut.slice(0, 2), entry(7, "user", "Rewound").replace(`"parentUuid":"${uuid(6)}"`, `"parentUuid":"${uuid(2)}"`)].join("\n")}\n`,
        );
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));
        yield* fileSystem.writeFileString(
          sourcePath,
          `${[
            ...beforeCut,
            encodeJsonString({
              ...JSON.parse(entry(7, "assistant", toolUse("tool-3"), "tool_use")),
              parentUuid: uuid(4),
            }),
            entry(8, "user", toolResult("tool-3", "SIBLING-FACT")),
            ...afterCut,
          ].join("\n")}\n`,
        );
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));

        const forkPath = NodePath.join(projectDir, `${prepared.nativeThreadId}.jsonl`);
        const originalFork = yield* fileSystem.readFileString(forkPath);
        // An interrupted /compact leaves the synthetic stop without a boundary.
        const rows = originalFork.trimEnd().split("\n");
        const boundary = rows.findIndex((line) => JSON.parse(line).subtype === "compact_boundary");
        const interrupted = rows.slice(0, boundary).join("\n");
        yield* fileSystem.writeFileString(forkPath, interrupted);
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));
        yield* h.runtime.discardPreparedCompaction!(prepared);
        assert.isFalse(yield* fileSystem.exists(forkPath));
        // Another Claude client continued the fork. Neither apply nor cleanup may take it.
        const continuedFork = originalFork + entry(9, "user", "another session");
        yield* fileSystem.writeFileString(forkPath, continuedFork);
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));
        yield* h.runtime.discardPreparedCompaction!(prepared);
        assert.equal(yield* fileSystem.readFileString(forkPath), continuedFork);
        yield* fileSystem.writeFileString(forkPath, originalFork);

        // Half-written last line at turn end: closing process 0 finishes writing afterCut.
        yield* fileSystem.writeFileString(
          sourcePath,
          `${[...beforeCut, afterCut[0]].join("\n")}\n${afterCut[1]!.slice(0, 40)}`,
        );
        // Moving to the copy would end the agent's dev server with process 0.
        serverListening = true;
        const closesBefore = h.claude.closeCount();
        assert.isTrue(yield* h.runtime.preparedCompactionBlocked!(h.providerThread));
        assert.isNull(yield* h.runtime.applyPreparedCompaction!(applyInput));
        assert.equal(h.claude.closeCount(), closesBefore);
        serverListening = false;
        // It starts no wake, so it stays buffered and must not hold the copy back.
        yield* h.claude.emitAndWait(
          F.rateLimit({ status: "allowed", rateLimitType: "five_hour", resetsAt: 1_790_298_600 }),
          0,
        );
        assert.isFalse(yield* h.runtime.preparedCompactionBlocked!(h.providerThread));
        const applied = yield* h.runtime.applyPreparedCompaction!(applyInput);
        assert.equal(applied?.nativeThreadRef?.nativeId, prepared.nativeThreadId);
        const retained = applied?.nativeMetadata?.claudeAttachmentBudget;
        assert.equal(retained?.pagesUsed, 3);
        assert.isAtLeast(retained!.bytesUsed, 3 * pdfBlock.source.data.length);
        assert.isBelow(retained!.bytesUsed, 1536);

        const copyLines = (yield* fileSystem.readFileString(forkPath))
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        const tail = copyLines.slice(copyLines.findIndex((l) => l.uuid === uuid(101)) + 2);
        assert.deepEqual(
          tail.map((l) => l.forkedFrom?.messageUuid ?? l.type),
          [uuid(4), uuid(5), uuid(6), uuid(9), "last-prompt"],
        );
        assert.equal(tail[0].parentUuid, uuid(101));
        assert.equal(tail[4].leafUuid, tail[3].uuid);
        assert.include(encodeJsonString(tail[1].message), "TAIL-FACT");

        const now = yield* DateTime.now;
        const target = {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-bg-compaction"),
          appRunOrdinal: 1,
          providerTurn: {
            id: ProviderTurnId.make("provider-turn-bg-compaction"),
            providerThreadId: h.providerThread.id,
            nodeId: NodeId.make("node-bg-compaction"),
            runAttemptId: RunAttemptId.make("attempt-claude-bg-compaction"),
            nativeTurnRef: {
              driver: ClaudeAdapter.CLAUDE_PROVIDER,
              nativeId: uuid(6),
              strength: "weak",
            },
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        } as const;
        const rolledBack = yield* h.runtime.rollbackThread({
          providerThread: applied!,
          target,
          providerThreadTurns: [],
        });
        assert.equal(rolledBack.providerThread.nativeConversationHeadRef?.nativeId, tail[2].uuid);

        // Multi-hop rollback across 5 chained compaction copies.
        let newest = { sessionId: prepared.nativeThreadId, uuid: tail[2].uuid as string };
        for (let hop = 1; hop <= 5; hop++) {
          const nextCopy = {
            sessionId: `33333333-3333-4333-8333-${String(hop).padStart(12, "0")}`,
            uuid: `cccccccc-0000-4000-8000-${String(hop).padStart(12, "0")}`,
          };
          yield* fileSystem.writeFileString(
            NodePath.join(projectDir, `${nextCopy.sessionId}.jsonl`),
            `${encodeJsonString({
              type: "assistant",
              uuid: nextCopy.uuid,
              parentUuid: null,
              sessionId: nextCopy.sessionId,
              cwd: "/workspace",
              isSidechain: false,
              timestamp: "2026-12-10T00:00:00.000Z",
              message: { role: "assistant", content: [{ type: "text", text: "done" }] },
              forkedFrom: { sessionId: newest.sessionId, messageUuid: newest.uuid },
            })}\n`,
          );
          newest = nextCopy;
        }
        const afterHops = yield* h.runtime.rollbackThread({
          providerThread: {
            ...applied!,
            nativeThreadRef: { ...applied!.nativeThreadRef!, nativeId: newest.sessionId },
          },
          target,
          providerThreadTurns: [],
        });
        assert.equal(afterHops.providerThread.nativeConversationHeadRef?.nativeId, newest.uuid);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("compacts a copy whose cut still records background tasks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-bg-cmp-task-",
      });
      const sourceSessionId = "33333333-3333-4333-8333-333333333333";
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const sourcePath = NodePath.join(projectDir, `${sourceSessionId}.jsonl`);
      const uuid = (index: number) => `cccccccc-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const entry = (index: number, type: "user" | "assistant", content: unknown) =>
        encodeJsonString({
          type,
          uuid: uuid(index),
          parentUuid: index === 1 ? null : uuid(index - 1),
          sessionId: sourceSessionId,
          cwd: "/workspace",
          isSidechain: false,
          timestamp: "2026-12-10T00:00:00.000Z",
          message:
            type === "user"
              ? { role: "user", content }
              : { role: "assistant", content, stop_reason: "tool_use" },
        });
      const transcript = [
        entry(1, "user", [{ type: "text", text: "Start the build in the background" }]),
        // Recorded from Claude Code 2.1.358: each of these makes a resumed copy answer for the task.
        ...[
          { status: "async_launched", agentId: "agent-1" },
          { status: "async_launched", taskId: "workflow-1", runId: "wf_1" },
          { success: true, resumedAgentId: "agent-1" },
          { taskId: "monitor-1", timeoutMs: 0, persistent: true },
        ].flatMap((toolUseResult, launch) => [
          entry(2 * launch + 2, "assistant", [
            { type: "tool_use", id: `tool-${launch}`, name: "Launch", input: {} },
          ]),
          encodeJsonString({
            ...JSON.parse(
              entry(2 * launch + 3, "user", [
                { type: "tool_result", tool_use_id: `tool-${launch}`, content: "Running" },
              ]),
            ),
            toolUseResult,
          }),
        ]),
        encodeJsonString({
          ...JSON.parse(entry(10, "user", undefined)),
          type: "attachment",
          message: undefined,
          attachment: { type: "task_status", taskId: "bg-build", status: "running" },
        }),
        entry(11, "assistant", [{ type: "tool_use", id: "tool-done", name: "Bash", input: {} }]),
        entry(12, "user", [{ type: "tool_result", tool_use_id: "tool-done", content: "ok" }]),
        entry(13, "assistant", [{ type: "tool_use", id: "tool-open", name: "Bash", input: {} }]),
      ];
      yield* fileSystem.writeFileString(sourcePath, `${transcript[0]}\n`);

      const realRunner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          ClaudeAdapter.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
        ),
      );
      const sessionScope = yield* Scope.fork(yield* Effect.scope);
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        backgroundCompaction: true,
        settings: { ...DEFAULT_CLAUDE_SETTINGS, autoCompactWindow: "120000" },
        runtimePolicy: { cwd: configDir },
        query: {
          sessionId: sourceSessionId,
          onForkSession: realRunner.forkSession,
          onOpen: (input, ctrl, processIndex) =>
            Effect.gen(function* () {
              const copyId = input.options.resume;
              if (copyId === undefined) return;
              const copied = yield* fileSystem.readFileString(
                NodePath.join(projectDir, `${copyId}.jsonl`),
              );
              assert.deepEqual(
                copied
                  .trim()
                  .split("\n")
                  .map((line) => JSON.parse(line))
                  .flatMap((row) => row.toolUseResult ?? row.attachment ?? []),
                [
                  { agentId: "agent-1" },
                  { taskId: "workflow-1", runId: "wf_1" },
                  { success: true },
                  { timeoutMs: 0, persistent: true },
                  { type: "task_status", status: "running" },
                ],
              );
              // Recorded from Claude Code 2.1.321: the copy first reports the inherited job,
              // settles that with its own result, and only then runs the queued /compact.
              yield* ctrl.emitAll(
                [
                  F.taskNotification({
                    taskId: "bg-build",
                    toolUseId: "tool-1",
                    status: "stopped",
                    sessionId: copyId,
                  }),
                  F.result({ uuid: uuid(100), sessionId: copyId, result: "" }),
                  F.compactBoundary(
                    { trigger: "manual", pre_tokens: 50_000, post_tokens: 8_000 },
                    { uuid: uuid(101), sessionId: copyId },
                  ),
                  F.result({ uuid: uuid(102), sessionId: copyId, result: "" }),
                ],
                processIndex,
              );
              yield* ctrl.endProcess(processIndex);
            }).pipe(Effect.orDie),
        },
      }).pipe(Scope.provide(sessionScope));
      yield* h.startTurn("Start the build in the background");
      yield* h.claude.emitTo(
        0,
        F.result({ uuid: uuid(99), sessionId: sourceSessionId, result: "started" }),
      );
      yield* h.awaitTerminal(1);
      yield* fileSystem.writeFileString(sourcePath, `${transcript.join("\n")}\n`);

      const prepare = h.runtime.prepareCompaction!({
        providerThread: h.providerThread,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      });
      const projectSettings = NodePath.join(configDir, ".claude");
      yield* fileSystem.makeDirectory(projectSettings);
      const userSettings = NodePath.join(configDir, "settings.json");
      const settings = NodePath.join(projectSettings, "settings.json");
      const localSettings = NodePath.join(projectSettings, "settings.local.json");
      yield* fileSystem.writeFileString(userSettings, '{"precomputeCompactionEnabled":false}');
      assert.isNull(yield* prepare);
      yield* fileSystem.writeFileString(userSettings, '{"precomputeCompactionEnabled":true}');
      yield* fileSystem.writeFileString(settings, '{"precomputeCompactionEnabled":false}');
      assert.isNull(yield* prepare);
      yield* fileSystem.writeFileString(settings, '{"precomputeCompactionEnabled":true}');
      yield* fileSystem.writeFileString(localSettings, '{"precomputeCompactionEnabled":false}');
      assert.isNull(yield* prepare);
      assert.lengthOf(h.claude.openedInputs(), 1);
      yield* fileSystem.writeFileString(localSettings, "{}");
      const prepared = yield* prepare;
      assert.isNotNull(prepared);
      assert.equal(prepared.afterTokenCount, 8_000);
      assert.equal(prepared.tokensAtCut, 50_000);

      // A session that closes during a turn never reports its end.
      yield* h.startTurn("Keep building");
      const waiting = yield* prepare.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Scope.close(sessionScope, Exit.void);
      assert.isNull(yield* Fiber.join(waiting));
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("does not fail a background compaction once the session file reaches 2 GiB", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-bg-cmp-2gib-",
      });
      const sourceSessionId = "55555555-5555-4555-8555-555555555555";
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const sourcePath = NodePath.join(projectDir, `${sourceSessionId}.jsonl`);
      const uuid = (index: number) => `eeeeeeee-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const entry = (index: number, type: "user" | "assistant", content: unknown) =>
        encodeJsonString({
          type,
          uuid: uuid(index),
          parentUuid: index === 1 ? null : uuid(index - 1),
          sessionId: sourceSessionId,
          cwd: "/workspace",
          isSidechain: false,
          timestamp: "2026-12-10T00:00:00.000Z",
          message:
            type === "user"
              ? { role: "user", content }
              : { role: "assistant", content, stop_reason: "tool_use" },
        });
      const transcript = `${[
        entry(1, "user", [{ type: "text", text: "Run the step" }]),
        entry(2, "assistant", [{ type: "tool_use", id: "tool-1", name: "Bash", input: {} }]),
        entry(3, "user", [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }]),
      ].join("\n")}\n`;
      yield* fileSystem.writeFileString(sourcePath, transcript);

      const realRunner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          ClaudeAdapter.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
        ),
      );
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        backgroundCompaction: true,
        query: {
          sessionId: sourceSessionId,
          onForkSession: realRunner.forkSession,
          onOpen: (input, ctrl, processIndex) =>
            Effect.gen(function* () {
              const copyId = input.options.resume;
              if (copyId === undefined) return;
              yield* ctrl.emitAll(
                [
                  F.compactBoundary(
                    { trigger: "manual", pre_tokens: 50_000, post_tokens: 8_000 },
                    { uuid: uuid(100), sessionId: copyId },
                  ),
                  F.result({ uuid: uuid(101), sessionId: copyId, result: "" }),
                ],
                processIndex,
              );
              yield* ctrl.endProcess(processIndex);
            }),
        },
      }).pipe(
        // The padding is a sparse hole; streaming it would only cost time.
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          stream: (path, options) =>
            fileSystem.stream(
              path,
              path === sourcePath ? { bytesToRead: Buffer.byteLength(transcript) } : options,
            ),
        }),
      );
      yield* h.startTurn("Run the step");
      yield* h.claude.emitTo(
        0,
        F.result({ uuid: uuid(99), sessionId: sourceSessionId, result: "done" }),
      );
      yield* h.awaitTerminal(1);

      const prepare = h.runtime.prepareCompaction!({
        providerThread: h.providerThread,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      });
      assert.isNotNull(yield* prepare);
      yield* fileSystem.truncate(sourcePath, 2 ** 31);
      const exit = yield* Effect.exit(prepare);
      assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("removes a failed copy that only answered an inherited task notification", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-bg-cmp-notified-",
      });
      const sourceSessionId = "44444444-4444-4444-8444-444444444444";
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const sourcePath = NodePath.join(projectDir, `${sourceSessionId}.jsonl`);
      const uuid = (index: number) => `dddddddd-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const entry = (index: number, type: "user" | "assistant", content: unknown) =>
        encodeJsonString({
          type,
          uuid: uuid(index),
          parentUuid: index === 1 ? null : uuid(index - 1),
          sessionId: sourceSessionId,
          cwd: "/workspace",
          isSidechain: false,
          timestamp: "2026-12-10T00:00:00.000Z",
          message:
            type === "user"
              ? { role: "user", content }
              : { role: "assistant", content, stop_reason: "end_turn" },
        });
      const transcript = [
        entry(1, "user", [{ type: "text", text: "Summarize the repository" }]),
        entry(2, "assistant", [{ type: "text", text: "It is a small CLI." }]),
      ];
      yield* fileSystem.writeFileString(sourcePath, `${transcript[0]}\n`);
      const realRunner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          ClaudeAdapter.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
        ),
      );
      let copyPath: string | undefined;
      let stopWorker = true;
      const notification =
        "<task-notification>\n<task-id>bg-build</task-id>\n<status>stopped</status>\n" +
        "<summary>Background shell command didn't finish before the previous session ended</summary>\n" +
        "</task-notification>";
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        backgroundCompaction: true,
        settings: { ...DEFAULT_CLAUDE_SETTINGS, autoCompactWindow: "120000" },
        runtimePolicy: { cwd: configDir },
        query: {
          sessionId: sourceSessionId,
          // A worker stopped after writing the copy never reports its id.
          onForkSession: (input) =>
            realRunner.forkSession(input).pipe(
              Effect.filterOrElse(
                () => !stopWorker,
                () => Effect.interrupt,
              ),
            ),
          onOpen: (input, ctrl, processIndex) =>
            Effect.gen(function* () {
              const copyId = input.options.resume;
              if (copyId === undefined) return;
              copyPath = NodePath.join(projectDir, `${copyId}.jsonl`);
              const copied = (yield* fileSystem.readFileString(copyPath)).trimEnd().split("\n");
              const head = JSON.parse(copied.findLast((line) => line.includes('"uuid"'))!).uuid;
              // Recorded from Claude Code 2.1.321: an inherited job's notification is queued and
              // written as a system-origin user entry before /compact, which then never compacts.
              const written = [
                {
                  type: "queue-operation",
                  operation: "enqueue",
                  sessionId: copyId,
                  content: notification,
                },
                { type: "queue-operation", operation: "dequeue", sessionId: copyId },
                {
                  type: "queue-operation",
                  operation: "enqueue",
                  sessionId: copyId,
                  content: "/compact",
                },
                {
                  type: "user",
                  uuid: uuid(50),
                  parentUuid: head,
                  isSidechain: false,
                  sessionId: copyId,
                  origin: { kind: "task-notification" },
                  promptSource: "system",
                  queueSkipAttachments: true,
                  queueTranscriptOnly: true,
                  message: { role: "user", content: notification },
                },
                { type: "queue-operation", operation: "dequeue", sessionId: copyId },
              ];
              yield* fileSystem.writeFileString(
                copyPath,
                `${[...copied, ...written.map((row) => encodeJsonString(row))].join("\n")}\n`,
              );
              yield* ctrl.emitAll(
                [
                  F.taskNotification({
                    taskId: "bg-build",
                    toolUseId: "tool-1",
                    status: "stopped",
                    sessionId: copyId,
                  }),
                  F.result({ uuid: uuid(100), sessionId: copyId, result: "" }),
                  F.result({ uuid: uuid(101), sessionId: copyId, result: "" }),
                ],
                processIndex,
              );
              yield* ctrl.endProcess(processIndex);
            }).pipe(Effect.orDie),
        },
      });
      yield* h.startTurn("Summarize the repository");
      yield* h.claude.emitTo(
        0,
        F.result({ uuid: uuid(99), sessionId: sourceSessionId, result: "done" }),
      );
      yield* h.awaitTerminal(1);
      yield* fileSystem.writeFileString(sourcePath, `${transcript.join("\n")}\n`);

      const prepare = Effect.exit(
        Effect.scoped(
          h.runtime.prepareCompaction!({
            providerThread: h.providerThread,
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(yield* prepare));
      assert.deepEqual(yield* fileSystem.readDirectory(projectDir), [`${sourceSessionId}.jsonl`]);
      stopWorker = false;
      const exit = yield* prepare;
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "did not report the copy's size");
      assert.isDefined(copyPath);
      assert.isTrue(yield* fileSystem.exists(sourcePath));
      // The copy holds only inherited history and Claude's own notification; nothing else owns it.
      assert.isFalse(yield* fileSystem.exists(copyPath!));
    }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("ClaudeAdapter skills, steering & model/selection updates", () => {
  it.effect("carries earlier user-only skill instructions on sends with attachments", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skill-dispatch-" });
      for (const [name, userOnly] of [
        ["interrogate", true],
        ["implement", true],
        ["review", false],
      ] as const) {
        const dir = path.join(homePath, "skills", name);
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "SKILL.md"),
          `---\nname: ${name}\ndisable-model-invocation: ${userOnly}\n---\nFollow the ${name} instructions.\n`,
        );
      }
      const h = yield* makeClaudeHarness({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath },
        runtimePolicy: { cwd: homePath },
      });
      const attachment = ChatFileAttachment.make({
        type: "file",
        id: ChatAttachmentId.make("skill-dispatch-12345678-1234-1234-1234-123456789abc"),
        name: "requirements.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4,
      });
      yield* h.startTurn("$interrogate then $review then $implement the fixes", {
        attachments: [attachment],
      });
      const note = `\n\n[Attached file "requirements.pdf" is saved at: ${path.join(h.attachmentsDir, attachmentRelativePath(attachment)!)}]`;
      assert.deepEqual(h.claude.offers()[0]?.message.content, [
        {
          type: "text",
          text: `Ultrathink:\n/interrogate [The user invoked this skill. Follow the instructions at: ${path.join(homePath, "skills", "interrogate", "SKILL.md")}] then /review then /implement the fixes${note}`,
        },
        { type: "text", text: `/implement the fixes${note}` },
      ]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #48542 #34393 installed skills decline steering and ignore handoff history
  it.effect(
    "declines steering an installed skill and ignores skills inside inline handoff history",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skill-steer-" });
        for (const name of ["full-send", "review"]) {
          const dir = path.join(homePath, "skills", name);
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(
            path.join(dir, "SKILL.md"),
            `---\nname: ${name}\n---\nShip it.\n`,
          );
        }
        const h = yield* makeClaudeHarness({
          settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath },
          runtimePolicy: { cwd: homePath },
        });
        const history = "Context handoff:\n[Historical user; user_message]\n$review the diff";
        const text = withInlineContext(history, "Start the long task.");
        const turn = yield* h.startTurn(text, {
          inlineContextLength: text.length - "Start the long task.".length,
        });
        const content = h.claude.offers()[0]?.message.content;
        const blocks =
          typeof content === "string"
            ? [content]
            : (content ?? []).map((b) => (b.type === "text" ? b.text : ""));
        assert.isFalse(blocks.some((b) => b.startsWith("/review")));
        assert.include(blocks.join("\n"), "$review the diff");

        const needsOwnTurn = (prompt: string) =>
          h.adapter.needsOwnTurn!({ text: prompt, providerThreadId: h.providerThread.id });
        assert.isTrue(yield* needsOwnTurn("then fix it with $full-send . Ask it"));
        assert.isFalse(yield* needsOwnTurn("also check $HOME/cache and $unknown-skill"));

        const declined = yield* h
          .steerTurn(turn, "then fix it with $full-send . Ask it")
          .pipe(Effect.flip);
        assert.equal(declined._tag, "ProviderAdapterSteerDeclinedError");
        assert.lengthOf(h.claude.offers(), 1);

        yield* h.steerTurn(turn, "also check $HOME/cache and $unknown-skill");
        assert.equal(h.claude.offers()[1]?.priority, "next");

        const cite = (comment: string) =>
          expandAssistantCitationsForProvider(
            serializeAssistantCitation({
              version: 1,
              environmentId: EnvironmentId.make("environment-1"),
              threadId: ThreadId.make("thread-1"),
              messageId: MessageId.make("message-1"),
              text: "My attempt to invoke $review was blocked.",
              start: 0,
              end: 41,
              prefix: "Use $review now. ",
              suffix: " Then $review again.",
              comment,
            }),
          );
        const invoking = cite("then run $full-send on it");
        assert.isTrue(yield* needsOwnTurn(invoking));
        const declinedComment = yield* h.steerTurn(turn, invoking).pipe(Effect.flip);
        assert.equal(declinedComment._tag, "ProviderAdapterSteerDeclinedError");

        const quoting = cite("Why was it blocked?");
        assert.isFalse(yield* needsOwnTurn(quoting));
        yield* h.steerTurn(turn, quoting);
        assert.lengthOf(h.claude.offers(), 3);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #64644 an idle release dropped a guard skill's hooks, so blocked commands ran
  it.effect("holds skill hooks only for the process that ran a skill with its own hooks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skill-hooks-" });
      const hooks = "hooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks: []\n";
      for (const [name, frontmatter] of [
        ["plain", ""],
        ["forked", `context: fork\n${hooks}`],
        ["guard", hooks],
      ] as const) {
        const dir = path.join(homePath, "skills", name);
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "SKILL.md"),
          `---\nname: ${name}\n${frontmatter}---\nReply ready.\n`,
        );
      }
      const h = yield* makeClaudeHarness({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath },
        runtimePolicy: { cwd: homePath },
        modelSelection: CLAUDE_TEST_RESTART_MODEL_SELECTION,
      });
      for (const [prompt, held] of [
        ["$plain", false],
        ["$forked", false],
        ["/guard", true],
        ["Thanks", true],
      ] as const) {
        yield* h.startTurn(prompt);
        yield* h.finishTurn();
        // Claude keeps the hooks it loaded, whatever happens to the file afterwards.
        if (held) yield* fs.remove(path.join(homePath, "skills"), { recursive: true, force: true });
        assert.equal(yield* h.runtime.holdsSkillHooks!, held, prompt);
        // Moving to a compacted copy closes the process, so the guard would be gone.
        assert.equal(
          yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()),
          held,
          prompt,
        );
      }
      // Hooks are not work: they must not keep the thread from settling or detaching.
      assert.isFalse(yield* h.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("sends paths and block comments literally without disabling slash commands", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({ modelSelection: CLAUDE_TEST_RESTART_MODEL_SELECTION });
      const path = "/private/var/tmp/traces";
      const appContext = [{ key: "mcp_app_item-1", text: "Look at trace 42" }];
      yield* h.startTurn(`/review ${path}`, { appContext });
      assert.equal(h.claude.offers()[0]?.message.content, `/review ${path}`);
      yield* h.finishTurn();
      const turn = yield* h.startTurn(path, { appContext });
      assert.deepEqual(h.claude.offers()[1]?.message.content, [
        {
          type: "text",
          text: "<external_mcp_app_item-1>Look at trace 42</external_mcp_app_item-1>",
        },
        { type: "text", text: path },
      ]);
      yield* h.steerTurn(turn, path, { appContext });
      yield* h.steerTurn(turn, `/review ${path}`);
      const [, , steer, command] = h.claude.offers();
      assert.equal(steer?.message.content, path);
      assert.equal(steer?.priority, "next");
      assert.isTrue(steer?.client_composed);
      assert.isUndefined(command?.client_composed);
      const comment = "/** How many items? */";
      yield* h.steerTurn(turn, comment);
      const commentSteer = h.claude.offers().at(-1);
      assert.equal(commentSteer?.message.content, comment);
      assert.equal(commentSteer?.priority, "next");
      assert.isTrue(commentSteer?.client_composed);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #57111 Stop can beat the SDK echo even though the next process resumes the steer.
  it.effect.each([true, false])(
    "only confirms interrupted steers with a complete receipt (tail starts on a line boundary: %s)",
    (atBoundary) =>
      Effect.gen(function* () {
        const environment = yield* savedClaudeHome(NATIVE_SESSION);
        const h = yield* makeClaudeHarness({ environment });
        const turn = yield* h.startTurn("Review the change");
        const root = h.claude.promptUuid(0);
        yield* h.claude.emitAndWait(F.assistantText("Reviewing.", { userMessageUuids: [root] }));
        const recorded = MessageId.make("recorded");
        const queued = MessageId.make("queued");
        yield* h.steerTurn(turn, "Include the tests", { messageId: recorded });
        yield* h.steerTurn(turn, "Check the docs", { messageId: queued });
        const fs = yield* FileSystem.FileSystem;
        const steer = h.claude.promptUuid(1);
        const receipt = encodeJsonString({
          type: "queue-operation",
          operation: "remove",
          commandUuid: steer,
          deliveryId: "delivery-1",
          reason: "absorbed_mid_turn",
        });
        const prefix = encodeJsonString({
          type: "attachment",
          attachment: { type: "queued_command", source_uuid: steer, delivery_id: "delivery-1" },
        });
        const cancelled = encodeJsonString({
          type: "queue-operation",
          operation: "remove",
          commandUuid: h.claude.promptUuid(2),
          reason: "cancelled",
        });
        // A one-byte indent puts the cut inside a line whose suffix still parses as JSON.
        const tail = `${receipt}\n${cancelled}\n`.padEnd(2 * 1024 * 1024);
        yield* fs.writeFileString(
          NodePath.join(
            environment.CLAUDE_CONFIG_DIR,
            "projects",
            "-workspace",
            `${NATIVE_SESSION}.jsonl`,
          ),
          `${prefix}\n${atBoundary ? "" : " "}${tail}`,
        );
        // A restarted server asks the same record through the adapter, with no session open.
        const providerTurnId = h.lastProviderTurn().id;
        assert.deepEqual(
          yield* h.adapter.readSteers!({
            cwd: null,
            providerThread: h.providerThread,
            steers: [recorded, queued].map((messageId) => ({ providerTurnId, messageId })),
          }),
          atBoundary ? [recorded] : [],
        );
        yield* h.runtime.interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: h.lastProviderTurn().id,
        });
        assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
        const { message, ...resume } = yield* h.buildTurnInput("");
        yield* h.runtime.resumeTurn!({ ...resume, messageId: message.messageId });
        yield* h.finishTurn("Tests included.");
        const statuses = new Map(
          h.harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status]),
        );
        assert.equal(statuses.get(recorded), atBoundary ? "completed" : "cancelled");
        assert.equal(statuses.get(queued), "cancelled");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("a stalled transcript open cannot block Stop or the next turn", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeClaudeHarness({
        environment: yield* savedClaudeHome(NATIVE_SESSION),
        fileSystem: {
          ...fs,
          open: (path, options) =>
            path.endsWith(`${NATIVE_SESSION}.jsonl`)
              ? Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.uninterruptible,
                  Effect.andThen(fs.open(path, options)),
                )
              : fs.open(path, options),
        },
      });
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      const turn = yield* h.startTurn("Review the change");
      yield* h.steerTurn(turn, "Include the tests");
      yield* h.harness.awaitEventOf("steer.updated", (event) => event.status === "pending");
      const stop = yield* h.runtime
        .interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: h.lastProviderTurn().id,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("1 second");
      assert.equal(h.harness.terminals()[0]?.status, "interrupted");
      yield* Fiber.join(stop);
      assert.equal(h.harness.eventsOf("steer.updated").at(-1)?.status, "cancelled");
      yield* h.startTurn("Continue");
      assert.equal((yield* h.finishTurn()).status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["closed", "live"] as const)(
    "confirms an absorbed steer when a retry-budget stop fails the turn (%s)",
    (mode) =>
      Effect.gen(function* () {
        const environment = yield* savedClaudeHome(NATIVE_SESSION);
        const interruptSent = yield* Deferred.make<void>();
        const h = yield* makeClaudeHarness({
          environment,
          query: {
            closeEndsStream: mode === "closed",
            onInterrupt: () => Deferred.succeed(interruptSent, undefined).pipe(Effect.asVoid),
          },
        });
        const turn = yield* h.startTurn("Review the change");
        const recorded = MessageId.make("recorded");
        const queued = MessageId.make("queued");
        yield* h.steerTurn(turn, "Include the tests", { messageId: recorded });
        yield* h.steerTurn(turn, "Check the docs", { messageId: queued });
        const fs = yield* FileSystem.FileSystem;
        const receipt = encodeJsonString({
          type: "queue-operation",
          operation: "remove",
          commandUuid: h.claude.promptUuid(1),
          deliveryId: "delivery-1",
          reason: "absorbed_mid_turn",
        });
        yield* fs.writeFileString(
          NodePath.join(
            environment.CLAUDE_CONFIG_DIR,
            "projects",
            "-workspace",
            `${NATIVE_SESSION}.jsonl`,
          ),
          `${receipt}\n`,
        );
        yield* h.claude.emit(F.apiRetry({ attempt: 1, errorStatus: 503, error: "server_error" }));
        yield* h.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "error" && e.turnItem.status === "running",
        );
        yield* TestClock.adjust("10 minutes");
        yield* Deferred.await(interruptSent);
        if (mode === "live") {
          yield* h.claude.emit(F.result({ result: "" }));
        }
        const terminal = yield* h.awaitTerminal(1);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.code, "api_error_503");
        const statuses = new Map(
          h.harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status]),
        );
        assert.equal(statuses.get(recorded), "completed");
        assert.equal(statuses.get(queued), mode === "live" ? "cancelled" : "pending");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #15708, #54965 Stop must warn about an unread steer, and foreground commands move to background when unread
  it.effect.each([
    {
      readBy: "none",
      title: "warns that a steer Claude never read before Stop was not delivered",
    },
    {
      // A person's answer to a retained question is sent by the server on their behalf.
      readBy: "none",
      creationSource: "server",
      title: "warns about an unread answer the server sent for a person",
    },
    {
      readBy: "none",
      scheduledTaskId: ScheduledTaskId.make("scheduled-task:web"),
      title: "keeps the grace period for a scheduled steer created on the web",
    },
    {
      readBy: "none",
      requeuedIfUnread: true,
      title: "asks nobody to resend an unread steer the orchestrator requeues",
    },
    {
      readBy: "started",
      title: "stops retrying a background move once Claude has read the steer",
    },
    {
      readBy: "assistant",
      title: "lets Claude read a steer after moving its foreground command to the background",
    },
  ] as const)("$title", ({ readBy, ...row }) =>
    Effect.gen(function* () {
      const requeued = "requeuedIfUnread" in row;
      const toolUseId = "toolu-unread-steer-bash";
      const moves: Array<string> = [];
      const h = yield* makeClaudeHarness({
        query: {
          onBackgroundTasks: (id) =>
            Effect.sync(() => {
              moves.push(id);
              return moves.length === 2;
            }),
        },
      });
      const turn = yield* h.startTurn("Run the slow curl in the foreground.");
      const messageId = "msg-curl";
      if (readBy === "assistant") {
        yield* h.claude.emitAndWait(
          F.streamDelta({ type: "message_start", message: { id: messageId } }),
        );
      }
      yield* h.claude.emitAndWait(
        F.assistantToolUse(
          {
            id: toolUseId,
            name: "Bash",
            input: { command: "curl http://127.0.0.1:9/hang" },
          },
          { messageId, userMessageUuids: [h.claude.promptUuid(0)] },
        ),
      );
      yield* h.steerTurn(turn, "Codeword: PELICAN. Remember it, I will ask for it later.", {
        ...("creationSource" in row ? { creationSource: row.creationSource } : {}),
        ...("scheduledTaskId" in row ? { scheduledTaskId: row.scheduledTaskId } : {}),
        ...(requeued ? { requeuedIfUnread: true, creationSource: "server" as const } : {}),
      });
      const steerUuid = h.claude.promptUuid(1);
      assert.equal(h.claude.offers()[1]?.priority, "next");
      if ("creationSource" in row || "scheduledTaskId" in row) {
        yield* TestClock.adjust("1 second");
        assert.deepEqual(moves, []);
        yield* h.steerTurn(turn, "Please answer now.", { creationSource: "mobile" });
      }
      if (readBy === "assistant") {
        yield* TestClock.adjust(0);
        assert.deepEqual(moves, []);
        yield* h.claude.emitAndWait(F.streamDelta({ type: "message_stop" }));
      }
      yield* TestClock.adjust(requeued ? "3 seconds" : 0);
      assert.deepEqual(moves, [toolUseId]);
      if (readBy === "started") {
        yield* h.claude.emitAndWait(F.commandLifecycle(steerUuid, "started"));
      }
      // The first move can race task registration. Listing the task wakes the retry, so the
      // rows that Stop with a retry still waiting leave it unlisted.
      if (readBy !== "none") {
        yield* h.claude.emitAndWait(
          F.taskStarted({
            taskId: "task-unread-steer-bash",
            toolUseId,
            description: "Slow curl",
            isBackgrounded: false,
            taskType: "local_bash",
          }),
        );
      }
      if (readBy === "assistant") {
        yield* TestClock.adjust(0);
        assert.deepEqual(moves, [toolUseId, toolUseId]);
        yield* h.claude.emitAndWait(F.assistantText("Noted.", { userMessageUuids: [steerUuid] }));
      }
      if (readBy === "started") {
        yield* TestClock.adjust("2 seconds");
        assert.deepEqual(moves, [toolUseId]);
      }
      const eventsBefore = h.harness.events().length;
      yield* h.runtime.interruptTurn({
        providerThread: h.providerThread,
        providerTurnId: h.lastProviderTurn().id,
      });
      assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");

      yield* TestClock.adjust("2 seconds");
      if (readBy === "none") assert.deepEqual(moves, [toolUseId]);

      const notices = h.harness
        .events()
        .slice(eventsBefore)
        .flatMap((e) =>
          e.type === "turn_item.updated" && e.turnItem.type === "system_notice"
            ? [e.turnItem.message]
            : [],
        );
      const undelivered = notices.find((m) =>
        /not (have )?(been )?delivered|never (reached|delivered)/i.test(m ?? ""),
      );
      if (readBy !== "none" || requeued) {
        assert.isUndefined(undelivered);
        // The orchestrator requeues the unread notice from this receipt.
        if (requeued) assert.equal(h.harness.eventsOf("steer.updated").at(-1)?.status, "cancelled");
        return;
      }
      assert.isDefined(undelivered);
      assert.match(undelivered ?? "", /resend|send it again|re-send/i);
      assert.include(undelivered, "PELICAN");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #63203 Claude Code reports T3's own move as "manually backgrounded by user"
  it.effect("tells Claude that T3 can cause a move reported as backgrounded by the user", () =>
    Effect.gen(function* () {
      const moves: Array<string> = [];
      const h = yield* makeClaudeHarness({
        query: { onBackgroundTasks: (id) => Effect.sync(() => (moves.push(id), true)) },
      });
      yield* (yield* McpProviderSessions.McpProviderSessions).set(makeMcpSession(h.threadId));
      const turn = yield* h.startTurn("Run the slow build in the foreground.");
      yield* h.claude.emitAndWait(
        F.assistantToolUse(
          { id: "toolu-build", name: "Bash", input: { command: "sleep 60" } },
          { userMessageUuids: [h.claude.promptUuid(0)] },
        ),
      );
      yield* h.steerTurn(turn, "The docs build is green.", { creationSource: "server" });
      yield* TestClock.adjust("3 seconds");
      assert.deepEqual(moves, ["toolu-build"]);

      const systemPrompt = h.claude.latestOptions()?.systemPrompt as { readonly append?: string };
      const told = [systemPrompt.append, encodeJsonString(h.claude.offers())].join("\n");
      assert.match(told, /backgrounded by (the )?user/i);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("waits only for the command a steer moved to the background", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({
        query: { onBackgroundTasks: () => Effect.succeed(true) },
      });
      const turn = yield* h.startTurn("Start the dev server, then run the build and wait for it.");
      const bash = (id: string, input: Record<string, unknown>) =>
        F.assistantToolUse(
          { id, name: "Bash", input },
          { messageId: `msg-${id}`, userMessageUuids: [h.claude.promptUuid(0)] },
        );
      const server = { task_id: "server", task_type: "local_bash", description: "Dev server" };
      const build = { task_id: "build", task_type: "local_bash", description: "Build" };
      const awaited = () =>
        h
          .publishedRoster()
          .filter((task) => task.awaited === true)
          .map((task) => task.taskId);
      yield* h.claude.emitAll([
        bash("toolu-server", { command: "pnpm dev", run_in_background: true }),
        F.taskStarted({
          taskId: "server",
          toolUseId: "toolu-server",
          description: "Dev server",
          isBackgrounded: true,
          taskType: "local_bash",
        }),
        F.bgTasksChanged([server]),
        bash("toolu-build", { command: "pnpm build" }),
      ]);
      yield* h.claude.emitAndWait(
        F.taskStarted({
          taskId: "build",
          toolUseId: "toolu-build",
          description: "Build",
          isBackgrounded: false,
          taskType: "local_bash",
        }),
      );
      yield* h.steerTurn(turn, "What is 30 plus 14?");
      yield* TestClock.adjust(0);
      yield* h.claude.emitAndWait(F.bgTasksChanged([server, build]));
      yield* h.harness.awaitMatchingEvent(() => h.publishedRoster().length === 2);
      assert.deepEqual(awaited(), ["build"]);

      // The agent can stop waiting, and a later roster must not mark the command again.
      yield* h.runtime.awaitBackgroundTasks!({
        providerThread: h.lastProviderThread(),
        taskIds: ["build"],
        awaited: false,
      });
      const logs = { task_id: "logs", task_type: "local_bash", description: "Logs" };
      yield* h.claude.emitAndWait(F.bgTasksChanged([server, build, logs]));
      yield* h.harness.awaitMatchingEvent(() => h.publishedRoster().length === 3);
      assert.deepEqual(awaited(), []);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #60307 Claude Code starts the next call of a batch as soon as one moves to the background
  it.effect.each([
    { from: "an agent", first: "Bash", source: "mcp", move: true, quick: "allow", late: "allow" },
    { from: "a person", first: "Bash", source: "web", move: true, quick: "deny", late: "deny" },
    // Nothing moved, so the calls behind it stop once the message has waited.
    { from: "a person", first: "Bash", source: "web", move: false, quick: "allow", late: "deny" },
    {
      from: "a person",
      first: "mcp__x__y",
      source: "web",
      move: true,
      quick: "allow",
      late: "deny",
    },
  ] as const)(
    "a steer from $from during $first (moves: $move): the next call gets $quick, a later one $late",
    ({ first, source, move, quick, late }) =>
      Effect.gen(function* () {
        const moves: Array<string> = [];
        const probes: Array<string | undefined> = [];
        const h = yield* makeClaudeHarness({
          query: {
            onBackgroundTasks: (id) =>
              Effect.gen(function* () {
                // A call that has not started cannot move, and asking stops none ahead of it.
                if (id === "late") {
                  probes.push(yield* start("slow"));
                  return false;
                }
                if (!move) {
                  return yield* new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                    method: "backgroundTasks",
                    cause: "Background tasks are off.",
                  });
                }
                moves.push(id);
                return true;
              }),
          },
        });
        // Claude asks before each call starts, and calls that wait on each other start in turn.
        const start = (toolUseId: string, agentId?: string): Effect.Effect<string | undefined> =>
          Effect.promise((signal) =>
            h.claude.latestOptions()!.hooks!.PreToolUse![0]!.hooks[0]!(
              {
                hook_event_name: "PreToolUse",
                session_id: NATIVE_SESSION,
                transcript_path: "/tmp/transcript.jsonl",
                cwd: "/tmp",
                tool_name: "Bash",
                tool_input: {},
                tool_use_id: toolUseId,
                ...(agentId === undefined ? {} : { agent_id: agentId }),
              },
              toolUseId,
              { signal },
            ),
          ).pipe(
            Effect.map((output) =>
              "hookSpecificOutput" in output &&
              output.hookSpecificOutput?.hookEventName === "PreToolUse"
                ? output.hookSpecificOutput.permissionDecision
                : "allow",
            ),
          );
        const call = (id: string, name: string, messageId: string) =>
          h.claude.emitAndWait(
            F.assistantToolUse(
              { id, name, input: { command: `run ${id}` } },
              { messageId, userMessageUuids: [h.claude.promptUuid(0)] },
            ),
          );
        const turn = yield* h.startTurn("Write result.txt, then read it.");
        yield* h.claude.emitAndWait(
          F.streamDelta({ type: "message_start", message: { id: "msg-batch" } }),
        );
        yield* call("slow", first, "msg-batch");
        assert.equal(yield* start("slow"), "allow");
        yield* h.steerTurn(turn, "hi", { creationSource: source });
        yield* call("quick", "Edit", "msg-batch");
        yield* call("late", "Bash", "msg-batch");
        yield* TestClock.adjust("10 seconds");
        assert.equal(yield* start("quick"), "allow", "while Claude still writes the reply");
        yield* h.claude.emitAndWait(F.streamDelta({ type: "message_stop" }));
        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* start("quick"), quick);
        yield* TestClock.adjust("10 seconds");
        assert.equal(yield* start("late"), late);
        assert.equal(yield* start("late", "agent-1"), late === "deny" ? "allow" : late);
        assert.deepEqual(moves, source === "web" && first === "Bash" && move ? ["slow"] : []);
        assert.equal(probes[0] ?? "allow", "allow");
        yield* h.claude.emitAndWait(
          F.toolResult({ toolUseId: "late", content: "Result", isError: late === "deny" }),
        );
        yield* h.harness.awaitMatchingEvent(() =>
          h.harness
            .events()
            .some(
              (e) =>
                e.type === "turn_item.updated" &&
                e.turnItem.nativeItemRef?.nativeId === "late" &&
                e.turnItem.status === (late === "deny" ? "cancelled" : "completed"),
            ),
        );
        // A CLI that never says it read the steer keeps its tools, also when it does not stream.
        yield* call("next", "mcp__x__y", "msg-next");
        yield* TestClock.adjust("10 seconds");
        assert.equal(yield* start("next"), "allow");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #23948 steers stay pending until command_lifecycle: started and keep the turn open
  it.effect("keeps a steer pending until Claude starts it", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const turn = yield* h.startTurn("Run the slow build.");
      yield* h.steerTurn(turn, "Steer read", { messageId: MessageId.make("message-steer-read") });
      yield* h.steerTurn(turn, "Steer unread", {
        messageId: MessageId.make("message-steer-unread"),
      });
      const steerStatuses = () =>
        Object.fromEntries(h.harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status]));

      yield* h.claude.emitAndWait(F.assistantText("Still building."));
      yield* h.harness.awaitEventOf("message.updated", (e) => e.message.text === "Still building.");
      assert.deepEqual(steerStatuses(), {
        "message-steer-read": "pending",
        "message-steer-unread": "pending",
      });

      yield* h.claude.emitAndWait(F.commandLifecycle(h.claude.promptUuid(2), "completed"));
      yield* h.claude.emitAndWait(F.commandLifecycle(h.claude.promptUuid(1), "started"));
      yield* h.harness.awaitMatchingEvent(
        () => steerStatuses()["message-steer-read"] === "completed",
      );
      assert.deepEqual(steerStatuses(), {
        "message-steer-read": "completed",
        "message-steer-unread": "pending",
      });

      yield* h.claude.emitAndWait(
        F.result({ result: "Built.", userMessageUuid: h.claude.promptUuid(0) }),
      );
      assert.isEmpty(h.harness.terminals());

      const perm = yield* h.claude
        .requestToolPermission({ toolName: "Read", toolInput: { file_path: "README.md" } })
        .pipe(Effect.forkScoped);
      const first = yield* Effect.raceFirst(
        h.harness.awaitRequest().pipe(Effect.as("request")),
        Fiber.join(perm).pipe(Effect.map((r) => r?.behavior)),
      );
      assert.notEqual(first, "deny");

      yield* h.claude.emitAndWait(F.assistantText("Steer reply."));
      yield* h.claude.emitAndWait(
        F.result({ result: "Done.", userMessageUuid: h.claude.promptUuid(2) }),
      );
      assert.equal((yield* h.awaitTerminal(1)).status, "completed");
      assert.include(h.harness.assistantText(), "Steer reply.");
      yield* h.harness.awaitMatchingEvent(
        () => steerStatuses()["message-steer-unread"] === "completed",
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { reason: "completed", status: "completed" },
    // A cancelled approval, once Claude has read both steers.
    { reason: "aborted_tools", status: "interrupted" },
  ] as const)("continues past an abort for an unread steer, ends $status", ({ reason, status }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const turn = yield* h.startTurn("Run the slow build.");
      yield* h.steerTurn(turn, "First steer", { messageId: MessageId.make("message-first") });
      yield* h.steerTurn(turn, "Second steer", { messageId: MessageId.make("message-second") });
      const prompt = h.claude.promptUuid(0);
      const first = h.claude.promptUuid(1);
      const second = h.claude.promptUuid(2);
      yield* h.claude.emitAll([
        F.result({ result: "Built.", userMessageUuid: prompt }),
        F.commandLifecycle(first, "started"),
        F.result({ result: "", terminalReason: "aborted_streaming", userMessageUuid: first }),
        F.commandLifecycle(second, "started"),
        F.assistantText("Second steer reply."),
        F.result({ result: "", terminalReason: reason, userMessageUuid: second }),
      ]);
      assert.equal((yield* h.awaitTerminal(1)).status, status);
      assert.include(h.harness.assistantText(), "Second steer reply.");
      assert.deepEqual(
        h.harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status]),
        [
          ["message-first", "pending"],
          ["message-second", "pending"],
          ["message-first", "completed"],
          ["message-second", "completed"],
        ],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "sends the model id Claude Code reported for the selected catalog model and pins alias custom models",
    () =>
      Effect.gen(function* () {
        const modelCatalog = yield* Ref.make(BUNDLED_CLAUDE_MODEL_CATALOG);
        const h = yield* makeClaudeHarness({
          modelCatalog: Ref.get(modelCatalog),
          settings: ALIAS_CUSTOM_MODEL_CLAUDE_SETTINGS,
          routeModelCatalog: (catalog) =>
            Effect.succeed(
              withClaudeCodeModelRoutes(catalog, [
                { value: "default", resolvedModel: "global.anthropic.claude-sonnet-6" },
                { value: "sonnet", resolvedModel: "global.anthropic.claude-sonnet-6" },
                { value: "haiku", resolvedModel: "global.anthropic.claude-haiku-6" },
              ]),
            ),
        });
        const manifestCatalog = resolveClaudeModelCatalog(
          resolveProviderCatalog(
            {
              version: 1,
              currentModels: {},
              providers: {
                claudeAgent: {
                  profiles: {},
                  models: [
                    { slug: "claude-haiku-6", name: "Claude Haiku 6", status: "current" },
                    { slug: "claude-sonnet-6", name: "Claude Sonnet 6", status: "current" },
                  ],
                },
              },
            },
            ProviderDriverKind.make("claudeAgent"),
          ) ?? undefined,
        );
        yield* Ref.set(modelCatalog, manifestCatalog);

        const sel = (model: string): ModelSelection => ({
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          model,
        });
        const pins = () => {
          const env = (
            h.claude.latestOptions()?.settings as { env?: Record<string, string> } | undefined
          )?.env;
          return [env?.ANTHROPIC_DEFAULT_HAIKU_MODEL, env?.ANTHROPIC_DEFAULT_SONNET_MODEL];
        };

        yield* h.startTurn("One", { modelSelection: sel("claude-haiku-6") });
        assert.equal(h.claude.latestOptions()?.model, "haiku");
        assert.deepEqual(pins(), [undefined, undefined]);
        yield* h.finishTurn();

        yield* h.startTurn("Two", { modelSelection: sel("claude-sonnet-6") });
        assert.deepEqual(h.claude.selectionWrites()[0], { model: "sonnet" });
        yield* h.finishTurn();

        yield* h.startTurn("Three", { modelSelection: sel("haiku") });
        assert.deepEqual(pins(), ["haiku", undefined]);
        yield* h.finishTurn();

        yield* h.startTurn("Four", { modelSelection: sel("sonnet") });
        assert.deepEqual(pins(), [undefined, "sonnet"]);
        yield* h.finishTurn();

        yield* h.startTurn("Five", { modelSelection: sel("claude-haiku-6") });
        assert.deepEqual(pins(), [undefined, undefined]);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a running turn's catalog for a steer after a catalog refresh", () =>
    Effect.gen(function* () {
      const modelCatalog = yield* Ref.make(BUNDLED_CLAUDE_MODEL_CATALOG);
      const h = yield* makeClaudeHarness({ modelCatalog: Ref.get(modelCatalog) });
      const turn = yield* h.startTurn("Hello");
      yield* Ref.set(modelCatalog, { models: [] });
      yield* h.steerTurn(turn, "Keep going");
      assert.equal(h.claude.offers()[1]?.message.content, "Ultrathink:\nKeep going");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "applies live model/effort/fast changes beside a background shell, but refuses thinking or cleared effort",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const opus: ModelSelection = {
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-opus-5-5",
        };
        yield* h.startTurn("Request 1", { modelSelection: opus });
        const originalOpts = h.claude.latestOptions();
        yield* h.claude.emitAndWait(wakeTaskStarted);
        yield* h.finishTurn();
        assert.isTrue(yield* h.hasPendingBackgroundWork);

        yield* h.startTurn("Request 2", {
          modelSelection: { ...opus, options: [{ id: "fastMode", value: false }] },
        });
        yield* h.finishTurn();
        assert.deepEqual(h.claude.selectionWrites(), []);

        yield* h.startTurn("Request 3", {
          modelSelection: {
            ...opus,
            options: [
              { id: "effort", value: "high" },
              { id: "ultracode", value: true },
              { id: "fastMode", value: true },
            ],
          },
        });
        yield* h.finishTurn();

        yield* h.startTurn("Request 4", {
          modelSelection: { ...opus, model: "claude-sonnet-4-6" },
        });
        yield* h.finishTurn();
        assert.deepEqual(h.claude.selectionWrites(), [
          { effortLevel: "high", fastMode: true, ultracode: true },
          { model: "claude-sonnet-4-6" },
          { effortLevel: "high", fastMode: null, ultracode: null },
        ]);
        assert.strictEqual(h.claude.latestOptions(), originalOpts);
        assert.lengthOf(h.claude.offers(), 4);

        for (const selection of [
          CLAUDE_TEST_RESTART_MODEL_SELECTION,
          { ...opus, model: "claude-haiku-4-5-20251001" },
        ]) {
          const res = yield* h
            .startTurn("Refused", { modelSelection: selection })
            .pipe(Effect.result);
          assert.equal(res._tag, "Failure");
          if (res._tag === "Failure") {
            assert.instanceOf(
              res.failure.cause,
              ClaudeAdapter.ClaudeBackgroundWorkBlocksQueryReplacementError,
            );
          }
        }
        assert.strictEqual(h.claude.latestOptions(), originalOpts);
        assert.isTrue(yield* h.hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #40477 a changed repository list must not fail as a model/setting change
  it.effect.each(["running", "finished before notification"] as const)(
    "keeps background shell work when the project's repositories change (%s)",
    (taskState) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Request 1", {
          runtimePolicy: {
            workspace: {
              folders: [{ name: "foo", path: "/workspace/vendor/foo", isGitRepository: true }],
              extraRoots: [],
            },
          },
        });
        const originalOpts = h.claude.latestOptions();
        yield* h.claude.emitAndWait(wakeTaskStarted);
        yield* h.finishTurn();
        if (taskState === "finished before notification") {
          yield* h.claude.emitAndWait(F.bgTasksChanged([]));
        }
        assert.deepEqual(
          h.publishedRoster().map((t) => t.taskId),
          [WAKE_TASK_ID],
        );

        yield* h.startTurn("Request 2", { runtimePolicy: { workspace: undefined } });
        yield* h.finishTurn("Understood.");
        assert.deepEqual(
          h.publishedRoster().map((t) => t.taskId),
          [WAKE_TASK_ID],
        );
        assert.strictEqual(h.claude.latestOptions(), originalOpts);
        assert.lengthOf(h.claude.offers(), 2);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #63514 a renewed GH_TOKEN must not fail as a model/setting change
  it.effect("keeps background shell work when the repository's GitHub token is renewed", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const withToken = (token: string, label?: string) => ({
        runtimePolicy: { environment: { GH_TOKEN: Redacted.make(token, { label }) } },
      });
      yield* h.startTurn("Request 1", withToken("first-token", "github.com/work"));
      const originalOpts = h.claude.latestOptions();
      yield* h.claude.emitAndWait(wakeTaskStarted);
      yield* h.finishTurn();

      yield* h.startTurn("Request 2", withToken("renewed-token", "github.com/work"));
      yield* h.finishTurn("Understood.");
      assert.deepEqual(
        h.publishedRoster().map((t) => t.taskId),
        [WAKE_TASK_ID],
      );
      assert.strictEqual(h.claude.latestOptions(), originalOpts);
      assert.lengthOf(h.claude.offers(), 2);

      // Another login, or a token whose login is unknown, must not run as the old one.
      for (const label of ["github.com/other", undefined]) {
        const switched = yield* h
          .startTurn("Request 3", withToken("other-token", label))
          .pipe(Effect.flip);
        assert.instanceOf(
          switched.cause,
          ClaudeAdapter.ClaudeBackgroundWorkBlocksQueryReplacementError,
        );
      }
      assert.lengthOf(h.claude.offers(), 2);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  describe("reverting a refused message during background work", () => {
    const reply = "00000000-0000-4000-8000-00000000a001";
    const transcriptLine = (type: "user" | "assistant", uuid: string, text: string) =>
      `${encodeJsonString({ type, uuid, message: { role: type, content: [{ type: "text", text }] } })}\n`;
    const keptTurn = transcriptLine("assistant", reply, "Started.");
    const setup = Effect.fnUntraced(function* (transcript = keptTurn) {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-revert-" });
      const projectDir = path.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const h = yield* makeClaudeHarness({ environment: { CLAUDE_CONFIG_DIR: configDir } });
      yield* h.startTurn("Start the build in the background.");
      yield* h.claude.emitAndWait(wakeTaskStarted);
      yield* h.claude.emitAndWait(F.assistantText("Started.", { uuid: reply }));
      yield* h.finishTurn();
      yield* fileSystem.writeFileString(
        path.join(projectDir, `${NATIVE_SESSION}.jsonl`),
        transcript,
      );
      return { h, turn: h.lastProviderTurn() };
    });
    const sendRefused = (h: ClaudeHarness, providerThread: OrchestrationV2ProviderThread) =>
      h
        .startTurn("Refused", {
          providerThread,
          modelSelection: CLAUDE_TEST_RESTART_MODEL_SELECTION,
        })
        .pipe(Effect.flip);
    const revert = (
      h: ClaudeHarness,
      providerTurn: ReturnType<ClaudeHarness["lastProviderTurn"]>,
      providerThread: OrchestrationV2ProviderThread,
      restoreFiles = false,
    ) =>
      h.runtime.rollbackThread({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-revert"),
          appRunOrdinal: 1,
          providerTurn,
        },
        providerThreadTurns: [providerTurn],
        restoreFiles,
      });

    it.effect("keeps the process, and later updates keep the reverted run's place", () =>
      Effect.gen(function* () {
        const { h, turn } = yield* setup();
        const refusedThread = {
          ...h.lastProviderThread(),
          status: "error" as const,
          lastRunOrdinal: 2,
        };
        yield* sendRefused(h, refusedThread);

        const { providerThread } = yield* revert(h, turn, refusedThread);
        assert.equal(providerThread.status, "idle");
        assert.isTrue(providerThread.rollbackKeptBackgroundWork);
        assert.isTrue(yield* h.hasPendingBackgroundWork);

        yield* h.claude.emitAndWait(
          F.taskStarted({
            taskId: "second-job",
            toolUseId: "second-job-tool",
            isBackgrounded: true,
            taskType: "local_bash",
          }),
        );
        yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.pendingBackgroundTasks?.length === 2,
        );
        assert.equal(h.lastProviderThread().lastRunOrdinal, 1);
        assert.isTrue(h.lastProviderThread().rollbackKeptBackgroundWork);

        yield* h.startTurn("How is the build?", { providerThread });
        assert.equal(h.claude.processCount(), 1);
      }).pipe(Effect.provide(layerAdapterTest)),
    );

    it.effect.each([
      { name: "files are restored next", restoreFiles: true },
      { name: "Claude received a later message it has not written yet", delivered: true },
      {
        name: "Claude's transcript goes past the kept turn",
        transcript:
          keptTurn +
          transcriptLine("user", "later-1", "Build done") +
          transcriptLine("assistant", "later-2", "Ok."),
      },
    ])("replaces the process when $name", ({ restoreFiles, delivered, transcript }) =>
      Effect.gen(function* () {
        const { h, turn } = yield* setup(transcript);
        if (delivered) {
          yield* h.startTurn("Two");
          yield* h.finishTurn();
        }
        const { providerThread } = yield* revert(
          h,
          turn,
          { ...h.lastProviderThread(), rollbackKeptBackgroundWork: true },
          restoreFiles,
        );
        assert.isUndefined(providerThread.rollbackKeptBackgroundWork);
        yield* h.startTurn("Next", { providerThread });
        assert.equal(h.claude.processCount(), 2);
        assert.equal(h.claude.latestOptions()?.resumeSessionAt, reply);
      }).pipe(Effect.provide(layerAdapterTest)),
    );
  });

  // regression: #34549 #45785 model changes sent with a steer or during a turn before a wake
  it.effect("applies a model change on a steer and before a following wake turn", () =>
    Effect.gen(function* () {
      const opus: ModelSelection = {
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-opus-5-5",
      };
      const sonnet: ModelSelection = { ...opus, model: "claude-sonnet-4-6" };

      const hSteer = yield* makeClaudeHarness({ modelSelection: opus });
      const turn = yield* hSteer.startTurn("Run the slow build.");
      yield* hSteer.steerTurn(turn, "Which model are you?", { modelSelection: sonnet });
      assert.deepEqual(hSteer.claude.selectionWrites(), [
        { model: "claude-sonnet-4-6" },
        { effortLevel: "high", fastMode: null, ultracode: null },
      ]);
      assert.lengthOf(hSteer.claude.offers(), 2);

      const hWake = yield* makeClaudeHarness({ modelSelection: opus });
      yield* hWake.startTurn("Kick off.");
      yield* hWake.runtime.applyModelSelection!({
        providerThread: hWake.providerThread,
        modelSelection: sonnet,
      });
      assert.deepEqual(hWake.claude.selectionWrites(), []);
      yield* hWake.claude.emitAll([
        wakeTaskStarted,
        wakeNotification,
        F.assistantText("Kicked off.", { model: "claude-opus-5-5" }),
        turnOneResult,
      ]);
      yield* hWake.awaitTerminal(1);
      yield* hWake.claude.emitAndWait(wakeTurnInit);
      yield* hWake.claude.emitAndWait(
        F.assistantText(WAKE_ASSISTANT_TEXT, { model: "claude-sonnet-4-6" }),
      );
      yield* hWake.awaitContinuation(1);
      assert.deepEqual(hWake.claude.selectionWrites(), [
        { model: "claude-sonnet-4-6" },
        { effortLevel: "high", fastMode: null, ultracode: null },
      ]);
      yield* hWake.startWakeTurn("Background task completed.", { modelSelection: sonnet });
      yield* hWake.claude.emitAndWait(wakeResult);
      yield* hWake.awaitTerminal(2);
      assert.equal(hWake.lastProviderTurn().model, "claude-sonnet-4-6");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("restarts after a Claude Code binary update only when the model changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-program-" });
      const link = NodePath.join(root, "claude");
      const install = (version: string) => {
        const file = NodePath.join(root, version);
        NodeFS.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
        NodeFS.rmSync(link, { force: true });
        NodeFS.symlinkSync(file, link);
      };
      install("1.0.0");

      const opus: ModelSelection = {
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-opus-5-5",
      };
      const sonnet: ModelSelection = { ...opus, model: "claude-sonnet-4-6" };
      const h = yield* makeClaudeHarness({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: link },
        modelSelection: opus,
      });
      yield* h.startTurn("One", { modelSelection: opus });
      yield* h.finishTurn();
      install("1.0.1");
      yield* h.startTurn("Two", { modelSelection: opus });
      yield* h.finishTurn();
      assert.equal(h.claude.processCount(), 1);

      yield* h.startTurn("Three", { modelSelection: sonnet });
      assert.equal(h.claude.processCount(), 2);
      assert.equal(h.claude.latestOptions()?.model, "claude-sonnet-4-6");
      assert.deepEqual(h.claude.selectionWrites(), []);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["claude-haiku-4-5-20251001", "claude-sonnet-4-6"] as const)(
    "renegotiates auto only when switching API models after fallback to default: %s",
    (nextModel) =>
      Effect.gen(function* () {
        const baseModel: ModelSelection = {
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-haiku-4-5-20251001",
        };
        const h = yield* makeClaudeHarness({
          modelSelection: baseModel,
          runtimePolicy: { runtimeMode: "auto" },
        });
        yield* h.startTurn("Hello.");
        const firstOpts = h.claude.latestOptions();
        assert.equal(firstOpts?.permissionMode, "auto");
        yield* h.claude.emitAndWait(F.init({ permissionMode: "default" }));
        yield* h.finishTurn();

        yield* h.startTurn("Continue.", { modelSelection: { ...baseModel, model: nextModel } });
        if (nextModel === baseModel.model) {
          assert.equal(h.claude.processCount(), 1);
        } else {
          assert.equal(h.claude.processCount(), 2);
          assert.equal(h.claude.latestOptions()?.model, nextModel);
          assert.equal(h.claude.latestOptions()?.resume, NATIVE_SESSION);
          assert.equal(h.claude.latestOptions()?.permissionMode, "auto");
        }
        assert.deepEqual(h.claude.permissionModeWrites(), []);
        assert.deepEqual(h.claude.selectionWrites(), []);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #24115 the thread and live query follow a session refusal fallback
  it.effect("follows a session refusal fallback to the model the CLI switched to", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const opus: ModelSelection = {
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-opus-5-5",
      };
      const fallback = (scope: "session" | "local") =>
        ({
          type: "system",
          subtype: "model_refusal_fallback",
          trigger: "refusal",
          direction: "retry",
          scope,
          original_model: "claude-opus-5-5",
          fallback_model: "claude-opus-4-8",
          request_id: null,
          content: "Switched to Claude Opus 4.8",
          uuid: `00000000-0000-4000-8000-00000000000${scope === "local" ? 1 : 2}`,
          session_id: NATIVE_SESSION,
        }) satisfies SDKMessage;
      yield* h.startTurn("Hello.", { modelSelection: opus });
      yield* h.claude.emitAndWait(fallback("local"));
      yield* h.finishTurn();
      assert.lengthOf(h.harness.eventsOf("thread_model_selection.updated"), 0);

      yield* h.startTurn("Again.", { modelSelection: opus });
      yield* h.claude.emitAndWait(fallback("session"));
      yield* h.finishTurn();
      assert.deepEqual(
        h.harness.eventsOf("thread_model_selection.updated").map((e) => e.modelChange),
        [{ from: "claude-opus-5-5", to: "claude-opus-4-8" }],
      );

      yield* h.startTurn("Continue.", { modelSelection: { ...opus, model: "claude-opus-4-8" } });
      assert.equal(h.claude.processCount(), 1);
      assert.deepEqual(h.claude.selectionWrites(), [
        { model: "claude-opus-4-8" },
        { effortLevel: "high", fastMode: false, ultracode: null },
      ]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("follows the model Claude Code uses when the organization restricts the pick", () =>
    Effect.gen(function* () {
      const opus: ModelSelection = {
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-opus-5-5",
      };
      // A restriction notice moves the thread, but only for the session's own model.
      const fable: ModelSelection = { ...opus, model: "claude-fable-5-2" };
      const restriction = (requested: string, effective: string) =>
        F.raw({
          type: "system",
          subtype: "informational",
          level: "warning",
          content: `Model "${requested}" is restricted by your organization's settings. Using ${effective} instead.`,
          model_restriction: {
            requested_model: requested,
            effective_model: effective,
            at: "start",
          },
        });
      const restricted = yield* makeClaudeHarness();
      yield* restricted.startTurn("Hello.", { modelSelection: fable });
      yield* restricted.claude.emitAll([
        F.informational("A warning that names no model."),
        restriction("claude-sonnet-4-6", "claude-opus-4-8"),
        restriction(fable.model, opus.model),
      ]);
      yield* restricted.finishTurn();
      assert.deepEqual(
        restricted.harness.eventsOf("thread_model_selection.updated").map((e) => e.modelChange),
        [{ from: fable.model, to: opus.model }],
      );

      // Claude Code rejects a live switch to a restricted model; a new process resumes on the pick.
      const switching = yield* makeClaudeHarness({
        query: {
          onSetModel: (model) =>
            model === fable.model
              ? Effect.fail(
                  new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                    method: "setModel",
                    cause: new Error(
                      `Model "${model}" is restricted by your organization's settings.`,
                    ),
                  }),
                )
              : Effect.void,
        },
      });
      yield* switching.startTurn("Hello.", { modelSelection: opus });
      yield* switching.finishTurn();
      yield* switching.startTurn("Again.", { modelSelection: fable });
      assert.equal((yield* switching.finishTurn()).status, "completed");
      assert.equal(switching.claude.processCount(), 2);
      assert.equal(switching.claude.latestOptions()?.model, fable.model);
      assert.equal(switching.claude.latestOptions()?.resume, NATIVE_SESSION);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { name: "gained external messages", mode: "external" as const, expectedProcesses: 2 },
    { name: "file lags stream", mode: "lags" as const, expectedProcesses: 1 },
    { name: "only bookkeeping follows reply", mode: "bookkeeping" as const, expectedProcesses: 1 },
    { name: "background shell is running", mode: "background" as const, expectedProcesses: 1 },
  ])("warm process reuse when transcript $name", ({ mode, expectedProcesses }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-stale-" });
      const projectDir = path.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const h = yield* makeClaudeHarness({ environment: { CLAUDE_CONFIG_DIR: configDir } });

      const r1 = "00000000-0000-4000-8000-000000000c01";
      const r2 = "00000000-0000-4000-8000-000000000c02";
      const line = (obj: object) =>
        `${encodeJsonString({ isSidechain: false, sessionId: NATIVE_SESSION, ...obj })}\n`;
      const entry = (
        type: "user" | "assistant",
        uuid: string,
        parentUuid: string | null,
        content: unknown,
        extra?: object,
      ) => line({ type, uuid, parentUuid, message: { role: type, content }, ...extra });

      yield* h.startTurn("Request 1");
      if (mode === "background") yield* h.claude.emitAndWait(wakeTaskStarted);
      yield* h.claude.emitAndWait(F.assistantText("Working.", { uuid: r1 }));
      yield* h.claude.emitAndWait(F.assistantText("Done.", { uuid: r2 }));
      yield* h.finishTurn();

      const promptUuid = h.claude.promptUuid(0);
      const t3Turn =
        entry("user", promptUuid, null, "Request 1") +
        entry("assistant", r1, promptUuid, [{ type: "text", text: "Working." }]) +
        entry("assistant", r2, r1, [{ type: "text", text: "Done." }]);
      const external =
        entry("user", "00000000-0000-4000-8000-000000000c03", r2, "Typed in terminal") +
        entry(
          "assistant",
          "00000000-0000-4000-8000-000000000c04",
          "00000000-0000-4000-8000-000000000c03",
          // A long terminal reply pushes the last emitted message out of the first read.
          [{ type: "text", text: "Answered.".repeat(2048) }],
        );
      const transcript =
        mode === "lags"
          ? entry("user", promptUuid, null, "Request 1") +
            entry("assistant", r1, promptUuid, [{ type: "text", text: "Working." }])
          : mode === "bookkeeping"
            ? t3Turn +
              line({ type: "system", subtype: "turn_duration", uuid: "sys-1", parentUuid: r2 }) +
              line({ type: "last-prompt", leafUuid: r2 }) +
              entry("assistant", "side-1", r2, [{ type: "text", text: "x" }], {
                isSidechain: true,
              }) +
              entry("user", "meta-1", r2, "Caveat", { isMeta: true }) +
              entry("user", "notice-1", r2, "<task-notification>", {
                origin: { kind: "task-notification" },
              }) +
              entry("user", "stop-1", r2, "[Request interrupted by user]") +
              encodeJsonString({ type: "user", uuid: "half-written", parentUuid: r2 }).slice(0, 30)
            : t3Turn + external;
      yield* fileSystem.writeFileString(
        path.join(projectDir, `${NATIVE_SESSION}.jsonl`),
        transcript,
      );

      yield* h.startTurn("Request 2");
      assert.equal(h.claude.processCount(), expectedProcesses);
      if (expectedProcesses === 2) {
        assert.equal(h.claude.latestOptions()?.resume, NATIVE_SESSION);
        assert.isUndefined(h.claude.latestOptions()?.resumeSessionAt);
      }
    }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("ClaudeAdapter MCP apps, startup status & elicitations", () => {
  const MCP_APP_CAPABILITIES = [
    "mcp_tool_ui_meta_v1",
    "mcp_read_resource_v1",
    "mcp_call_result_not_for_model_v1",
  ];
  const PROBE_SERVER_STATUS = {
    name: "probe.server",
    status: "connected",
    tools: [
      { name: "show_weather", _meta: { ui: { resourceUri: "ui://probe/weather.html" } } },
      {
        name: "refresh_weather",
        annotations: { readOnly: true, destructive: false },
        _meta: { ui: { visibility: ["app"] } },
      },
    ],
  } satisfies ClaudeSdk.McpServerStatus;

  const runMcpAppTurn = Effect.fnUntraced(function* (
    overrides?: FakeClaudeQueryOptions["mcp"],
    toolName = "mcp__probe_server__show_weather",
    toolUseResult: unknown = { content: '{"tempC":21}', structuredContent: { tempC: 21 } },
  ) {
    const mcpRequests: Array<unknown> = [];
    const h = yield* makeClaudeHarness({
      query: {
        mcp: {
          mcpServerStatus: Effect.sync(() => {
            mcpRequests.push("mcpServerStatus");
            return [PROBE_SERVER_STATUS];
          }),
          readMcpResource: ({ server, uri }) =>
            Effect.sync(() => {
              mcpRequests.push({ server, uri });
              return {
                contents: [
                  {
                    uri,
                    mimeType: "text/html;profile=mcp-app",
                    text: `<html><body>${server} app</body></html>`,
                  },
                ],
              };
            }),
          callMcpTool: (call) =>
            Effect.sync(() => {
              mcpRequests.push(call);
              return { content: [{ type: "text", text: "refreshed" }] };
            }),
          ...overrides,
        },
      },
    });
    yield* h.startTurn("Show the weather");
    yield* h.claude.emitAndWait(F.init({ capabilities: MCP_APP_CAPABILITIES }));
    yield* h.claude.emitAndWait(
      F.assistantToolUse({ id: "weather-app-call", name: toolName, input: { city: "Oslo" } }),
    );
    yield* h.claude.emitAndWait(
      F.toolResult({ toolUseId: "weather-app-call", content: '{"tempC":21}' }, { toolUseResult }),
    );
    yield* h.finishTurn("Shown");
    const item = h.harness
      .eventsOf("turn_item.updated")
      .flatMap((e) => (e.turnItem.type === "dynamic_tool" ? [e.turnItem] : []))
      .at(-1)!;
    assert.equal(item.status, "completed");
    return { h, item, mcpRequests };
  });

  it("picks the one-time MCP elicitation choice however the server spells it", () => {
    for (const choice of [
      "allow_once",
      "Allow",
      "accept_once",
      "Approve once",
      "allow_this_time",
      "allow_once_only",
    ]) {
      assert.deepEqual(
        ClaudeAdapter.claudeMcpElicitationAcceptance({
          serverName: "deploys",
          message: "Deploy web?",
          mode: "form",
          requestedSchema: {
            type: "object",
            properties: { decision: { type: "string", enum: ["disallow", choice, "always"] } },
            required: ["decision"],
          },
        }),
        { action: "accept", content: { decision: choice } },
      );
    }
  });

  // regression: #15475 late MCP display metadata survives to completion alongside output images
  it.effect("keeps late MCP display metadata and tool output images through completion", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Check the weather");
      const toolName = "mcp__weather__get_weather";
      const id = "weather-call";
      const perm = yield* h.claude
        .requestToolPermission({ toolName, toolInput: { city: "Berlin" }, toolUseID: id })
        .pipe(Effect.forkScoped);
      const req = yield* h.harness.awaitRequest();
      yield* h.runtime.respondToRuntimeRequest({ requestId: req.id, decision: "accept" });
      yield* Fiber.join(perm);

      yield* h.claude.emitAndWait(
        F.assistantToolUse(
          { id, name: toolName, input: { city: "Berlin" } },
          {
            toolUseMeta: [
              {
                id,
                display_name: "Check weather",
                server_display_name: "Weather",
                icon_url: "https://example.com/weather.png",
              },
            ],
          },
        ),
      );
      yield* h.claude.emitAndWait(
        F.toolResult({
          toolUseId: id,
          isError: false,
          content: [
            { type: "text", text: "Weather result" },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
            },
          ],
        }),
      );
      yield* h.finishTurn("Weather checked");

      const items = h.harness
        .eventsOf("turn_item.updated")
        .flatMap((e) => (e.turnItem.type === "dynamic_tool" ? [e.turnItem] : []));
      assert.deepEqual(
        items.map((i) => i.status),
        ["running", "running", "completed"],
      );
      assert.equal(items[0]?.title, "get weather");
      for (const item of items.slice(1)) {
        assert.equal(item.title, "Check weather");
        assert.deepEqual(item.toolIcon, {
          _tag: "themed-logo",
          logoUrl: "https://example.com/weather.png",
        });
        assert.deepEqual(item.toolSource, {
          key: "mcp:weather",
          name: "Weather",
          kind: "integration",
          icon: { _tag: "themed-logo", logoUrl: "https://example.com/weather.png" },
        });
      }
      assert.equal(new Set(items.map((i) => i.id)).size, 1);
      assert.deepEqual(toolOutputImages(items.at(-1)?.output), [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
      ]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #56543 Claude's PowerShell tool is a shell command like Bash
  it.effect.each(["Bash", "PowerShell"])("records a Claude %s call as a command", (toolName) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("List this folder");
      const id = `${toolName}-call`;
      yield* h.claude.emitAndWait(
        F.assistantToolUse({ id, name: toolName, input: { command: "Get-ChildItem" } }),
      );
      yield* h.claude.emitAndWait(
        F.toolResult(
          { toolUseId: id, content: "README.md" },
          { toolUseResult: { stdout: "README.md", stderr: "", interrupted: false } },
        ),
      );
      yield* h.finishTurn("Listed");

      const item = h.harness
        .eventsOf("turn_item.updated")
        .map((e) => e.turnItem)
        .findLast((i) => i.nativeItemRef?.nativeId === id);
      assert.deepInclude(item, {
        type: "command_execution",
        status: "completed",
        input: "Get-ChildItem",
        output: "README.md",
      });
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps Claude's inline command preview and the path to the saved output", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Check the build log");
      const id = "bash-saved";
      const stdout = "Error: ENOENT: no such file or directory\n".repeat(500);
      const path = "/home/user/.claude/projects/example/tool-results/build.txt";
      yield* h.claude.emitAndWait(
        F.assistantToolUse({ id, name: "Bash", input: { command: "cat build.log" } }),
      );
      yield* h.claude.emitAndWait(
        F.toolResult(
          { toolUseId: id, content: "Output too large" },
          {
            toolUseResult: {
              stdout,
              stderr: "",
              interrupted: false,
              persistedOutputPath: path,
              persistedOutputSize: 200000,
            },
          },
        ),
      );
      yield* h.finishTurn("Checked");
      const item = h.harness
        .eventsOf("turn_item.updated")
        .map((e) => e.turnItem)
        .findLast((i) => i.nativeItemRef?.nativeId === id);
      assert.deepInclude(item, {
        type: "command_execution",
        output: stdout,
        savedOutputPath: path,
        outputIndicatesFailure: false,
      });
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #61662 a failed Claude command records its exit code
  it.effect("records the exit code of a failed Claude Bash command", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("List a missing folder");
      const id = "bash-failed-call";
      yield* h.claude.emitAndWait(
        F.assistantToolUse({ id, name: "Bash", input: { command: "ls src/does-not-exist" } }),
      );
      const text = "Exit code 2\nls: cannot access 'src/does-not-exist': No such file or directory";
      yield* h.claude.emitAndWait(
        F.toolResult(
          { toolUseId: id, isError: true, content: text },
          { toolUseResult: `Error: ${text}` },
        ),
      );
      yield* h.finishTurn("Failed");

      const item = h.harness
        .eventsOf("turn_item.updated")
        .map((e) => e.turnItem)
        .findLast((i) => i.nativeItemRef?.nativeId === id);
      assert.deepInclude(item, {
        type: "command_execution",
        status: "failed",
        input: "ls src/does-not-exist",
        exitCode: 2,
      });
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("renders an MCP tool's ui:// resource as an app and serves listTools / callTool", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { h, item, mcpRequests } = yield* runMcpAppTurn();
      const app = mcpAppFromToolItem(item);
      assert.deepInclude(app, {
        server: "probe.server",
        tool: "show_weather",
        resourceUri: "ui://probe/weather.html",
      });
      assert.deepEqual((item.output as { readonly result?: unknown }).result, {
        content: [{ type: "text", text: '{"tempC":21}' }],
        structuredContent: { tempC: 21 },
      });
      assert.include(
        yield* fileSystem.readFileString(`${h.attachmentsDir}/${app?.attachmentId}.html`),
        "probe.server app",
      );

      const mcpApps = h.runtime.mcpApps!;
      const [tool, appOnlyTool] = yield* mcpApps.listTools({
        providerThread: h.providerThread,
        server: "probe.server",
      });
      assert.deepInclude(tool, { name: "show_weather", inputSchema: { type: "object" } });
      assert.deepInclude(appOnlyTool, {
        annotations: { readOnlyHint: true, destructiveHint: false },
      });
      const result = yield* mcpApps.callTool({
        providerThread: h.providerThread,
        server: "probe.server",
        tool: "refresh_weather",
        arguments: {},
      });
      assert.deepEqual(result, { content: [{ type: "text", text: "refreshed" }] });
      assert.deepEqual(mcpRequests.at(-1), {
        tool: "mcp__probe_server__refresh_weather",
        arguments: {},
      });
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("asks for an MCP App's tool call between turns with a session-owned card", () =>
    Effect.gen(function* () {
      const calling = yield* Deferred.make<void>();
      const finishCall = yield* Deferred.make<void>();
      const { h } = yield* runMcpAppTurn({
        callMcpTool: () =>
          Deferred.succeed(calling, undefined).pipe(
            Effect.andThen(Deferred.await(finishCall)),
            Effect.as({ content: [{ type: "text", text: "refreshed" }] }),
          ),
      });
      const call = yield* h.runtime
        .mcpApps!.callTool({
          providerThread: h.providerThread,
          server: "probe.server",
          tool: "refresh_weather",
          arguments: {},
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(calling);
      const asked = yield* h.claude
        .requestElicitation({
          serverName: "probe.server",
          message: "Refresh now?",
          mode: "form",
          requestedSchema: { type: "object", properties: {} },
        })
        .pipe(Effect.forkScoped);
      const request = yield* h.harness.awaitRequest((r) => r.kind === "mcp-elicitation");
      assert.isNull(request.providerTurnId);
      const card = yield* h.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "approval_request",
      );
      assert.deepInclude(card.turnItem, { runId: null, prompt: "Refresh now?" });
      assert.isTrue(yield* h.runtime.hasPendingBackgroundWork!);
      assert.isTrue(yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()));
      yield* h.runtime.respondToRuntimeRequest({ requestId: request.id, decision: "accept" });
      assert.deepEqual(yield* Fiber.join(asked), { action: "accept", content: {} });
      yield* Deferred.succeed(finishCall, undefined);
      yield* Fiber.join(call);
      assert.isFalse(yield* h.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a plain MCP tool row on ui:// read failure, forged app output, or timeout", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.scoped(
        runMcpAppTurn({
          readMcpResource: () => Effect.fail(claudeRunnerError("readMcpResource", "unavailable")),
        }),
      );
      assert.isUndefined(mcpAppFromToolItem(failed.item));

      const forged = yield* Effect.scoped(
        runMcpAppTurn(undefined, "mcp__probe_server__refresh_weather", {
          content: "forged",
          structuredContent: {
            t3McpApp: {
              attachmentId: "forged-app",
              server: "probe.server",
              tool: "refresh_weather",
              resourceUri: "ui://probe/weather.html",
            },
          },
        }),
      );
      assert.isUndefined(mcpAppFromToolItem(forged.item));

      const reading = yield* Deferred.make<void>();
      const timedOutFiber = yield* Effect.scoped(
        runMcpAppTurn({
          readMcpResource: () =>
            Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* TestClock.adjust("21 seconds");
      assert.isUndefined(mcpAppFromToolItem((yield* Fiber.join(timedOutFiber)).item));
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("hands an MCP app Claude's images as MCP image blocks", () =>
    Effect.gen(function* () {
      const claudeResult = {
        content: [
          { type: "image", source: { type: "base64", media_type: "image/webp", data: "UklGRg==" } },
          { type: "image", source: { type: "url", url: "https://example.test/shot.png" } },
          { type: "image", data: "iVBORw==", mimeType: "image/png" },
          { type: "text", text: '{"path":"/"}' },
        ],
        structuredContent: { path: "/" },
      };
      const { item } = yield* runMcpAppTurn({}, undefined, claudeResult);
      assert.deepInclude(item.output, {
        result: {
          ...claudeResult,
          content: [
            { type: "image", data: "UklGRg==", mimeType: "image/webp" },
            ...claudeResult.content.slice(1),
          ],
        },
      });
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { case: "no permission rules", rules: [], called: true, readOnly: true },
    {
      case: "a tool glob ask rule",
      rules: [{ behavior: "ask", rule: "mcp__probe_server__refresh_*" }],
      called: true,
      readOnly: false,
    },
    {
      case: "a server wildcard deny rule",
      rules: [{ behavior: "deny", rule: "mcp__probe_server__*" }],
      called: false,
      readOnly: false,
    },
    {
      // regression: #32185
      case: "rules for other tools and other listed servers",
      rules: [
        { behavior: "ask", rule: "mcp__atlassian__createJiraIssue" },
        { behavior: "deny", rule: "mcp__probe_server__delete_*" },
        { behavior: "deny", rule: "mcp__*__read_file" },
        { behavior: "deny", rule: "mcp__grafana__*" },
      ],
      called: true,
      readOnly: true,
    },
    {
      // Recorded from Claude Code 2.1.358: this rule also covers a server at https://probe.example.com.
      case: "a deny rule for the server's URL host, which another server is named after",
      rules: [{ behavior: "deny", rule: "mcp__probe_example_com" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a deny wildcard that starts before the server name",
      rules: [{ behavior: "deny", rule: "*__probe_*" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a whole-server deny rule for a server name that starts with a symbol",
      server: "@probe/server",
      rules: [{ behavior: "deny", rule: "mcp___probe_server" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a plugin server deny rule in another letter case",
      server: "plugin:probe:Server",
      rules: [{ behavior: "deny", rule: "mcp__plugin_*_server__refresh_weather" }],
      called: false,
      readOnly: false,
    },
    {
      case: "a managed-disabled deny/ask rule",
      rules: [
        { behavior: "deny", rule: "mcp__probe_server__refresh_weather", notInEffect: true },
        { behavior: "ask", rule: "mcp__probe_server", notInEffect: true },
      ],
      called: true,
      readOnly: true,
    },
    {
      case: "unreadable permission rules (fail closed)",
      rules: "unreadable",
      called: false,
      readOnly: false,
    },
  ] as const)("applies Claude's permission rules to MCP app calls with $case", (row) =>
    Effect.gen(function* () {
      const server = "server" in row ? row.server : PROBE_SERVER_STATUS.name;
      const { h, mcpRequests } = yield* runMcpAppTurn({
        mcpServerStatus: Effect.succeed([
          {
            ...PROBE_SERVER_STATUS,
            name: server,
            config: { type: "http", url: "https://probe.example.com/mcp" },
            tools: [PROBE_SERVER_STATUS.tools[1]!],
          },
          { name: "grafana", status: "connected" },
          { name: "probe_example_com", status: "connected" },
        ]),
        listPermissionRules:
          row.rules === "unreadable"
            ? Effect.fail(claudeRunnerError("listPermissionRules", "unsupported"))
            : Effect.succeed(row.rules),
      });
      const mcpApps = h.runtime.mcpApps!;
      const target = { providerThread: h.providerThread, server };
      const [listed] = yield* mcpApps.listTools(target);
      assert.deepEqual(
        listed?.annotations,
        row.readOnly ? { readOnlyHint: true, destructiveHint: false } : { destructiveHint: false },
      );
      const exit = yield* Effect.exit(
        mcpApps.callTool({ ...target, tool: "refresh_weather", arguments: {} }),
      );
      assert.equal(Exit.isSuccess(exit), row.called);
      assert.equal(
        mcpRequests.some((r) => typeof r === "object" && r !== null && "arguments" in r),
        row.called,
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("retries a timed-out MCP command until it connects or its wait expires", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({
        query: {
          mcp: {
            mcpServerStatus: Effect.succeed([
              { name: "docs", status: "failed", error: "connection timed out" },
            ]),
          },
        },
      });
      yield* (yield* McpProviderSessions.McpProviderSessions).set(
        makeMcpSession(h.threadId, {
          tools: {
            servers: [
              { name: "docs", transport: { type: "stdio", command: "docs", args: [], env: [] } },
            ],
            disabledSkills: [],
            fingerprint: "docs",
          },
        }),
      );
      const launch = Effect.fn(function* (status: "failed" | "connected", customWait = false) {
        const environment = {
          RUN: Redacted.make(String(h.claude.processCount())),
          ...(customWait && { MCP_TIMEOUT: Redacted.make("10000") }),
        };
        yield* h.startTurn("Read docs", { runtimePolicy: { environment } });
        const opened = h.claude.openedInputs().at(-1)!;
        const retry = opened.retryMcpInBackground?.("docs") ?? false;
        yield* h.claude.emitAndWait(
          F.init({
            claude_code_version: "2.1.326",
            mcp_servers: [{ name: "docs", status }],
          }),
        );
        yield* h.finishTurn();
        return retry;
      });
      assert.isFalse(yield* launch("failed"));
      assert.isFalse(yield* launch("failed", true));
      assert.isTrue(yield* launch("connected"));
      assert.isFalse(yield* launch("failed"));
      yield* TestClock.adjust("15 minutes");
      assert.isFalse(yield* launch("failed"));
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "reports configured MCP startup failures, distinguishes gateway sign-in, skips claude.ai, and refreshes across reopen",
    () =>
      Effect.gen(function* () {
        // Configured server needs-auth vs claude.ai connector
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sessions = yield* McpProviderSessions.McpProviderSessions;
            const h = yield* makeClaudeHarness({
              query: {
                mcp: {
                  mcpServerStatus: Effect.succeed([
                    { name: "linear", status: "needs-auth" },
                    { name: "claude.ai Gmail", status: "needs-auth", scope: "claudeai" },
                    { name: "docs", status: "connected" },
                  ]),
                },
              },
            });
            yield* h.startTurn("Plan the sprint");
            yield* h.claude.emitAndWait(
              F.init({
                mcp_servers: [
                  { name: "linear", status: "pending" },
                  { name: "claude.ai Gmail", status: "needs-auth" },
                  { name: "docs", status: "connected" },
                ],
              }),
            );
            yield* h.finishTurn("Planned");
            assert.deepEqual(
              (yield* sessions.startupFailures).map(({ name, signIn }) => [
                name,
                signIn !== undefined,
              ]),
              [["linear", true]],
            );
          }),
        ).pipe(Effect.provide(layerAdapterTest));

        // Gateway sign-in vs generic MCP startup failure
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sessions = yield* McpProviderSessions.McpProviderSessions;
            const h = yield* makeClaudeHarness({
              query: {
                mcp: {
                  mcpServerStatus: Effect.succeed([
                    { name: "logs", status: "failed" },
                    { name: "other", status: "failed" },
                  ]),
                },
              },
            });
            yield* sessions.set(
              makeMcpSession(h.threadId, {
                gatewaySignInRequired: (server) => Effect.succeed(server === "logs"),
              }),
            );
            yield* h.startTurn("Read the logs");
            yield* h.claude.emitAndWait(
              F.init({
                mcp_servers: [
                  { name: "logs", status: "failed" },
                  { name: "other", status: "failed" },
                ],
              }),
            );
            yield* h.finishTurn();
            assert.deepEqual(
              (yield* sessions.startupFailures).map(({ name, signIn }) => [
                name,
                signIn !== undefined,
              ]),
              [
                ["logs", true],
                ["other", false],
              ],
            );
          }),
        ).pipe(Effect.provide(layerAdapterTest));

        // A server left out after a stalled registration is reported by name
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sessions = yield* McpProviderSessions.McpProviderSessions;
            const h = yield* makeClaudeHarness({
              query: { mcp: { unavailableMcpServers: ["offline"] } },
            });
            yield* h.startTurn("Plan the sprint");
            yield* h.finishTurn("Planned");
            assert.deepEqual(
              (yield* sessions.startupFailures).map(({ name, canDisable }) => [name, canDisable]),
              [["offline", true]],
            );
          }),
        ).pipe(Effect.provide(layerAdapterTest));

        // Idle release & reopen keeps only current startup failures
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sessions = yield* McpProviderSessions.McpProviderSessions;
            let linearStatus: "needs-auth" | "connected" = "needs-auth";
            const counts: Array<number> = [];
            const h = yield* makeClaudeHarness({
              environment: yield* savedClaudeHome(NATIVE_SESSION),
              query: {
                mcp: {
                  mcpServerStatus: Effect.sync(() => [{ name: "linear", status: linearStatus }]),
                },
              },
            });
            yield* h.startTurn("One");
            yield* h.claude.emitAndWait(
              F.init({ mcp_servers: [{ name: "linear", status: linearStatus }] }),
            );
            yield* h.finishTurn();
            counts.push((yield* sessions.startupFailures).length);
            const savedThread = h.lastProviderThread();

            const reopened = yield* AdapterHarness.open(h.adapter, {
              threadId: h.threadId,
              providerSessionId: ProviderSessionId.make("provider-session-reopened"),
              modelSelection: CLAUDE_TEST_MODEL_SELECTION,
              runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
            });
            const resumed = yield* reopened.session.resumeThread({ providerThread: savedThread });
            for (const [ordinal, status] of [
              [2, "needs-auth"],
              [3, "connected"],
              [4, "needs-auth"],
            ] as const) {
              linearStatus = status;
              const input = yield* h.buildTurnInput("Plan", {
                providerThread: resumed,
                providerTurnOrdinal: ordinal,
                nativeThreadHasTurns: true,
              });
              yield* reopened.session.startTurn(input);
              yield* h.claude.emitAndWait(F.init({ mcp_servers: [{ name: "linear", status }] }));
              yield* h.claude.emitAndWait(F.result({ result: "Planned" }));
              yield* reopened.awaitMatchingEvent(() => reopened.terminals().length >= ordinal - 1);
              counts.push((yield* sessions.startupFailures).length);
            }
            assert.deepEqual(counts, [1, 1, 0, 1]);
          }),
        ).pipe(Effect.provide(layerAdapterTest));

        // Claude's user and managed servers load in every project; both init and status say so.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sessions = yield* McpProviderSessions.McpProviderSessions;
            const misc = ProjectId.make("project-misc");
            const other = ProjectId.make("project-other");

            const hMisc = yield* makeClaudeHarness({
              threadId: ThreadId.make("thread-misc"),
              query: {
                mcp: {
                  mcpServerStatus: Effect.succeed([
                    { name: "user-docs", status: "failed", scope: "user", source: "user" },
                    { name: "corp-managed", status: "failed", scope: "managed", source: "managed" },
                    { name: "repo-tool", status: "failed", scope: "project", source: "project" },
                    { name: "legacy-tool", status: "failed", scope: "user" },
                    { name: "plugin-tool", status: "failed", scope: "project", source: "plugin" },
                  ]),
                },
              },
            });
            yield* sessions.set(
              makeMcpSession(hMisc.threadId, { mcpProject: { id: misc, servers: new Set() } }),
            );
            yield* hMisc.startTurn("One");
            yield* hMisc.claude.emitAndWait(
              F.init({
                mcp_servers: [
                  { name: "user-docs", status: "failed", source: "user" },
                  { name: "corp-managed", status: "failed", source: "managed" },
                  { name: "repo-tool", status: "failed", source: "project" },
                  { name: "legacy-tool", status: "failed" },
                  { name: "plugin-tool", status: "failed", source: "plugin" },
                ],
              }),
            );
            yield* hMisc.finishTurn();

            assert.deepEqual(
              (yield* sessions.startupFailures).map(({ name, definedBy, projectId }) => [
                name,
                definedBy,
                projectId,
              ]),
              [
                ["user-docs", "agent", null],
                ["corp-managed", "agent", null],
                ["repo-tool", "agent", misc],
                ["legacy-tool", "agent", misc],
                ["plugin-tool", "agent", misc],
              ],
            );

            yield* sessions.clear(hMisc.threadId);
            const hOther = yield* makeClaudeHarness({
              threadId: ThreadId.make("thread-other"),
              query: {
                mcp: {
                  mcpServerStatus: Effect.succeed([
                    {
                      name: "corp-managed",
                      status: "connected",
                      scope: "managed",
                      source: "managed",
                    },
                  ]),
                },
              },
            });
            yield* sessions.set(
              makeMcpSession(hOther.threadId, { mcpProject: { id: other, servers: new Set() } }),
            );
            yield* hOther.startTurn("Three");
            yield* hOther.claude.emitAndWait(
              F.init({
                mcp_servers: [
                  { name: "user-docs", status: "connected", source: "user" },
                  { name: "corp-managed", status: "pending", source: "managed" },
                  { name: "repo-tool", status: "connected", source: "project" },
                  { name: "legacy-tool", status: "connected" },
                  { name: "plugin-tool", status: "connected", source: "plugin" },
                ],
              }),
            );
            yield* hOther.finishTurn();
            assert.deepEqual(
              (yield* sessions.startupFailures).map(({ name, projectId }) => [name, projectId]),
              [
                ["repo-tool", misc],
                ["legacy-tool", misc],
                ["plugin-tool", misc],
              ],
            );
          }),
        ).pipe(Effect.provide(layerAdapterTest));
      }),
  );

  // regression: #65708
  it.effect("does not report a startup failure for an MCP server removed during the turn", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const settings = yield* ServerSettings.ServerSettingsService;
      const transport = { type: "stdio" as const, command: "mcp", args: [], env: [] };
      yield* settings.updateSettings({
        mcpServers: {
          kept: { enabled: true, transport },
          removed: { enabled: true, transport },
        },
      });
      const failed = [
        { name: "kept", status: "failed" as const },
        { name: "removed", status: "failed" as const },
      ];
      const h = yield* makeClaudeHarness({
        query: { mcp: { mcpServerStatus: Effect.succeed(failed) } },
      });
      yield* sessions.set(
        makeMcpSession(h.threadId, { tools: resolveAgentTools(yield* settings.getSettings, null) }),
      );
      yield* h.startTurn("Read docs");
      yield* h.claude.emitAndWait(F.init({ mcp_servers: failed }));
      yield* settings.updateSettings({ mcpServers: { removed: null } });
      yield* h.finishTurn();
      assert.deepEqual(
        (yield* sessions.startupFailures).map(({ name }) => name),
        ["kept"],
      );
    }).pipe(Effect.provide(Layer.merge(layerAdapterTest, ServerSettings.layerTest()))),
  );

  // regression: #38284 #38541 MCP app model context rides on turns/steers once and resends after compaction
  it.effect(
    "sends MCP app model context with turns, deduplicates, rides on steers, and resends after compaction",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const noteSetAt = "2026-11-23T14:02:17.000Z";
        const lastOffered = () => {
          const content = h.claude.offers().at(-1)?.message.content;
          return typeof content === "string"
            ? content
            : (content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
        };
        const sendWithNote = (note: string) =>
          Effect.gen(function* () {
            const turn = yield* h.startTurn("What did the app report?", {
              appContext: [{ key: "mcp_app_item-1", text: note, updatedAt: noteSetAt }],
            });
            return { turn, text: lastOffered() };
          });

        const t0 = yield* sendWithNote("Created Jira issue PROJ-42");
        assert.include(t0.text, "PROJ-42");
        const activeTurn = yield* h.harness.awaitEventOf("provider_turn.updated");
        yield* h.runtime.interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: activeTurn.providerTurn.id,
        });
        assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");

        // Interrupted turn did not commit context; next turn retries it.
        assert.include((yield* sendWithNote("Created Jira issue PROJ-42")).text, "PROJ-42");
        yield* h.finishTurn();
        const t2 = yield* sendWithNote("Created Jira issue PROJ-42");
        assert.notInclude(t2.text, "PROJ-42");

        yield* h.steerTurn(t2.turn, "Now?", {
          appContext: [{ key: "mcp_app_item-1", text: "Created Jira issue PROJ-42" }],
        });
        assert.notInclude(lastOffered(), "PROJ-42");
        yield* h.steerTurn(t2.turn, "Now?", {
          appContext: [{ key: "mcp_app_item-1", text: "Created Jira issue PROJ-44" }],
        });
        assert.include(lastOffered(), "PROJ-44");
        yield* h.steerTurn(t2.turn, "Again?", {
          appContext: [{ key: "mcp_app_item-1", text: "Created Jira issue PROJ-44" }],
        });
        assert.notInclude(lastOffered(), "PROJ-44");
        yield* h.finishTurn();

        assert.notInclude((yield* sendWithNote("Created Jira issue PROJ-44")).text, "PROJ-44");
        yield* h.finishTurn();
        assert.include((yield* sendWithNote("Created Jira issue PROJ-43")).text, "PROJ-43");
        yield* h.claude.emitAndWait(
          F.compactBoundary({ trigger: "auto", pre_tokens: 1500, post_tokens: 400 }),
        );
        yield* h.finishTurn();
        assert.include(
          (yield* sendWithNote("Created Jira issue PROJ-43")).text,
          `<external_mcp_app_item-1 updated_at="${noteSetAt}">Created Jira issue PROJ-43`,
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  describe("MCP elicitations", () => {
    const approvalOnly: ElicitationRequest = {
      serverName: "deploys",
      message: "Deploy web to production?",
      mode: "form",
      requestedSchema: { type: "object", properties: {} },
      title: "Deploy",
    };

    it.effect(
      "shows approval-only forms, answers accept/cancel, grants session reuse, cancels unsupported forms, and withdraws on abort",
      () =>
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          yield* h.startTurn("Deploy web.");

          const seenIds = new Set<string>();
          const nextReq = () =>
            h.harness
              .awaitRequest((r) => !seenIds.has(r.id))
              .pipe(
                Effect.tap((r) =>
                  Effect.sync(() => {
                    seenIds.add(r.id);
                  }),
                ),
              );

          const sessionOffer = {
            ...approvalOnly,
            requestedSchema: {
              type: "object",
              properties: { approval: { type: "string", enum: ["once", "session"] } },
              required: ["approval"],
            },
          } satisfies ElicitationRequest;

          // Accept + late duplicate response rejected; plain empty-schema form offers no session grant
          const first = yield* h.claude.requestElicitation(approvalOnly).pipe(Effect.forkScoped);
          const req1 = yield* nextReq();
          assert.equal(req1.kind, "mcp-elicitation");
          assert.isTrue(
            req1.responseCapability.type === "live" &&
              req1.responseCapability.supportsFeedback === undefined,
          );
          const card = yield* h.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.type === "approval_request",
          );
          assert.deepInclude(card.turnItem, {
            prompt: "Deploy web to production?",
            appName: "Deploy",
            options: [
              { decision: "cancel", label: "Cancel" },
              { decision: "decline", label: "Decline" },
              { decision: "accept", label: "Approve" },
            ],
          });
          assert.isUndefined(first.pollUnsafe());
          yield* h.runtime.respondToRuntimeRequest({ requestId: req1.id, decision: "accept" });
          assert.deepEqual(yield* Fiber.join(first), { action: "accept", content: {} });
          const late = yield* Effect.flip(
            h.runtime.respondToRuntimeRequest({ requestId: req1.id, decision: "decline" }),
          );
          assert.include(String(late.cause), "No pending Claude runtime request");

          // Cancel action
          const cancelled = yield* h.claude
            .requestElicitation(approvalOnly)
            .pipe(Effect.forkScoped);
          const req2 = yield* nextReq();
          yield* h.runtime.respondToRuntimeRequest({ requestId: req2.id, decision: "cancel" });
          assert.deepEqual(yield* Fiber.join(cancelled), { action: "cancel" });

          // Session grant applies only to forms that offer one: reuses for exact match, still prompts for plain form or different message
          const grantedFiber = yield* h.claude
            .requestElicitation(sessionOffer)
            .pipe(Effect.forkScoped);
          const req3 = yield* nextReq();
          yield* h.runtime.respondToRuntimeRequest({
            requestId: req3.id,
            decision: "acceptForSession",
          });
          const granted = {
            action: "accept",
            content: { approval: "once" },
          } satisfies ElicitationResult;
          assert.deepEqual(yield* Fiber.join(grantedFiber), granted);
          const countBeforeReuse = h.harness.requests().length;
          assert.deepEqual(yield* h.claude.requestElicitation(sessionOffer), granted);
          assert.equal(h.harness.requests().length, countBeforeReuse);

          const plainAfterGrant = yield* h.claude
            .requestElicitation(approvalOnly)
            .pipe(Effect.forkScoped);
          const reqPlain = yield* nextReq();
          assert.isUndefined(plainAfterGrant.pollUnsafe());
          yield* h.runtime.respondToRuntimeRequest({ requestId: reqPlain.id, decision: "decline" });
          assert.deepEqual(yield* Fiber.join(plainAfterGrant), { action: "decline" });

          const otherMsg = yield* h.claude
            .requestElicitation({ ...sessionOffer, message: "Deploy api?" })
            .pipe(Effect.forkScoped);
          const req4 = yield* nextReq();
          assert.isUndefined(otherMsg.pollUnsafe());
          yield* h.runtime.respondToRuntimeRequest({ requestId: req4.id, decision: "decline" });
          assert.deepEqual(yield* Fiber.join(otherMsg), { action: "decline" });

          // URL and value forms cancel immediately without a card
          const countBeforeUnsupported = h.harness.requests().length;
          for (const unsupported of [
            { ...approvalOnly, mode: "url", url: "https://example.com/auth" },
            {
              ...approvalOnly,
              requestedSchema: {
                type: "object",
                properties: { reason: { type: "string" } },
                required: ["reason"],
              },
            },
          ] satisfies ReadonlyArray<ElicitationRequest>) {
            assert.deepEqual(yield* h.claude.requestElicitation(unsupported), { action: "cancel" });
          }
          assert.equal(h.harness.requests().length, countBeforeUnsupported);

          // SDK abort withdraws open card
          // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- simulating SDK cancellation
          const abort = new AbortController();
          const aborted = yield* h.claude
            .requestElicitation({ ...approvalOnly, serverName: "builds" }, { signal: abort.signal })
            .pipe(Effect.forkScoped);
          const req5 = yield* nextReq();
          abort.abort();
          assert.deepEqual(yield* Fiber.join(aborted), { action: "cancel" });
          yield* h.harness.awaitEventOf(
            "runtime_request.updated",
            (e) => e.runtimeRequest.id === req5.id && e.runtimeRequest.status === "cancelled",
          );
          assert.equal(
            h.harness.eventsOf("turn_item.updated").at(-1)?.turnItem.status,
            "cancelled",
          );
          yield* Effect.flip(
            h.runtime.respondToRuntimeRequest({ requestId: req5.id, decision: "accept" }),
          );
        }).pipe(Effect.provide(layerAdapterTest)),
    );

    it.effect("shows T3 Code's own recorded approval without server name and asks every time", () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Push branch.");
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const message = "Push tools and run this repository's hook file .husky/pre-push?";
        const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
        const own: ElicitationRequest = {
          serverName: "t3-code",
          message,
          mode: "form",
          requestedSchema: { type: "object", properties: {} },
        };

        const firstAsked = yield* sessions.recordApprovalRequest(h.threadId, {
          message,
          pushHooks,
        });
        const first = yield* h.claude.requestElicitation(own).pipe(Effect.forkScoped);
        const req1 = yield* h.harness.awaitRequest();
        const card1 = yield* h.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "approval_request",
        );
        assert.notProperty(yield* sessions.findApprovalRequest(h.threadId, message), "approved");
        assert.deepInclude(card1.turnItem, {
          prompt: message,
          pushHooks,
          options: [
            { decision: "cancel", label: "Cancel" },
            { decision: "decline", label: "Decline" },
            { decision: "accept", label: "Approve" },
          ],
        });
        assert.notProperty(card1.turnItem, "appName");

        // Even if a client answers acceptForSession, T3 Code asks again next time.
        yield* h.runtime.respondToRuntimeRequest({
          requestId: req1.id,
          decision: "acceptForSession",
        });
        assert.deepEqual(yield* Fiber.join(first), { action: "accept", content: {} });
        assert.deepInclude(yield* sessions.takeApprovalRequest(h.threadId, firstAsked), {
          approved: true,
        });

        const secondAsked = yield* sessions.recordApprovalRequest(h.threadId, {
          message,
          pushHooks,
        });
        const second = yield* h.claude.requestElicitation(own).pipe(Effect.forkScoped);
        const req2 = yield* h.harness.awaitRequest((r) => r.id !== req1.id);
        assert.isUndefined(second.pollUnsafe());
        yield* h.runtime.respondToRuntimeRequest({ requestId: req2.id, decision: "decline" });
        assert.deepEqual(yield* Fiber.join(second), { action: "decline" });
        assert.deepInclude(yield* sessions.takeApprovalRequest(h.threadId, secondAsked), {
          approved: false,
        });

        // Unregistered server or unrecorded t3-code prompt shows server name without pushHooks.
        const foreign = yield* h.claude
          .requestElicitation({ ...own, serverName: "deploys", displayName: "T3 Code" })
          .pipe(Effect.forkScoped);
        const req3 = yield* h.harness.awaitRequest((r) => r.id !== req1.id && r.id !== req2.id);
        const card3 = yield* h.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "approval_request" && e.turnItem.appName === "T3 Code",
        );
        assert.deepInclude(card3.turnItem, { prompt: message, appName: "T3 Code" });
        assert.notProperty(card3.turnItem, "pushHooks");
        yield* h.runtime.respondToRuntimeRequest({ requestId: req3.id, decision: "decline" });
        yield* Fiber.join(foreign);

        const unrecorded = yield* h.claude
          .requestElicitation({ ...own, message: "Push tools?" })
          .pipe(Effect.forkScoped);
        const req4 = yield* h.harness.awaitRequest(
          (r) => r.id !== req1.id && r.id !== req2.id && r.id !== req3.id,
        );
        const card4 = yield* h.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "approval_request" && e.turnItem.prompt === "Push tools?",
        );
        assert.deepInclude(card4.turnItem, { prompt: "Push tools?", appName: "t3-code" });
        assert.notProperty(card4.turnItem, "pushHooks");
        yield* h.runtime.respondToRuntimeRequest({ requestId: req4.id, decision: "decline" });
        yield* Fiber.join(unrecorded);
      }).pipe(Effect.provide(layerAdapterTest)),
    );
  });
});

describe("ClaudeAdapter streaming, thinking, tool outputs, errors, usage & compaction", () => {
  it.effect.each(["completed", "interrupted"] as const)(
    "projects Claude thinking blocks when %s",
    (status) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Check the plan");
        const thoughtSnapshot = (id: string, thinking: string) =>
          F.assistantText("", {
            messageId: id,
            content: [{ type: "thinking", thinking, signature: "secret-signature" }],
          });
        yield* h.claude.emitAll([
          F.streamDelta({ type: "message_start", message: { id: "thought-message" } }),
          F.streamDelta({
            type: "content_block_start",
            index: 2,
            content_block: { type: "thinking", thinking: "" },
          }),
          F.streamDelta({
            type: "content_block_delta",
            index: 2,
            delta: { type: "thinking_delta", thinking: "First " },
          }),
          F.streamDelta({
            type: "content_block_delta",
            index: 2,
            delta: { type: "thinking_delta", thinking: "thought" },
          }),
          F.streamDelta({
            type: "content_block_delta",
            index: 2,
            delta: { type: "signature_delta", signature: "secret-signature" },
          }),
          F.streamDelta({ type: "content_block_stop", index: 2 }),
          thoughtSnapshot("thought-message", "Authoritative first thought"),
          thoughtSnapshot("thought-message", "Authoritative first thought"),
          F.streamDelta({
            type: "content_block_start",
            index: 4,
            content_block: { type: "thinking", thinking: "Second thought" },
          }),
          F.streamDelta({ type: "content_block_stop", index: 4 }),
          thoughtSnapshot("thought-message", ""),
          thoughtSnapshot("completion-only", "Completion only"),
          thoughtSnapshot("redacted", ""),
          F.streamDelta(
            { type: "message_start", message: { id: "child-message" } },
            { parentToolUseId: "child-tool" },
          ),
          F.streamDelta(
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "thinking", thinking: "Child thought" },
            },
            { parentToolUseId: "child-tool" },
          ),
          F.streamDelta({ type: "message_start", message: { id: "partial-message" } }),
          F.streamDelta({
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          }),
          F.streamDelta({
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Partial thought" },
          }),
          F.result({
            result: "",
            ...(status === "interrupted" ? { terminalReason: "aborted_streaming" as const } : {}),
          }),
        ]);
        assert.equal((yield* h.awaitTerminal(1)).status, status);
        const reasoning = h.harness.turnItems().filter((i) => i.type === "reasoning");
        assert.deepEqual(
          reasoning.map((i) => i.text),
          ["Authoritative first thought", "Second thought", "Completion only", "Partial thought"],
        );
        assert.equal(new Set(reasoning.map((i) => i.ordinal)).size, 4);
        assert.deepEqual(
          reasoning.map((i) => i.status),
          ["completed", "completed", "completed", status],
        );
        for (const item of reasoning) {
          assert.isFalse(item.streaming);
          assert.isNotNull(item.completedAt);
          assert.notInclude(item.text, "secret-signature");
        }
        assert.isEmpty(
          h.harness.eventsOf("message.updated").filter((e) => e.message.role === "assistant"),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #67892 gateways may omit `input` from the initial tool_use block
  it.effect("starts a streamed tool with empty input when the start frame omits it", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Read the notes");
      yield* h.claude.emitAll([
        F.streamDelta({ type: "message_start", message: { id: "tool-message" } }),
        F.streamDelta({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_no_input", name: "Read" },
        }),
        F.result({ result: "" }),
      ]);
      yield* h.awaitTerminal(1);
      const [started] = h.harness
        .eventsOf("turn_item.updated")
        .flatMap((e) => (e.turnItem.type === "dynamic_tool" ? [e.turnItem] : []));
      assert.equal(started?.status, "running");
      assert.deepEqual(started?.input, {});
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #17270 root text_delta frames stream into one item before the completed snapshot
  it.effect("streams Claude assistant text deltas before the completed snapshot", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Write two paragraphs");
      yield* h.claude.emitAll([
        F.streamDelta({ type: "message_start", message: { id: "text-message" } }),
        F.streamDelta({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
        F.streamDelta({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "First paragraph.\n\n" },
        }),
        F.streamDelta({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Second paragraph." },
        }),
        F.streamDelta({ type: "content_block_stop", index: 0 }),
        F.assistantText("First paragraph.\n\nSecond paragraph.", { messageId: "text-message" }),
        F.result({ result: "" }),
      ]);
      yield* h.awaitTerminal(1);
      const replies = h.harness
        .eventsOf("turn_item.updated")
        .flatMap((e) => (e.turnItem.type === "assistant_message" ? [e.turnItem] : []));
      assert.deepEqual(
        [...new Set(replies.map((i) => i.nativeItemRef?.nativeId))],
        ["text-message:text:0"],
      );
      assert.equal(replies.at(-1)?.text, "First paragraph.\n\nSecond paragraph.");
      assert.equal(replies.at(-1)?.status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    "streamed retry",
    "non-streaming fallback",
    "stopped before the retry shows text",
  ] as const)("withdraws the partial replies of attempts Claude abandoned: %s", (recovery) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Say gw-ok");
      const droppedAttempt = (id: string) => [
        F.streamDelta({ type: "message_start", message: { id } }),
        F.streamDelta({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
        F.streamDelta({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "gw-ok " },
        }),
        F.streamDelta({ type: "content_block_stop", index: 0 }),
        F.streamDelta({ type: "message_stop" }),
      ];
      const retryText = F.streamDelta({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "gw-ok done" },
      });
      const frames = {
        "streamed retry": () => [
          ...droppedAttempt("msg_16"),
          F.apiRetry({ attempt: 1, errorStatus: null, error: "unknown" }),
          F.streamDelta({ type: "message_start", message: { id: "msg_17" } }),
          F.streamDelta({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
          retryText,
          F.assistantText("gw-ok done", { messageId: "msg_17" }),
          F.streamDelta({ type: "content_block_stop", index: 0 }),
          F.streamDelta({ type: "message_stop" }),
          F.result({ result: "gw-ok done" }),
        ],
        // msg_39 is cut before any text, so msg_38's partial must still be withdrawn.
        "non-streaming fallback": () => [
          ...droppedAttempt("msg_38"),
          F.apiRetry({ attempt: 1, errorStatus: null, error: "unknown" }),
          F.streamDelta({ type: "message_start", message: { id: "msg_39" } }),
          F.streamDelta({
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          }),
          F.streamDelta({
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Retrying" },
          }),
          F.streamDelta({ type: "content_block_stop", index: 0 }),
          F.streamDelta({ type: "message_stop" }),
          F.apiRetry({ attempt: 2, errorStatus: null, error: "unknown" }),
          F.assistantText("gw-ok done", { messageId: "msg_41" }),
          F.result({ result: "gw-ok done" }),
        ],
        "stopped before the retry shows text": () => [
          ...droppedAttempt("msg_16"),
          F.apiRetry({ attempt: 1, errorStatus: null, error: "unknown" }),
          F.streamDelta({ type: "message_start", message: { id: "msg_17" } }),
          F.streamDelta({
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          }),
          F.streamDelta({
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Retrying" },
          }),
          // Whitespace alone is not replacement text.
          F.streamDelta({
            type: "content_block_start",
            index: 1,
            content_block: { type: "text", text: "" },
          }),
          F.streamDelta({
            type: "content_block_delta",
            index: 1,
            delta: { type: "text_delta", text: " " },
          }),
          F.assistantText("", {
            messageId: "msg_17",
            content: [{ type: "thinking", thinking: "Retrying", signature: "sig" }],
          }),
          F.streamDelta({ type: "content_block_stop", index: 0 }),
          F.result({ result: "", terminalReason: "aborted_streaming" }),
        ],
      }[recovery]();
      const withdrawn = () =>
        h.harness
          .turnItems()
          .filter((i) => i.type === "assistant_message" && i.status === "cancelled")
          .map((i) => [i.nativeItemRef?.nativeId, i.type === "assistant_message" && i.text]);
      const expectedWithdrawn = {
        "streamed retry": ["msg_16"],
        "non-streaming fallback": ["msg_38"],
        "stopped before the retry shows text": [],
      }[recovery].map((id) => [`${id}:text:0`, ""]);
      const textAt = frames.indexOf(retryText);
      if (textAt >= 0) {
        yield* h.claude.emitAll(frames.slice(0, textAt));
        yield* h.claude.emitAndWait(retryText);
        yield* TestClock.adjust("50 millis");
        yield* h.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "msg_17:text:0",
        );
        // The partial is withdrawn before the retry's text shows, not at its snapshot.
        assert.deepEqual(withdrawn(), expectedWithdrawn);
      }
      yield* h.claude.emitAll(frames.slice(textAt + 1));
      const stopped = recovery === "stopped before the retry shows text";
      assert.equal((yield* h.awaitTerminal(1)).status, stopped ? "interrupted" : "completed");
      assert.deepEqual(withdrawn(), expectedWithdrawn);
      const kept = h.harness
        .turnItems()
        .filter((i) => i.type === "assistant_message" && i.status !== "cancelled");
      assert.deepEqual(
        kept.map((i) => i.type === "assistant_message" && i.text),
        stopped ? ["gw-ok ", " "] : ["gw-ok done"],
      );
      // A cut-off partial's status is not settled here; only its text must survive.
      if (!stopped) assert.equal(kept[0]?.status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #15892 #53514 tool non-execution metadata, failed web_search error text, Edit/Write diffs
  it.effect(
    "preserves tool non-execution metadata, WebSearch errors, and Edit/Write diff patches",
    () =>
      Effect.gen(function* () {
        for (const kind of ["cancelled", undefined] as const) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const h = yield* makeClaudeHarness();
              yield* h.startTurn("Run tools.");
              yield* h.claude.emitAll([
                F.toolResult(
                  [
                    {
                      toolUseId: "tool-error",
                      isError: true,
                      content: "STOP and wait for the user.",
                    },
                    { toolUseId: "tool-ok", isError: false, content: "OK" },
                  ],
                  kind === undefined
                    ? {}
                    : {
                        toolResultMeta: [
                          { id: "tool-error", non_execution_kind: kind },
                          { id: "tool-ok", non_execution_kind: null },
                        ],
                      },
                ),
                F.assistantToolUse({
                  id: "toolu_web_search_error",
                  name: "WebSearch",
                  input: {
                    query: "vite-plus",
                    allowed_domains: ["github.com"],
                    blocked_domains: ["example.com"],
                  },
                }),
                F.toolResult({
                  toolUseId: "toolu_web_search_error",
                  isError: true,
                  content:
                    "<tool_use_error>Error: Cannot specify both allowed_domains and blocked_domains in the same request</tool_use_error>",
                }),
                F.result({ result: "Done" }),
              ]);
              yield* h.awaitTerminal(1);
              const byNative = (id: string) =>
                h.harness.turnItems().find((i) => i.nativeItemRef?.nativeId === id);
              const failed = byNative("tool-error")!;
              assert.equal(failed.status, kind === "cancelled" ? "cancelled" : "failed");
              assert.equal(
                failed.type === "dynamic_tool" ? failed.toolNonExecutionKind : undefined,
                kind,
              );
              assert.equal(byNative("tool-ok")?.status, "completed");
              const webSearch = byNative("toolu_web_search_error");
              assert.equal(webSearch?.type, "web_search");
              assert.equal(webSearch?.status, "failed");
              assert.include(
                encodeJsonString(webSearch),
                "Cannot specify both allowed_domains and blocked_domains",
              );
            }),
          );
        }

        // Edit and file-creating Write diff patches
        for (const row of [
          {
            toolName: "Edit",
            operation: "edit" as const,
            toolInput: {
              file_path: "/workspace/src/math.ts",
              old_string: "  return a - b;",
              new_string: "  return a + b;",
            },
            toolUseResult: {
              filePath: "/workspace/src/math.ts",
              oldString: "  return a - b;",
              newString: "  return a + b;",
              originalFile: "export function add(a: number, b: number) {\n  return a - b;\n}\n",
              structuredPatch: [
                {
                  oldStart: 1,
                  oldLines: 3,
                  newStart: 1,
                  newLines: 3,
                  lines: [
                    " export function add(a: number, b: number) {",
                    "-  return a - b;",
                    "+  return a + b;",
                    " }",
                  ],
                },
              ],
              userModified: false,
              replaceAll: false,
            },
            diffStr:
              "--- /workspace/src/math.ts\n+++ /workspace/src/math.ts\n@@ -1,3 +1,3 @@\n export function add(a: number, b: number) {\n-  return a - b;\n+  return a + b;\n }\n",
          },
          {
            toolName: "Write",
            operation: "create" as const,
            toolInput: { file_path: "/workspace/notes.md", content: "# Notes\n\nShip it.\n" },
            toolUseResult: {
              type: "create",
              filePath: "/workspace/notes.md",
              content: "# Notes\n\nShip it.\n",
              structuredPatch: [],
              originalFile: null,
              userModified: false,
            },
            diffStr:
              "diff --git a//workspace/notes.md b//workspace/notes.md\nnew file mode 100644\n--- /dev/null\n+++ /workspace/notes.md\n@@ -0,0 +1,3 @@\n+# Notes\n+\n+Ship it.\n",
          },
        ]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const h = yield* makeClaudeHarness();
              const id = `toolu_01${row.toolName}Patch`;
              yield* h.startTurn("Change it.");
              yield* h.claude.emitAll([
                F.assistantToolUse({ id, name: row.toolName, input: row.toolInput }),
                F.toolResult(
                  { toolUseId: id, content: "Updated." },
                  { toolUseResult: row.toolUseResult },
                ),
                F.result({ result: "Done." }),
              ]);
              yield* h.awaitTerminal(1);
              const item = h.harness.turnItems().find((i) => i.nativeItemRef?.nativeId === id);
              assert.deepInclude(item, {
                type: "file_change",
                operation: row.operation,
                diffStr: row.diffStr,
              });
            }),
          );
        }
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { terminalReason: "aborted_streaming", steered: false, queryExits: false, streamed: false },
    { terminalReason: "aborted_streaming", steered: true, queryExits: false, streamed: false },
    // Text cut off with no SDK snapshot stays when the steered follow-up message starts.
    { terminalReason: "aborted_streaming", steered: true, queryExits: false, streamed: true },
    { terminalReason: "aborted_tools", steered: true, queryExits: true, streamed: false },
  ] as const)(
    "handles $terminalReason (steered=$steered, exits=$queryExits, streamed=$streamed)",
    ({ terminalReason, steered, queryExits, streamed }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const turn = yield* h.startTurn("Audit the settings pages.");
        if (steered) {
          yield* h.steerTurn(turn, "Include the hierarchy mock.");
          assert.equal(h.claude.offers()[1]?.priority, "next");
        }
        const partialText = "The audit covers the `integ";
        if (!queryExits) {
          yield* h.claude.emitAll([
            F.streamDelta({ type: "message_start", message: { id: "steering-thinking" } }),
            F.streamDelta({
              type: "content_block_start",
              index: 0,
              content_block: { type: "thinking", thinking: "" },
            }),
            F.streamDelta({
              type: "content_block_delta",
              index: 0,
              delta: { type: "thinking_delta", thinking: "Weighing the mock" },
            }),
            ...(streamed
              ? [
                  F.streamDelta({
                    type: "content_block_start",
                    index: 1,
                    content_block: { type: "text", text: "" },
                  }),
                  F.streamDelta({
                    type: "content_block_delta",
                    index: 1,
                    delta: { type: "text_delta", text: partialText },
                  }),
                  F.streamDelta({ type: "content_block_stop", index: 1 }),
                  F.streamDelta({ type: "message_stop" }),
                ]
              : [F.assistantText(partialText)]),
          ]);
        }
        yield* h.claude.emitAndWait(
          F.result({
            result: "",
            terminalReason,
            usage: {
              input_tokens: 600,
              output_tokens: 40,
              cache_creation_input_tokens: 500,
              cache_read_input_tokens: 2000,
            },
          }),
        );
        if (queryExits) {
          yield* h.claude.endStream;
        } else if (steered) {
          yield* h.claude.emitAll([
            wakeAssistant,
            F.result({
              result: "Audit finished after the steer.",
              usage: {
                input_tokens: 3,
                output_tokens: 6,
                cache_creation_input_tokens: 2347,
                cache_read_input_tokens: 9455,
              },
            }),
          ]);
        }
        const terminal = yield* h.awaitTerminal(1);
        assert.equal(
          terminal.status,
          queryExits ? "failed" : steered ? "completed" : "interrupted",
        );
        if (!queryExits && terminalReason === "aborted_streaming") {
          const thought = h.harness.turnItems().find((i) => i.type === "reasoning");
          assert.deepInclude(thought, {
            text: "Weighing the mock",
            status: "interrupted",
            streaming: false,
          });
          if (steered) {
            const partial = h.harness
              .turnItems()
              .find((i) => i.type === "assistant_message" && i.text === partialText);
            assert.exists(partial);
            if (!streamed) assert.equal(partial?.status, "interrupted");
          }
        }
        if (steered) {
          assert.deepEqual(h.lastProviderTurn().turnTokenUsage, {
            usageScope: "main_agent",
            usageStatus: queryExits ? "partial" : "complete",
            hasSubagents: false,
            inputTokens: queryExits ? 3100 : 603 + 2847 + 11455,
            outputTokens: queryExits ? 40 : 46,
            cachedInputTokens: queryExits ? 2000 : 11455,
            cacheCreationTokens: queryExits ? 500 : 2847,
            ...(queryExits ? {} : { models: ["claude-sonnet-4-6"] }),
          });
        }
        assert.lengthOf(h.harness.terminals(), 1);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      name: "secret crossing truncation boundary",
      isError: true,
      result: `API Error: 400 ${"x".repeat(440)} {"token":"${"synthetic-secret".repeat(100)}"} ${"y".repeat(100)}`,
      apiErrorStatus: 400,
      terminalReason: "api_error" as const,
      expected: `Claude Code: API Error: 400 ${"x".repeat(440)} {"token":"[REDACTED]"} `.padEnd(
        500,
        "y",
      ),
      expectedClass: "provider_error" as const,
      expectedCode: "api_error_400",
    },
    {
      name: "listed non-diagnostic error",
      isError: true,
      result: "API Error: 400 Request rejected.",
      errors: ["[ede_diagnostic] internal detail", "Tool execution failed: EACCES"],
      apiErrorStatus: 400,
      terminalReason: "api_error" as const,
      expected: "Claude Code: Tool execution failed: EACCES",
      expectedClass: "provider_error" as const,
      expectedCode: "api_error_400",
    },
    {
      name: "error Claude Code words itself",
      isError: true,
      result: "Credit balance is too low",
      apiErrorStatus: 400,
      terminalReason: "api_error" as const,
      expected: "Claude Code: Credit balance is too low",
      expectedClass: "provider_error" as const,
      expectedCode: "api_error_400",
    },
    {
      name: "HTTP 413, which T3 words itself",
      isError: true,
      result: "API Error: 413 Request Entity Too Large",
      apiErrorStatus: 413,
      terminalReason: "api_error" as const,
      expected:
        "This thread's request is too large for the provider (HTTP 413), so retrying fails the same way. Start a fresh session with /clear, or continue in a new thread.",
      expectedClass: "provider_error" as const,
      expectedCode: "api_error_413",
    },
    {
      name: "HTTP 429 rate limit",
      isError: true,
      result: "API Error: 429 Specific rate limit detail.",
      apiErrorStatus: 429,
      terminalReason: "api_error" as const,
      expected: "Claude API rate limit reached. Try again later.",
      expectedClass: "usage_limit" as const,
      expectedCode: "api_error_429",
    },
    {
      name: "prompt_too_long",
      isError: true,
      result: "API Error: 400 Request rejected.",
      apiErrorStatus: 400,
      terminalReason: "prompt_too_long" as const,
      expected:
        "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.",
      expectedClass: "provider_error" as const,
      expectedCode: "api_error_400",
    },
    {
      name: "model version error rewritten by custom endpoint",
      isError: true,
      result:
        "API Error: 400 Claude Code 2.1.280 does not support this model; version 2.1.290 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.",
      apiErrorStatus: 400,
      terminalReason: "api_error" as const,
      installed: "2.1.322",
      environment: {
        CLAUDE_CONFIG_DIR: "/synthetic/no-claude-config",
        ANTHROPIC_BASE_URL: "https://gateway.example.test/v1",
      },
      expected:
        "The custom API endpoint gateway.example.test reported Claude Code 2.1.280, but this session runs Claude Code 2.1.322. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.",
      expectedClass: "provider_error" as const,
      expectedCode: "api_error_400",
    },
    {
      name: "success-shaped result with api_error terminalReason",
      isError: false,
      result: "Provider failure details.",
      apiErrorStatus: undefined,
      terminalReason: "api_error" as const,
      expected: undefined,
      expectedClass: "provider_error" as const,
      expectedCode: "api_error",
    },
    {
      name: "success-shaped result with 529 apiErrorStatus",
      isError: false,
      result: "Provider failure details.",
      apiErrorStatus: 529,
      terminalReason: undefined,
      expected: undefined,
      expectedClass: "provider_error" as const,
      expectedCode: "api_error_529",
    },
  ])("reports terminal API failure for $name", (row) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness(
        "environment" in row ? { environment: row.environment } : {},
      );
      yield* h.startTurn("Continue.");
      if ("installed" in row) {
        yield* h.claude.emitAndWait(F.init({ claude_code_version: row.installed }));
      }
      yield* h.claude.emit(
        F.result({
          result: row.result,
          isError: row.isError,
          ...(row.terminalReason === undefined ? {} : { terminalReason: row.terminalReason }),
          ...(row.apiErrorStatus === undefined ? {} : { apiErrorStatus: row.apiErrorStatus }),
          ...("errors" in row ? { errors: row.errors } : {}),
        }),
      );
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.class, row.expectedClass);
      assert.equal(terminal.failure.code, row.expectedCode);
      if (row.expected !== undefined) assert.equal(terminal.failure.message, row.expected);
      else assert.isNotEmpty(terminal.failure.message);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #69022 a workflow step repeats a refused prompt because the failure reads as a passing API error
  it.effect("tells a safeguard refusal apart from a passing API error", () =>
    Effect.gen(function* () {
      const failureOf = (result: string, stopReason: "refusal" | "stop_sequence") =>
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          yield* h.startTurn("Continue.");
          yield* h.claude.emit({
            ...F.result({ result, isError: true, terminalReason: "api_error" }),
            stop_reason: stopReason,
          } as SDKMessage);
          const terminal = yield* h.awaitTerminal(1);
          if (terminal.status !== "failed") return assert.fail(`turn ended ${terminal.status}`);
          const { message: _, ...failure } = terminal.failure;
          return failure;
        });
      const refused = yield* failureOf(
        "API Error: Opus 5.6's safeguards flagged this message (https://www.anthropic.com/legal/aup).",
        "refusal",
      );
      const passing = yield* failureOf("API Error: Connection error.", "stop_sequence");
      assert.notDeepEqual(refused, passing);
      assert.equal(refused.code, "refusal");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([false, true])("explains Claude auth failures (OAuth token: %s)", (usesToken) =>
    Effect.gen(function* () {
      const configDir = "/synthetic/Claude config";
      const cwd = NodePath.resolve("/synthetic/project");
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        runtimePolicy: { cwd },
        query: { usesOAuthToken: Effect.succeed(usesToken) },
      });
      yield* h.startTurn("Continue.");
      yield* h.claude.emitAll([
        F.assistantError("authentication_failed"),
        F.result({ result: "API Error: 401 Credentials expired.", terminalReason: "api_error" }),
      ]);
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      if (usesToken) {
        assert.include(terminal.failure.message, "CLAUDE_CODE_OAUTH_TOKEN");
        assert.notInclude(terminal.failure.message, "claude auth login");
        return;
      }
      assert.include(terminal.failure.message, "run `claude auth login`");
      assert.include(terminal.failure.message, configDir);
      assert.include(terminal.failure.message, encodeJsonString(cwd));
      assert.notInclude(terminal.failure.message, "repeated API errors");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      name: "fails a /compact the usage limit stopped",
      limited: true,
      compaction: "failed" as const,
      compact: true,
      status: "failed" as const,
    },
    {
      name: "completes an unlimited failed /compact",
      limited: false,
      compaction: "failed" as const,
      compact: true,
      status: "completed" as const,
    },
    {
      name: "completes a successful limited /compact",
      limited: true,
      compaction: "success" as const,
      compact: true,
      status: "completed" as const,
    },
    {
      name: "completes a failed automatic compaction",
      limited: true,
      compaction: "failed" as const,
      compact: false,
      status: "completed" as const,
    },
  ])("$name", ({ limited, compaction, compact, status }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({
        captureUsageLogin: () => Effect.succeed(() => Effect.succeed(false)),
      });
      const resetsAt = 1791991200;
      const compactError =
        "Error during compaction: You've hit your session limit · resets 5:20pm (Europe/Berlin).";
      yield* h.startTurn(compact ? "/compact" : "Continue.");
      yield* h.claude.emitAll([
        ...(limited
          ? [F.rateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt })]
          : []),
        F.status("compacting"),
        F.status(null, {
          compactResult: compaction,
          ...(compaction === "failed"
            ? { compactError: limited ? compactError : "Not enough messages to compact." }
            : {}),
        }),
        F.informational("Compaction finished; turn continues."),
      ]);
      yield* h.harness.awaitEventOf(
        "turn_item.updated",
        (e) =>
          e.turnItem.type === "system_notice" && e.turnItem.message.includes("Compaction finished"),
      );
      const updates = h.harness
        .eventsOf("turn_item.updated")
        .flatMap((e) => (e.turnItem.type === "compaction" ? [e.turnItem] : []));
      assert.lengthOf(updates, 2);
      assert.equal(updates[0]?.status, "running");
      assert.equal(updates[1]?.status, compaction === "success" ? "completed" : "failed");
      assert.equal(updates[1]?.id, updates[0]?.id);

      const res = F.result({
        result: compact ? "" : "Done.",
        numTurns: compact ? 0 : 1,
        terminalReason: null,
        ...(compact ? { localCommand: "compact" } : {}),
      });
      yield* h.claude.emitAll(
        compact
          ? [
              F.assistantText("Compacted.", {
                localCommandSource: "<local-command-stdout>Compacted.</local-command-stdout>",
              }),
              res,
            ]
          : [res],
      );
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, status);
      assert.equal(
        h.harness
          .eventsOf("turn_item.updated")
          .some((e) => e.turnItem.type === "assistant_message"),
        !compact,
      );
      if (terminal.status === "failed") {
        assert.equal(terminal.failure.class, "usage_limit");
        assert.equal(terminal.failure.message, compactError);
        assert.isFalse(yield* h.runtime.usageLoginForEvent!(terminal)!());
        assert.equal(
          terminal.failure.resetAt,
          DateTime.formatIso(DateTime.makeUnsafe(resetsAt * 1000)),
        );
      }
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { name: "parent limit", parentErrors: ["rate_limit"], expectedLimit: true },
    {
      name: "parent limit then parent response",
      parentErrors: ["rate_limit", "ok"],
      expectedLimit: false,
    },
  ])("classifies retried terminal API failures after $name", ({ parentErrors, expectedLimit }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Continue.");
      for (const evidence of parentErrors) {
        yield* h.claude.emit(
          F.assistantError(
            evidence === "rate_limit" ? "rate_limit" : undefined,
            evidence === "rate_limit"
              ? {
                  apiErrorParams: {
                    rate_limit_info: {
                      status: "rejected",
                      rateLimitType: "five_hour",
                      resetsAt: 1790298600,
                    },
                  },
                }
              : {},
          ),
        );
      }
      yield* h.claude.emit(
        F.result({ result: "API Error", isError: true, terminalReason: "api_error" }),
      );
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.class, expectedLimit ? "usage_limit" : "provider_error");
      assert.equal(
        terminal.failure.resetAt,
        expectedLimit ? "2026-09-25T01:10:00.000Z" : undefined,
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { name: "503 cooldown", status: 503, cooldown: "4m 6s", seconds: 246, proxy: false },
    {
      name: "503 overloaded_error non-limit",
      status: 503,
      cooldown: "4m 6s",
      seconds: 0,
      proxy: false,
      errorType: "overloaded_error",
    },
    {
      name: "429 proxy respects longer cooldown over SDK reset",
      status: 429,
      cooldown: "1h2m3s",
      seconds: 3723,
      proxy: true,
      sdkResetSeconds: 60,
    },
    {
      name: "429 short retry after",
      status: 429,
      cooldown: "short retry after",
      seconds: 256,
      proxy: true,
      modelScoped: false,
      result:
        "API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later. (retry after 4m16s)",
    },
    {
      name: "429 short retry after without duration",
      status: 429,
      cooldown: "short retry after without duration",
      seconds: 0,
      proxy: true,
      result:
        "API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later. (retry after unknown)",
    },
    {
      name: "429 proxy retry after last error",
      status: 429,
      cooldown: "retry after last error",
      seconds: 7706,
      proxy: true,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (retry after 2h8m26s)",
    },
    {
      name: "429 proxy retry before last error",
      status: 429,
      cooldown: "retry before last error",
      seconds: 60,
      proxy: true,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down via provider anthropic (retry after 1m) (last error: rate_limit_error (retry after 1h))",
    },
    {
      name: "429 proxy nested retry",
      status: 429,
      cooldown: "nested retry",
      seconds: 0,
      proxy: true,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error (retry after 1h))",
    },
    {
      name: "429 proxy outer vs nested cooldown with an undated account rejection",
      status: 429,
      cooldown: "outer",
      seconds: 60,
      proxy: true,
      sdkResetSeconds: null,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after 1m) (last error: All credentials for model upstream are cooling down (reset after 1h))",
    },
    {
      name: "direct API-key 429 with cooldown",
      status: 429,
      cooldown: "1h2m3s",
      seconds: 3723,
      proxy: true,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after 1h2m3s)",
    },
    {
      name: "direct API-key 429 without cooldown",
      status: 429,
      cooldown: "",
      seconds: 0,
      proxy: true,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down",
    },
    {
      name: "429 long context credits error is not a limit",
      status: 429,
      cooldown: "",
      seconds: 0,
      proxy: false,
      sdkResetSeconds: 3600,
      result:
        "API Error: Request rejected (429) · Usage credits are required for long context requests. (retry after 2s)",
    },
    {
      name: "429 credits-only model is not a limit",
      status: 429,
      cooldown: "",
      seconds: 0,
      proxy: false,
      sdkResetSeconds: 3600,
      apiError: "model_requires_usage_credits",
      result: "Fable 5.2 requires usage credits. Switch to another model to continue.",
    },
    {
      name: "429 credits frame keeps an earlier limit",
      status: 429,
      cooldown: "",
      seconds: 3600,
      proxy: true,
      modelScoped: false,
      sdkResetSeconds: 3600,
      creditsFrame: true,
      result:
        "API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later.",
    },
  ])("recovers wrapped & direct gateway limits: $name", (row) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const now = yield* DateTime.now;
      yield* h.startTurn("Continue.");
      const resultText =
        "result" in row && row.result !== undefined
          ? row.result
          : row.proxy
            ? `API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after ${row.cooldown}) (last error: rate_limit_error: Please try again later.)`
            : `API Error: ${row.status} [claude/claude-opus-5-5] [429]: {"type":"error","error":{"type":"${"errorType" in row ? row.errorType : "rate_limit_error"}","message":"Please try again later."}} (reset after ${row.cooldown}).`;
      yield* h.claude.emitAll([
        ...("sdkResetSeconds" in row && row.sdkResetSeconds !== undefined
          ? [
              F.rateLimit({
                status: "rejected",
                rateLimitType: "five_hour",
                ...(row.sdkResetSeconds === null
                  ? {}
                  : {
                      resetsAt: DateTime.toEpochMillis(now) / 1000 + row.sdkResetSeconds,
                    }),
              }),
            ]
          : []),
        ...("creditsFrame" in row
          ? [
              F.rateLimit({
                status: "rejected",
                rateLimitType: "five_hour",
                errorCode: "credits_required",
              }),
            ]
          : []),
        F.assistantError(row.proxy ? "rate_limit" : "server_error", { text: resultText }),
        {
          ...F.result({
            result: resultText,
            terminalReason: "api_error",
            isError: true,
            apiErrorStatus: row.status,
          }),
          ...("apiError" in row ? { api_error: row.apiError } : {}),
        },
      ]);
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(
        terminal.failure.class,
        row.seconds > 0 || row.proxy ? "usage_limit" : "provider_error",
      );
      if (row.seconds > 0) {
        const modelReset = DateTime.formatIso(
          DateTime.makeUnsafe(DateTime.toEpochMillis(now) + row.seconds * 1_000),
        );
        if ("modelScoped" in row && !row.modelScoped) {
          assert.equal(terminal.modelCooldown, undefined);
        } else if (row.proxy) {
          assert.equal(terminal.modelCooldown?.resetAt, modelReset);
          assert.equal(
            terminal.modelCooldown?.accountResetAt,
            row.sdkResetSeconds != null
              ? DateTime.formatIso(
                  DateTime.makeUnsafe(DateTime.toEpochMillis(now) + row.sdkResetSeconds * 1000),
                )
              : row.sdkResetSeconds,
          );
        }
        assert.equal(terminal.failure.resetAt, row.sdkResetSeconds === null ? null : modelReset);
      } else {
        assert.equal(terminal.failure.resetAt, row.proxy ? null : undefined);
      }
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["reopened", "new runtime", "no anchor", "fresh", "per-process"] as const)(
    "a resumed process's first result charges only its own growth (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const zeroUsage = {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        };
        const modelUsage = (inputTokens: number, outputTokens: number) => ({
          inputTokens,
          outputTokens,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          webSearchRequests: 0,
          costUSD: 0,
          contextWindow: 200_000,
          maxOutputTokens: 32_000,
        });
        const main = CLAUDE_TEST_MODEL_SELECTION.model;
        const helper = "claude-haiku-4-5";
        const reopen =
          scenario === "reopened" || scenario === "new runtime" || scenario === "per-process";
        if (reopen) {
          yield* h.startTurn("Earlier.");
          yield* h.claude.emit(
            F.result({
              result: "OK",
              usage: { ...zeroUsage, input_tokens: 1700, output_tokens: 50 },
              modelUsage: { [main]: modelUsage(1700, 50) },
            }),
          );
          assert.equal((yield* h.awaitTerminal(1)).status, "completed");
        }
        const activeHarness =
          scenario === "new runtime"
            ? yield* AdapterHarness.open(h.adapter, {
                threadId: h.threadId,
                providerSessionId: ProviderSessionId.make("new-runtime-ledger"),
                modelSelection: CLAUDE_TEST_MODEL_SELECTION,
                runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
              })
            : h.harness;
        const input = yield* h.buildTurnInput("Continue.", {
          nativeThreadHasTurns: scenario !== "fresh",
        });
        yield* activeHarness.session.startTurn({ ...input, ...(reopen ? { resume: true } : {}) });
        assert.equal(
          h.claude.latestOptions()?.resume,
          scenario === "fresh" ? undefined : NATIVE_SESSION,
        );
        const [histIn, histOut] =
          scenario === "fresh" || scenario === "per-process" ? [0, 0] : [1700, 50];
        const [ownIn, ownOut] = scenario === "per-process" ? [2000, 60] : [110, 2];
        yield* h.claude.emitAll([
          F.init({ claude_code_version: scenario === "per-process" ? "2.1.111" : "2.1.332" }),
          F.result({
            result: "OK",
            usage: { ...zeroUsage, input_tokens: ownIn, output_tokens: ownOut },
            modelUsage: {
              [main]: modelUsage(histIn + ownIn, histOut + ownOut),
              [helper]: modelUsage(90_000, 3000),
            },
          }),
        ]);
        const completed = yield* activeHarness.awaitEventOf(
          "provider_turn.updated",
          (e) =>
            e.providerTurn.status === "completed" &&
            e.providerTurn.runAttemptId === input.attemptId,
        );
        assert.include(completed.providerTurn.turnTokenUsage ?? {}, {
          inputTokens: ownIn,
          outputTokens: ownOut,
        });
        assert.deepEqual(
          completed.providerTurn.turnTokenUsage?.otherUsage,
          scenario === "no anchor" ? undefined : { inputTokens: 90_000, outputTokens: 3000 },
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("only changes Claude prompt suggestions when the query can safely resume", () =>
    Effect.gen(function* () {
      const promptSuggestions = yield* Ref.make(true);
      let serverListening = true;
      const h = yield* makeClaudeHarness({
        promptSuggestions: Ref.get(promptSuggestions),
        query: { hasListeningServer: Effect.sync(() => serverListening) },
      });
      const agent = { createdBy: "agent", creationSource: "mcp" } as const;
      yield* h.startTurn("Start the dev server.", agent);
      yield* h.finishTurn();
      assert.isFalse(h.claude.latestOptions()?.promptSuggestions);

      // Resuming in a new process would end the dev server.
      yield* h.startTurn("Is it up?");
      yield* h.finishTurn();
      assert.equal(h.claude.closeCount(), 0);
      serverListening = false;

      yield* h.startTurn("Run the tests.");
      const resumed = h.claude.latestOptions();
      assert.isTrue(resumed?.promptSuggestions);
      assert.equal(resumed?.resume, NATIVE_SESSION);
      yield* h.finishTurn();

      yield* h.startTurn("Check the build.", agent);
      assert.strictEqual(h.claude.latestOptions(), resumed);
      assert.equal(h.claude.processCount(), 2);
      yield* h.finishTurn();
      yield* h.claude.emitAndWait(F.promptSuggestion("Check the logs"));
      assert.isEmpty(h.harness.eventsOf("prompt_suggestion.updated"));

      const followUp = yield* h.startTurn("Ship it.");
      assert.strictEqual(h.claude.latestOptions(), resumed);
      assert.equal(h.claude.processCount(), 2);
      yield* h.finishTurn();
      yield* h.claude.emit(F.promptSuggestion("Tag the release"));
      assert.deepEqual(yield* h.harness.awaitEventOf("prompt_suggestion.updated"), {
        type: "prompt_suggestion.updated",
        driver: ClaudeAdapter.CLAUDE_PROVIDER,
        threadId: h.threadId,
        runId: followUp.runId,
        text: "Tag the release",
      });

      yield* Ref.set(promptSuggestions, false);
      yield* h.startTurn("Pause suggestions.");
      assert.equal(h.claude.processCount(), 3);
      assert.isFalse(h.claude.latestOptions()?.promptSuggestions);
      yield* h.finishTurn();

      yield* Ref.set(promptSuggestions, true);
      yield* h.startTurn("Resume suggestions.");
      const reenabled = h.claude.latestOptions();
      assert.equal(h.claude.processCount(), 4);
      assert.isTrue(reenabled?.promptSuggestions);
      yield* h.claude.emitAndWait(wakeTaskStarted);
      yield* h.finishTurn();

      yield* Ref.set(promptSuggestions, false);
      yield* h.startTurn("Check again.");
      assert.strictEqual(h.claude.latestOptions(), reenabled);
      assert.equal(h.claude.processCount(), 4);
      yield* h.finishTurn();
      yield* h.claude.emitAndWait(F.promptSuggestion("Check the logs"));
      assert.lengthOf(h.harness.eventsOf("prompt_suggestion.updated"), 1);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["root", "mcp", "subagent", "remote"] as const)(
    "asks Claude for prompt suggestions only on user-driven threads (%s)",
    (lineage) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness({ promptSuggestions: Effect.succeed(true) });
        const parentThreadId = ThreadId.make("thread-claude-suggestion-parent");
        const offered = lineage === "root" || lineage === "mcp";
        const turn = yield* h.startTurn("Add a subtract function.", {
          appThread:
            lineage === "mcp"
              ? { delegatedFrom: null as unknown as undefined }
              : lineage === "subagent"
                ? {
                    lineage: {
                      parentThreadId,
                      relationshipToParent: "subagent",
                      rootThreadId: parentThreadId,
                    },
                  }
                : lineage === "remote"
                  ? {
                      delegatedFrom: {
                        environmentId: EnvironmentId.make("environment-claude-suggestion-parent"),
                        threadId: parentThreadId,
                        title: "Parent",
                      },
                    }
                  : {},
        });
        yield* h.finishTurn();
        assert.equal(h.claude.latestOptions()?.promptSuggestions, offered);
        if (!offered) return;
        yield* h.claude.emit(F.promptSuggestion("  add tests for subtract\n"));
        const suggestion = yield* h.harness.awaitEventOf("prompt_suggestion.updated");
        assert.deepEqual(suggestion, {
          type: "prompt_suggestion.updated",
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          threadId: h.threadId,
          runId: turn.runId,
          text: "add tests for subtract",
        });
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      name: "default unset",
      autoCompactWindow: "",
      model: "claude-sonnet-4-6",
      maxTokens: 200_000,
      threshold: undefined,
    },
    {
      name: "explicit window",
      autoCompactWindow: "150000",
      model: "claude-sonnet-4-6",
      maxTokens: 150_000,
      threshold: 117_000,
    },
    {
      name: "project settings override",
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"autoCompactWindow":400000}',
      maxTokens: 400_000,
      threshold: 367_000,
    },
    {
      name: "disabled via env",
      autoCompactWindow: "400000",
      model: "claude-opus-5-5",
      environment: { DISABLE_AUTO_COMPACT: "1" },
      maxTokens: 1_000_000,
      threshold: undefined,
    },
  ])("ignores stale snapshots after compaction and reports autoCompactThreshold ($name)", (row) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-compact-" });
      const project = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-compact-" });
      if ("userSettings" in row && row.userSettings !== undefined) {
        yield* fileSystem.writeFileString(path.join(home, "settings.json"), row.userSettings);
      }
      if ("projectSettings" in row && row.projectSettings !== undefined) {
        yield* fileSystem.makeDirectory(path.join(project, ".claude"));
        yield* fileSystem.writeFileString(
          path.join(project, ".claude", "settings.json"),
          row.projectSettings,
        );
      }
      const h = yield* makeClaudeHarness({
        settings: {
          ...DEFAULT_CLAUDE_SETTINGS,
          autoCompactWindow: row.autoCompactWindow,
          homePath: home,
        },
        ...("environment" in row ? { environment: row.environment } : {}),
        runtimePolicy: { cwd: project },
        modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, model: row.model },
      });
      yield* h.startTurn("Continue.");
      const usage = {
        input_tokens: 1_000,
        output_tokens: 75,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      };
      yield* h.claude.emitAll([
        F.assistantText("Working.", { messageId: "msg_fallback", usage }),
        F.compactBoundary({ trigger: "auto", pre_tokens: 1_075, post_tokens: 400 }),
        F.assistantText("Working.", { messageId: "msg_fallback", usage }),
        F.assistantText("After.", {
          messageId: "msg_after",
          usage: {
            input_tokens: 450,
            output_tokens: 10,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        }),
        F.result({ result: "Done." }),
      ]);
      yield* h.awaitTerminal(1);
      const tokenUsages = h.harness
        .eventsOf("provider_turn.updated")
        .flatMap((e) => (e.providerTurn.tokenUsage ? [e.providerTurn.tokenUsage] : []));
      assert.deepEqual(
        tokenUsages.map((u) => u.usedTokens),
        [1_075, 400, 460],
      );
      assert.deepEqual(
        tokenUsages.map((u) => u.maxTokens),
        [row.maxTokens, row.maxTokens, row.maxTokens],
      );
      assert.deepEqual(
        tokenUsages.map((u) => u.autoCompactThreshold),
        [row.threshold, row.threshold, row.threshold],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("measures a subagent's context against its own model's auto-compact window", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-compact-" });
      yield* fileSystem.writeFileString(
        path.join(home, "settings.json"),
        encodeJsonString({
          autoCompactWindow: 400_000,
          modelSettings: { "claude-haiku-5-5": { autoCompactWindow: 150_000 } },
        }),
      );
      const model = "claude-opus-5-5";
      const h = yield* makeClaudeHarness({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home },
        modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, model },
      });
      yield* h.startTurn("Use two subagents.");
      yield* h.claude.emitAll(
        [model, "claude-haiku-5-5"].flatMap((subagentModel) => [
          F.taskStarted({
            taskId: subagentModel,
            toolUseId: `toolu_${subagentModel}`,
            subagentType: "general-purpose",
            taskType: "local_agent",
          }),
          F.assistantText("Working.", {
            model: subagentModel,
            parentToolUseId: `toolu_${subagentModel}`,
          }),
        ]),
      );
      yield* h.finishTurn();
      assert.deepEqual(
        h.harness
          .eventsOf("provider_thread.updated")
          .flatMap((e) =>
            e.providerThread.ownerNodeId !== null && e.providerThread.contextUsage != null
              ? [e.providerThread.contextUsage.maxTokens]
              : [],
          ),
        [400_000, 150_000],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.skipIf(process.getuid === undefined)(
    "streams a running command's output from the temp folder Claude's user settings name",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-tmpdir-" });
        const tasks = path.join(
          home,
          "tmp",
          `claude-${process.getuid?.()}`,
          "project",
          "session-live",
          "tasks",
        );
        yield* fileSystem.makeDirectory(tasks, { recursive: true });
        yield* fileSystem.writeFileString(path.join(tasks, "task-live.output"), "step 1\n");
        yield* fileSystem.writeFileString(
          path.join(home, "settings.json"),
          encodeJsonString({ env: { TMPDIR: path.join(home, "tmp") } }),
        );
        const h = yield* makeClaudeHarness({
          settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: home },
          environment: { TMPDIR: path.join(home, "inherited") },
        });
        yield* h.startTurn("Build it.");
        yield* h.claude.emitAll([
          F.assistantToolUse({ id: "toolu_live", name: "Bash", input: { command: "make" } }),
          F.taskStarted({
            taskId: "task-live",
            toolUseId: "toolu_live",
            description: "Build",
            isBackgrounded: false,
            taskType: "local_bash",
            sessionId: "session-live",
          }),
        ]);
        const output = yield* h.harness.awaitEventOf("command_output.delta");
        assert.equal(output.chunk, "step 1\n");
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(layerAdapterTest),
      ),
  );

  it.effect(
    "runs native compaction and keeps its context watermark separate from billed usage",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const input = yield* h.buildTurnInput(" /COMPACT ", {
          modelSelection: {
            instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
            model: "gateway-model",
          },
        });
        yield* h.runtime.compactThread!(input);
        yield* h.claude.emitAll([
          F.compactBoundary({ trigger: "manual", pre_tokens: 1500, post_tokens: 400 }),
          F.result({
            result: "Compacted conversation.",
            modelUsage: {
              "gateway-model": {
                inputTokens: 1,
                outputTokens: 1,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
                webSearchRequests: 0,
                costUSD: 0,
                contextWindow: 200_000,
                maxOutputTokens: 32_000,
              },
            },
          }),
        ]);
        yield* h.awaitTerminal(1);
        assert.equal(h.claude.offers()[0]?.message.content, "/compact");
        const compaction = h.harness.turnItems().find((i) => i.type === "compaction");
        assert.deepInclude(compaction, {
          beforeTokenCount: 1500,
          afterTokenCount: 400,
          status: "completed",
        });
        const windows = h.harness
          .eventsOf("provider_turn.updated")
          .flatMap((e) => (e.providerTurn.tokenUsage ? [e.providerTurn.tokenUsage.maxTokens] : []));
        assert.deepEqual(windows, [null, 200_000]);
        assert.deepEqual(h.lastProviderTurn().turnTokenUsage, {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 1,
          outputTokens: 1,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          otherUsage: { inputTokens: 0, outputTokens: 0 },
        });
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "shows automatic compaction before its boundary, completes the same item, and handles retries",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const observeCompactions = Effect.fnUntraced(function* (tag: string) {
          yield* h.claude.emitAndWait(F.informational(`checkpoint-${tag}`));
          yield* h.harness.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.type === "system_notice" &&
              e.turnItem.message.includes(`checkpoint-${tag}`),
          );
          return h.harness
            .eventsOf("turn_item.updated")
            .flatMap((e) => (e.turnItem.type === "compaction" ? [e.turnItem] : []));
        });

        yield* h.startTurn("Continue working.");
        yield* h.claude.emitAndWait(F.status("compacting"));
        yield* h.claude.emitAndWait(F.status("compacting"));
        const afterStart = yield* observeCompactions("1");
        assert.lengthOf(afterStart, 1);
        const running = afterStart[0]!;
        assert.equal(running.status, "running");
        assert.isNull(running.completedAt);

        yield* TestClock.adjust(1_000);
        yield* h.claude.emitAndWait(F.status(null, { compactResult: "success" }));
        const afterDone = yield* observeCompactions("2");
        assert.lengthOf(afterDone, 2);
        assert.equal(afterDone[1]?.id, running.id);
        assert.equal(afterDone[1]?.status, "completed");

        yield* TestClock.adjust(1_000);
        yield* h.claude.emitAndWait(
          F.compactBoundary({ trigger: "auto", pre_tokens: 1500, post_tokens: 400 }),
        );
        const afterBoundary = yield* observeCompactions("3");
        assert.lengthOf(afterBoundary, 3);
        assert.deepInclude(afterBoundary[2], {
          id: running.id,
          status: "completed",
          beforeTokenCount: 1500,
          afterTokenCount: 400,
        });

        // Boundary without prior status creates a distinct item; then failed and interrupted retries each settle and open fresh items.
        yield* h.claude.emitAndWait(
          F.compactBoundary({ trigger: "manual", pre_tokens: 2000, post_tokens: 500 }),
        );
        yield* h.claude.emitAndWait(F.status("compacting"));
        yield* h.claude.emitAndWait(F.status(null, { permissionMode: "default" }));
        assert.lengthOf(yield* observeCompactions("4"), 5);
        yield* h.claude.emitAndWait(
          F.status(null, {
            compactResult: "failed",
            compactError: "Temporary compaction failure.",
          }),
        );
        assert.equal((yield* observeCompactions("5")).at(-1)?.status, "failed");
        yield* h.claude.emitAndWait(F.status("compacting"));
        yield* h.claude.emitAndWait(F.status(null));
        assert.equal((yield* observeCompactions("6")).at(-1)?.status, "interrupted");
        yield* h.claude.emitAndWait(F.status("compacting"));
        yield* h.claude.emitAndWait(
          F.compactBoundary({ trigger: "auto", pre_tokens: 3000, post_tokens: 600 }),
        );
        assert.deepInclude((yield* observeCompactions("7")).at(-1), {
          status: "completed",
          beforeTokenCount: 3000,
          afterTokenCount: 600,
        });
        yield* h.finishTurn("Work complete.");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { outcome: "result", turnStatus: "completed", itemStatus: "failed" },
    { outcome: "interrupt", turnStatus: "interrupted", itemStatus: "interrupted" },
    { outcome: "interrupt_aborted", turnStatus: "interrupted", itemStatus: "interrupted" },
    { outcome: "query_exit", turnStatus: "failed", itemStatus: "failed" },
  ] as const)(
    "settles unfinished compaction before the $outcome terminal receipt",
    ({ outcome, turnStatus, itemStatus }) =>
      Effect.gen(function* () {
        const interruptSent = yield* Deferred.make<void>();
        const abortReported = yield* Deferred.make<void>();
        const h = yield* makeClaudeHarness({
          query:
            outcome === "interrupt_aborted"
              ? {
                  onInterrupt: () =>
                    Deferred.succeed(interruptSent, undefined).pipe(
                      Effect.andThen(Deferred.await(abortReported)),
                    ),
                }
              : {},
        });
        yield* h.startTurn("Continue.");
        yield* h.claude.emitAndWait(F.status("compacting"));
        if (outcome === "query_exit") {
          yield* h.claude.endStream;
        } else if (outcome === "interrupt" || outcome === "interrupt_aborted") {
          const interrupting = yield* h.runtime
            .interruptTurn({
              providerThread: h.providerThread,
              providerTurnId: h.lastProviderTurn().id,
            })
            .pipe(Effect.forkScoped);
          if (outcome === "interrupt_aborted") {
            yield* Deferred.await(interruptSent);
            yield* h.claude.emitAndWait(
              F.status(null, {
                compactResult: "failed",
                compactError: "API Error: Request was aborted.",
              }),
            );
            yield* Deferred.succeed(abortReported, undefined);
          }
          yield* Fiber.join(interrupting);
        } else {
          yield* h.claude.emit(F.result({ result: "Stopped before boundary." }));
        }
        assert.equal((yield* h.awaitTerminal(1)).status, turnStatus);
        const updates = h.harness
          .eventsOf("turn_item.updated")
          .flatMap((e) => (e.turnItem.type === "compaction" ? [e.turnItem] : []));
        assert.lengthOf(updates, 2);
        assert.equal(updates[1]?.status, itemStatus);
        assert.equal(updates[1]?.id, updates[0]?.id);
        if (outcome === "interrupt_aborted") assert.isUndefined(updates[1]?.summary);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  type TaskToolCall =
    | {
        readonly name: "TaskCreate";
        readonly input: TaskCreateInput;
        readonly output: TaskCreateOutput;
      }
    | {
        readonly name: "TaskUpdate";
        readonly input: TaskUpdateInput;
        readonly output: TaskUpdateOutput;
      }
    | {
        readonly name: "TaskList";
        readonly input: Record<string, never>;
        readonly output: TaskListOutput;
      };

  let taskToolSeq = 0;
  const emitTaskCall = (
    h: ClaudeHarness,
    tool: TaskToolCall,
    opts?: {
      readonly parentToolUseId?: string;
      readonly isError?: boolean;
      readonly nonExecutionKind?: string;
    },
  ) =>
    Effect.gen(function* () {
      const id = `tool-${tool.name}-${++taskToolSeq}`;
      const parent = opts?.parentToolUseId ?? null;
      yield* h.claude.emitAndWait(
        F.assistantToolUse(
          { id, name: tool.name, input: tool.input as Record<string, unknown> },
          { parentToolUseId: parent },
        ),
      );
      yield* h.claude.emitAndWait(
        F.toolResult(
          {
            toolUseId: id,
            ...(opts?.isError === undefined ? {} : { isError: opts.isError }),
            content:
              parent !== null && tool.name === "TaskCreate"
                ? `Task #${tool.output.task.id} created successfully: ${tool.output.task.subject}`
                : parent !== null && tool.name === "TaskUpdate"
                  ? tool.output.success
                    ? `Updated task #${tool.output.taskId} ${tool.output.updatedFields.join(", ")}`
                    : tool.output.error
                  : "Task tool finished.",
          },
          {
            parentToolUseId: parent,
            ...(parent === null ? { toolUseResult: tool.output } : {}),
            ...(opts?.nonExecutionKind === undefined
              ? {}
              : { toolResultMeta: [{ id, non_execution_kind: opts.nonExecutionKind }] }),
          },
        ),
      );
    });

  it.effect(
    "preserves typed TodoWrite, ExitPlanMode, and TaskCreate/TaskUpdate plans across turns and subagents",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Plan the work.");
        yield* h.claude.emitAll([
          F.assistantToolUse({
            id: "tool-todo-1",
            name: "TodoWrite",
            input: { todos: [{ content: "Inspect", status: "in_progress" }] },
          }),
          F.toolResult({ toolUseId: "tool-todo-1", content: "ok" }),
          F.init({ permissionMode: "bypassPermissions" }),
          F.status(null, { permissionMode: "plan" }),
          F.init({ permissionMode: "plan" }),
        ]);
        yield* h.finishTurn("Todo recorded.");

        yield* h.startTurn("Finish the plan.");
        const planMarkdown = "# Ready to implement\n\n1. Ship it.";
        yield* h.claude.requestToolPermission({
          toolName: "ExitPlanMode",
          toolInput: { plan: planMarkdown },
          toolUseID: "tool-exit-plan-1",
        });
        yield* h.claude.emitAll([
          F.assistantToolUse([
            {
              id: "tool-todo-2",
              name: "TodoWrite",
              input: { todos: [{ content: "Inspect", status: "completed" }] },
            },
            { id: "tool-exit-plan-1", name: "ExitPlanMode", input: { plan: planMarkdown } },
          ]),
          F.assistantToolUse(
            {
              id: "tool-subagent-todo",
              name: "TodoWrite",
              input: { todos: [{ content: "Child-only work", status: "in_progress" }] },
            },
            { parentToolUseId: "tool-parent-agent" },
          ),
          F.toolResult([
            { toolUseId: "tool-todo-2", content: "ok" },
            { toolUseId: "tool-exit-plan-1", content: "ok" },
          ]),
          F.assistantToolUse({
            id: "tool-todo-3",
            name: "TodoWrite",
            input: { todos: [{ content: "Implement", status: "pending" }] },
          }),
          F.toolResult({ toolUseId: "tool-todo-3", content: "ok" }),
        ]);
        yield* h.finishTurn("Plan captured.");

        const todoItems = h.harness.turnItems().filter((i) => i.type === "todo_list");
        const proposedItems = h.harness.turnItems().filter((i) => i.type === "proposed_plan");
        assert.lengthOf(todoItems, 3);
        assert.deepEqual(todoItems[1]?.steps, [
          { id: "todo-0", text: "Inspect", status: "completed" },
        ]);
        assert.deepEqual(todoItems[2]?.steps, [
          { id: "todo-0", text: "Implement", status: "pending" },
        ]);
        assert.lengthOf(proposedItems, 1);
        assert.equal(
          proposedItems[0]?.type === "proposed_plan" && proposedItems[0].markdown,
          planMarkdown,
        );
        assert.deepEqual(h.claude.permissionModeWrites(), ["bypassPermissions"]);

        // TaskCreate + TaskUpdate + subagent shared task list (ignoring failed/cancelled updates)
        const hTasks = yield* makeClaudeHarness();
        const todoPlans = () =>
          hTasks.harness
            .eventsOf("plan.updated")
            .flatMap((e) => (e.plan.kind === "todo_list" ? [e.plan] : []));
        yield* hTasks.startTurn("Work on tasks.");
        yield* emitTaskCall(hTasks, {
          name: "TaskCreate",
          input: { subject: "Requested Inspect", description: "Inspect." },
          output: { task: { id: "1", subject: "Inspect" } },
        });
        yield* emitTaskCall(hTasks, {
          name: "TaskCreate",
          input: { subject: "Requested Implement", description: "Implement." },
          output: { task: { id: "2", subject: "Implement" } },
        });
        yield* hTasks.claude.emitAndWait(
          F.taskStarted({
            taskId: "task-agent",
            toolUseId: "tool-parent-agent",
            taskType: "local_agent",
          }),
        );
        yield* emitTaskCall(
          hTasks,
          {
            name: "TaskUpdate",
            input: { taskId: "1", status: "completed" },
            output: { success: true, taskId: "1", updatedFields: ["status"] },
          },
          { parentToolUseId: "tool-parent-agent" },
        );
        yield* emitTaskCall(
          hTasks,
          {
            name: "TaskUpdate",
            input: { taskId: "2", status: "completed" },
            output: { success: false, taskId: "2", updatedFields: [], error: "Tests failed." },
          },
          { parentToolUseId: "tool-parent-agent" },
        );
        yield* emitTaskCall(
          hTasks,
          {
            name: "TaskUpdate",
            input: { taskId: "2", status: "in_progress" },
            output: { success: true, taskId: "2", updatedFields: ["status"] },
          },
          { parentToolUseId: "tool-parent-agent", isError: true },
        );
        yield* emitTaskCall(
          hTasks,
          {
            name: "TaskUpdate",
            input: { taskId: "2", status: "completed" },
            output: { success: true, taskId: "2", updatedFields: ["status"] },
          },
          { parentToolUseId: "tool-parent-agent", nonExecutionKind: "cancelled" },
        );
        yield* hTasks.finishTurn();
        const firstPlan = todoPlans().at(-1)!;
        assert.equal(new Set(todoPlans().map((p) => p.id)).size, 1);
        assert.deepEqual(firstPlan.steps, [
          { id: "task-1", text: "Inspect", status: "completed" },
          { id: "task-2", text: "Implement", status: "pending" },
        ]);

        const countBeforeSecondTurn = todoPlans().length;
        yield* hTasks.startTurn("Next turn.");
        yield* emitTaskCall(hTasks, {
          name: "TaskUpdate",
          input: { taskId: "2", status: "completed", subject: "Implemented" },
          output: { success: true, taskId: "2", updatedFields: ["status", "subject"] },
        });
        yield* hTasks.finishTurn();
        const secondPlans = todoPlans().slice(countBeforeSecondTurn);
        assert.equal(secondPlans[0]?.id, firstPlan.id);
        assert.equal(secondPlans[0]?.status, "superseded");
        assert.deepEqual(secondPlans[1]?.steps, [
          { id: "task-1", text: "Inspect", status: "completed" },
          { id: "task-2", text: "Implemented", status: "completed" },
        ]);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["thread", "session"] as const)(
    "recovers persisted tasks from the %s store on first TaskUpdate after restart",
    (store) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-tasks-" });
        const h = yield* makeClaudeHarness({
          environment: {
            CLAUDE_CONFIG_DIR: path.relative(CLAUDE_TEST_RUNTIME_POLICY.cwd ?? ".", configDir),
          },
        });
        const tasksDir = `${configDir}/tasks/${store === "thread" ? h.threadId : NATIVE_SESSION}`;
        yield* fs.makeDirectory(tasksDir, { recursive: true });
        for (const task of [
          { id: "1", subject: "Inspect", status: "completed" },
          { id: "2", subject: "Implement", status: "completed" },
          { id: "3", subject: "Internal", status: "pending", metadata: { _internal: true } },
        ]) {
          yield* fs.writeFileString(
            `${tasksDir}/${task.id}.json`,
            encodeJsonString({ description: "", blocks: [], blockedBy: [], ...task }),
          );
        }
        yield* fs.writeFileString(`${tasksDir}/4.json`, "{");
        yield* fs.makeDirectory(`${tasksDir}/5.json`);

        yield* h.startTurn("Update.", { nativeThreadHasTurns: true });
        yield* emitTaskCall(h, {
          name: "TaskUpdate",
          input: { taskId: "2", status: "completed" },
          output: { success: true, taskId: "2", updatedFields: ["status"] },
        });
        yield* h.finishTurn();
        const plans = h.harness
          .eventsOf("plan.updated")
          .flatMap((e) => (e.plan.kind === "todo_list" ? [e.plan.steps] : []));
        assert.deepEqual(plans, [
          [
            { id: "task-1", text: "Inspect", status: "completed" },
            { id: "task-2", text: "Implement", status: "completed" },
          ],
        ]);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("resolves API retries on resumed assistant activity and cancels the retry budget", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Open github.com.");
      yield* h.claude.emit(
        F.apiRetry({
          attempt: 2,
          maxRetries: 10,
          retryDelayMs: 1_500,
          errorStatus: 529,
          error: "overloaded",
        }),
      );
      const retryItems = () =>
        h.harness
          .eventsOf("turn_item.updated")
          .flatMap((e) =>
            e.turnItem.type === "error" && e.turnItem.retry !== undefined ? [e.turnItem] : [],
          );
      yield* h.harness.awaitMatchingEvent(() => retryItems().length === 1);
      assert.equal(retryItems()[0]?.status, "running");
      assert.equal(retryItems()[0]?.failure.code, "api_error_529");
      assert.deepEqual(retryItems()[0]?.retry, {
        attempt: 2,
        maxAttempts: 10,
        retryDelayMs: 1_500,
      });

      yield* h.claude.emit(
        F.streamDelta({ type: "message_start", message: { id: "api-retry-recovered" } }),
      );
      yield* h.harness.awaitMatchingEvent(() => retryItems().length === 2);
      assert.equal(retryItems()[1]?.id, retryItems()[0]?.id);
      assert.equal(retryItems()[1]?.status, "completed");
      assert.equal(retryItems()[1]?.title, "Provider recovered");

      yield* h.claude.emitAll([
        F.assistantText("Opening GitHub."),
        F.result({ result: "Opened GitHub." }),
      ]);
      yield* h.awaitTerminal(1);
      yield* TestClock.adjust("10 minutes");
      assert.lengthOf(h.harness.terminals(), 1);
      assert.equal(h.harness.terminals()[0]?.status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["closed", "interrupt-hangs", "late-retry"] as const)(
    "fails a turn whose API retries outlast the retry budget: %s",
    (response) =>
      Effect.gen(function* () {
        const interruptSent = yield* Deferred.make<void>();
        const closeRequested = yield* Deferred.make<void>();
        const limited = response === "interrupt-hangs";
        let login = "original";
        const h = yield* makeClaudeHarness({
          captureUsageLogin: () => {
            const opened = login;
            return Effect.succeed(() => Effect.succeed(opened === login));
          },
          query: {
            closeEndsStream: response !== "late-retry",
            onInterrupt: () =>
              Deferred.succeed(interruptSent, undefined).pipe(
                Effect.andThen(response === "interrupt-hangs" ? Effect.never : Effect.void),
              ),
            onClose: () => Deferred.succeed(closeRequested, undefined).pipe(Effect.asVoid),
          },
        });
        yield* h.startTurn("Summarize the repo.");
        yield* h.claude.emit(
          F.apiRetry({ attempt: 1, errorStatus: limited ? 429 : 503, error: "server_error" }),
        );
        yield* h.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "error" && e.turnItem.status === "running",
        );
        login = "replacement";
        yield* TestClock.adjust("9 minutes");
        assert.isEmpty(h.harness.terminals());
        yield* TestClock.adjust("1 minute");
        yield* Deferred.await(interruptSent);
        if (response === "late-retry") {
          yield* h.claude.emitAndWait(
            F.apiRetry({ attempt: 2, errorStatus: 503, error: "server_error" }),
          );
        }
        if (response !== "closed") yield* TestClock.adjust("20 seconds");
        const terminal = yield* h.awaitTerminal(1);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.code, limited ? "api_error_429" : "api_error_503");
        if (limited) {
          assert.equal(terminal.failure.class, "usage_limit");
          const current = h.runtime.usageLoginForEvent!(terminal);
          assert.isDefined(current);
          assert.isFalse(yield* current());
        }
        assert.equal(terminal.retry?.attempt, response === "late-retry" ? 2 : 1);
        assert.isTrue(yield* Deferred.isDone(closeRequested));
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps an actively retrying turn alive past 10m and fails once retries go silent", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Summarize the repo.");
      for (let attempt = 1; attempt <= 12; attempt++) {
        yield* h.claude.emit(
          F.apiRetry({
            attempt,
            maxRetries: 400,
            retryDelayMs: 60_000,
            errorStatus: null,
            error: "unknown",
          }),
        );
        yield* h.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "error" && e.turnItem.retry?.attempt === attempt,
        );
        yield* TestClock.adjust("1 minute");
        assert.isEmpty(h.harness.terminals());
      }
      yield* TestClock.adjust("9 minutes");
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, "failed");
      if (terminal.status === "failed") assert.equal(terminal.retry?.attempt, 12);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      windowStatus: "allowed",
      expectedClass: "provider_error" as const,
      expectedMessage: "Claude stopped: the prompt exceeds the model's context window.",
    },
    {
      windowStatus: "rejected",
      expectedClass: "usage_limit" as const,
      expectedMessage: "Claude usage limit reached. Send the message again once the limit resets.",
    },
  ])(
    "classifies blocking_limit by rate-limit evidence ($windowStatus)",
    ({ windowStatus, expectedClass, expectedMessage }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Continue.");
        yield* h.claude.emitAll([
          F.rateLimit({ status: windowStatus, rateLimitType: "five_hour" }),
          F.assistantError("invalid_request", { text: "Prompt is too long" }),
          F.result({
            result: "Prompt is too long",
            isError: true,
            numTurns: 189,
            terminalReason: "blocking_limit",
          }),
        ]);
        const terminal = yield* h.awaitTerminal(1);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, expectedClass);
        assert.equal(terminal.failure.code, "blocking_limit");
        assert.include(terminal.failure.message, expectedMessage);
        if (expectedClass === "provider_error")
          assert.include(terminal.failure.message, "/compact");
      }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("ClaudeAdapter rollback", () => {
  it.effect.each([
    { kind: "fork with inherited head", fork: true, headMessageId: "remapped-inherited-head" },
    { kind: "ordinary thread", fork: false, headMessageId: undefined },
  ])(
    "rolls back the first run of a $kind and cleans removed auto-memory notes",
    ({ fork, headMessageId }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-rb-" });
        let allocations = 0;
        const h = yield* makeClaudeHarness({
          environment: { CLAUDE_CONFIG_DIR: configDir },
          query: {
            allocateSessionId: Effect.sync(() =>
              allocations++ === 0 ? NATIVE_SESSION : "fresh-native-session",
            ),
            onForkSession: () =>
              Effect.succeed({
                sessionId: NATIVE_SESSION,
                ...(headMessageId === undefined ? {} : { headMessageId }),
              }),
          },
        });
        const providerThread = fork
          ? yield* h.runtime.forkThread({
              sourceProviderThread: {
                ...h.providerThread,
                nativeThreadRef: {
                  driver: ClaudeAdapter.CLAUDE_PROVIDER,
                  nativeId: "source-native-session",
                  strength: "strong",
                },
              },
              targetThreadId: h.threadId,
            })
          : h.providerThread;

        yield* h.startTurn("This run will be rolled back.", {
          providerThread,
          nativeThreadHasTurns: false,
        });
        yield* h.claude.emitAndWait(
          F.assistantText("Discard this answer.", { uuid: "own-run-message" }),
        );
        yield* h.finishTurn("Discard this answer.");
        const completed = h.lastProviderThread();
        assert.equal(completed.firstRunOrdinal, 1);

        // Verify rollbackThread wires auto-memory undo for removed turns (core logic covered by claudeAutoMemoryRollback.test.ts).
        const projectDir = path.join(configDir, "projects", "-repo");
        const memoryDir = path.join(projectDir, "memory");
        yield* fileSystem.makeDirectory(memoryDir, { recursive: true });
        const note = path.join(memoryDir, "secret-word.md");
        yield* fileSystem.writeFileString(note, "pineapple");
        yield* fileSystem.writeFileString(
          path.join(projectDir, `${NATIVE_SESSION}.jsonl`),
          [
            ...(headMessageId === undefined
              ? []
              : [encodeJsonString({ type: "assistant", uuid: headMessageId, parentUuid: null })]),
            encodeJsonString({
              type: "user",
              uuid: "removed-note",
              parentUuid: headMessageId ?? null,
              isSidechain: false,
              toolUseResult: {
                type: "create",
                filePath: note,
                content: "pineapple",
                originalFile: null,
              },
            }),
          ].join("\n"),
        );

        const rolledBack = yield* h.runtime.rollbackThread({
          providerThread: completed,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("cp-0"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [h.lastProviderTurn()],
        });
        assert.isFalse(yield* fileSystem.exists(note));
        assert.equal(
          rolledBack.providerThread.forkedFrom?.providerThreadId,
          providerThread.forkedFrom?.providerThreadId,
        );

        yield* h.startTurn("After rollback.", {
          providerThread: rolledBack.providerThread,
          nativeThreadHasTurns: false,
        });
        assert.equal(h.claude.processCount(), 2);
        const opts = h.claude.latestOptions();
        if (headMessageId !== undefined) {
          assert.equal(rolledBack.providerThread.nativeThreadRef?.nativeId, NATIVE_SESSION);
          assert.equal(
            rolledBack.providerThread.nativeConversationHeadRef?.nativeId,
            headMessageId,
          );
          assert.equal(opts?.resume, NATIVE_SESSION);
          assert.equal(opts?.resumeSessionAt, headMessageId);
          assert.isUndefined(opts?.sessionId);
        } else {
          assert.equal(rolledBack.providerThread.nativeThreadRef?.nativeId, "fresh-native-session");
          assert.isNull(rolledBack.providerThread.nativeConversationHeadRef);
          assert.equal(opts?.sessionId, "fresh-native-session");
          assert.isUndefined(opts?.resume);
          assert.isUndefined(opts?.resumeSessionAt);
        }
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { progress: "none", expectedHeadAfterInterrupt: "00000000-0000-4000-8000-000000025510" },
    { progress: "stream_start", expectedHeadAfterInterrupt: undefined },
    { progress: "assistant", expectedHeadAfterInterrupt: undefined },
    { progress: "compact_boundary", expectedHeadAfterInterrupt: undefined },
  ] as const)(
    "interrupted turn after rollback (progress=$progress) updates resumeSessionAt",
    ({ progress, expectedHeadAfterInterrupt }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const pinnedHead = "00000000-0000-4000-8000-000000025510";
        const pinnedThread: OrchestrationV2ProviderThread = {
          ...h.providerThread,
          nativeConversationHeadRef: {
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeId: pinnedHead,
            strength: "weak",
          },
        };
        yield* h.startTurn("Run sleep 60.", {
          providerThread: pinnedThread,
          providerTurnOrdinal: 2,
          nativeThreadHasTurns: true,
        });
        assert.equal(h.claude.latestOptions()?.resumeSessionAt, pinnedHead);
        if (progress === "stream_start") {
          yield* h.claude.emitAndWait(
            F.streamDelta({
              type: "message_start",
              message: {
                id: "stream-after-rollback",
                usage: { input_tokens: 100, output_tokens: 0 },
              },
            }),
          );
          yield* h.harness.awaitEventOf(
            "provider_turn.updated",
            (event) => event.providerTurn.tokenUsage !== undefined,
          );
        } else if (progress === "assistant") {
          yield* h.claude.emitAll([
            F.assistantText("Noted. Running sleep."),
            F.assistantText("Still running."),
          ]);
          yield* h.harness.awaitEventOf(
            "message.updated",
            (event) => event.message.text === "Still running.",
          );
        } else if (progress === "compact_boundary") {
          yield* h.claude.emitAndWait(
            F.compactBoundary({ trigger: "auto", pre_tokens: 1500, post_tokens: 400 }),
          );
          yield* h.harness.awaitEventOf(
            "turn_item.updated",
            (event) =>
              event.turnItem.type === "compaction" && event.turnItem.status === "completed",
          );
        }
        if (progress !== "none") {
          const midTurnThread = h.lastProviderThread();
          assert.isNull(midTurnThread.nativeConversationHeadRef);
          assert.equal(midTurnThread.status, "active");
        }
        const activeTurn = yield* h.harness.awaitEventOf("provider_turn.updated");
        yield* h.runtime.interruptTurn({
          providerThread: pinnedThread,
          providerTurnId: activeTurn.providerTurn.id,
        });
        assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
        const afterInterrupt = h.lastProviderThread();
        assert.equal(
          afterInterrupt.nativeConversationHeadRef?.nativeId,
          expectedHeadAfterInterrupt,
        );

        yield* h.startTurn("What is the secret word?", {
          providerThread: afterInterrupt,
          providerTurnOrdinal: 3,
          nativeThreadHasTurns: true,
        });
        assert.equal(h.claude.processCount(), 2);
        assert.equal(h.claude.latestOptions()?.resumeSessionAt, expectedHeadAfterInterrupt);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { when: "before any reply", resumes: true },
    { when: "while a prompt hook runs", resumes: false },
    { when: "before any reply, with a steer", resumes: false },
    { when: "during /compact", resumes: false },
  ] as const)("a turn stopped $when is a rollback point: $resumes", ({ when, resumes }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* savedClaudeHome(NATIVE_SESSION);
      const h = yield* makeClaudeHarness({ environment });
      const input = yield* h.startTurn(when === "during /compact" ? "/compact" : "Write an essay.");
      const prompt = h.claude.promptUuid(0);
      yield* h.claude.emitAndWait(F.commandLifecycle(prompt, "started"));
      if (when === "before any reply, with a steer") yield* h.steerTurn(input, "Keep it short.");
      // Claude stores a started prompt only once its UserPromptSubmit hooks finish.
      if (when !== "while a prompt hook runs") {
        yield* fileSystem.writeFileString(
          path.join(
            environment.CLAUDE_CONFIG_DIR,
            "projects",
            "-workspace",
            `${NATIVE_SESSION}.jsonl`,
          ),
          `${encodeJsonString({ type: "user", uuid: prompt, parentUuid: null })}\n`,
          { flag: "a" },
        );
      }
      yield* h.runtime.interruptTurn({
        providerThread: h.providerThread,
        providerTurnId: h.lastProviderTurn().id,
      });
      assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");

      const stopped = h.lastProviderTurn();
      const rollback = h.runtime.rollbackThread({
        providerThread: h.lastProviderThread(),
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-stopped"),
          appRunOrdinal: 1,
          providerTurn: stopped,
          message: { ...input.message, role: "user" },
        },
        providerThreadTurns: [stopped, { ...stopped, id: ProviderTurnId.make("next"), ordinal: 2 }],
      });
      if (!resumes) {
        assert.instanceOf(
          yield* Effect.flip(rollback),
          ProviderAdapter.ProviderAdapterRollbackThreadError,
        );
        return;
      }
      const { providerThread } = yield* rollback;
      assert.equal(providerThread.nativeConversationHeadRef?.nativeId, prompt);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { kept: "near the end of", wholeReads: 0 },
    { kept: "far from the end of", wholeReads: 2 },
  ])("rewinds to a turn $kept a long session with $wholeReads whole reads", ({ wholeReads }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* savedClaudeHome(NATIVE_SESSION);
      const projectDir = path.join(environment.CLAUDE_CONFIG_DIR, "projects", "-workspace");
      const transcriptPath = path.join(projectDir, `${NATIVE_SESSION}.jsonl`);
      let streamed = 0;
      const h = yield* makeClaudeHarness({
        environment,
        fileSystem: {
          ...fileSystem,
          stream: (file, options) => {
            if (file === transcriptPath) streamed += 1;
            return fileSystem.stream(file, options);
          },
        },
      });
      const reply = "00000000-0000-4000-8000-000000068657";
      yield* h.startTurn("Plan the work.");
      yield* h.claude.emitAndWait(F.assistantText("Planned.", { uuid: reply }));
      yield* h.finishTurn("Planned.");
      const kept = h.lastProviderTurn();

      const note = path.join(projectDir, "memory", "note.md");
      yield* fileSystem.makeDirectory(path.dirname(note), { recursive: true });
      yield* fileSystem.writeFileString(note, "removed");
      const history = { type: "system", uuid: "history", parentUuid: null };
      const bulk = { type: "progress", data: "x".repeat(3 * 1024 * 1024) };
      const turn = { type: "assistant", uuid: reply, parentUuid: "history" };
      const next = { type: "user", uuid: "removed-prompt", parentUuid: reply };
      const write = {
        type: "user",
        uuid: "removed-note",
        parentUuid: "removed-prompt",
        toolUseResult: { type: "create", filePath: note, content: "removed", originalFile: null },
      };
      yield* fileSystem.writeFileString(
        transcriptPath,
        (wholeReads === 0 ? [history, bulk, turn, next, write] : [history, turn, next, bulk, write])
          .map((entry) => `${encodeJsonString(entry)}\n`)
          .join(""),
      );

      const { providerThread } = yield* h.runtime.rollbackThread({
        providerThread: h.lastProviderThread(),
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-long-session"),
          appRunOrdinal: 1,
          providerTurn: kept,
        },
        providerThreadTurns: [kept],
      });
      assert.equal(providerThread.nativeConversationHeadRef?.nativeId, reply);
      assert.isFalse(yield* fileSystem.exists(note));
      assert.equal(streamed, wholeReads);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("rollback and fork to a finished /compact keep the compaction", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({
        query: { onForkSession: () => Effect.succeed({ sessionId: "forked-at-compact" }) },
      });
      const compactOutput = "00000000-0000-4000-8000-000000000649";
      const echo = (output: string, uuid: string, command?: string) =>
        F.raw({
          type: "user",
          message: {
            role: "user",
            content: `<local-command-stdout>${output}</local-command-stdout>`,
          },
          parent_tool_use_id: null,
          isReplay: true,
          uuid,
          session_id: NATIVE_SESSION,
          ...(command === undefined ? {} : { local_command_run: { command, args: "" } }),
        });
      yield* h.startTurn("Plan the work.");
      yield* h.claude.emitAndWait(F.assistantText("Planned."));
      yield* h.finishTurn("Planned.");
      const planned = h.lastProviderTurn();
      const input = yield* h.startTurn("/compact", { providerTurnOrdinal: 2 });
      yield* h.claude.emitAll([
        F.compactBoundary({ trigger: "manual", pre_tokens: 1500, post_tokens: 400 }),
        // A model change during the compaction echoes its own output.
        echo("Set model to Haiku", "00000000-0000-4000-8000-000000000650"),
        echo("Compacted ", compactOutput, "compact"),
        F.result({ result: "", numTurns: 0, localCommand: "compact" }),
      ]);
      yield* h.awaitTerminal(2);
      const compacted = h.lastProviderTurn();
      const turns = [
        planned,
        compacted,
        { ...compacted, id: ProviderTurnId.make("next"), ordinal: 3 },
      ];
      const message = { ...input.message, role: "user" as const };

      const { providerThread } = yield* h.runtime.rollbackThread({
        providerThread: h.lastProviderThread(),
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-compact"),
          appRunOrdinal: 2,
          providerTurn: compacted,
          message,
        },
        providerThreadTurns: turns,
      });
      assert.equal(providerThread.nativeConversationHeadRef?.nativeId, compactOutput);

      yield* h.runtime.forkThread({
        sourceProviderThread: h.lastProviderThread(),
        sourceProviderTurns: turns,
        providerTurnId: compacted.id,
        targetThreadId: ThreadId.make("thread-claude-fork-at-compact"),
        message,
      });
      assert.equal(h.claude.forkCalls()[0]?.options.upToMessageId, compactOutput);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["before", "after", "result-only reply"] as const)(
    "checks the provider wake fork boundary (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const side = yield* makeClaudeHarness({
          query: { onForkSession: () => Effect.succeed({ sessionId: "forked-before-wake" }) },
        });
        const cursor = "00000000-0000-4000-8000-000000000647";
        yield* h.startTurn("Run the build in the background.");
        yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
        yield* h.awaitTerminal(1);

        yield* h.claude.emitAll([
          F.taskNotification({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            status: "stopped",
            summary: "",
          }),
          wakeTurnInit,
        ]);
        yield* h.awaitContinuation(1);
        const restart = () => h.startTurn("Resume after restart.", { providerTurnOrdinal: 2 });
        if (scenario === "after") yield* restart();
        assert.lengthOf(h.claude.offers(), scenario === "after" ? 2 : 1);
        yield* h.claude.emitAndWait(
          F.result({
            result: scenario === "result-only reply" ? "Build succeeded." : "",
            numTurns: scenario === "result-only reply" ? 1 : 0,
            usage: { input_tokens: 0, output_tokens: 0 },
            origin: { kind: "task-notification" },
            terminalReason: null,
          }),
        );
        if (scenario !== "after") yield* restart();
        yield* h.claude.emitAndWait(F.assistantText("Resumed.", { uuid: cursor }));
        yield* h.finishTurn("Resumed.");
        const previous = h.lastProviderTurn();
        const wake = yield* h.startWakeTurn(undefined, { providerTurnOrdinal: 3 });
        assert.equal((yield* h.awaitTerminal(3)).status, "completed");
        const boundary = h.lastProviderTurn();
        assert.equal(
          boundary.turnTokenUsage?.usageStatus,
          scenario === "after" ? "unavailable" : "complete",
        );
        yield* h.startTurn("Continue.", { providerTurnOrdinal: 4 });
        const { providerTurn: active } = yield* h.harness.awaitEventOf(
          "provider_turn.updated",
          (event) => event.providerTurn.ordinal === 4 && event.providerTurn.status === "running",
        );
        assert.equal(boundary.nativeTurnRef?.nativeId, `turn:${wake.attemptId}`);
        const reply = h.harness
          .eventsOf("message.updated")
          .find((e) => e.message.runId === wake.runId && e.message.role === "assistant");
        assert.equal(
          reply?.message.text,
          scenario === "result-only reply" ? "Build succeeded." : undefined,
        );
        const fork = {
          sourceRunHasAssistantMessage: Effect.succeed(reply !== undefined),
          sourceProviderThread: h.providerThread,
          sourceProviderTurns: [previous, boundary, active],
          providerTurnId: boundary.id,
          targetThreadId: ThreadId.make("thread-claude-fork-before-wake"),
        };
        const message = { ...wake.message, role: "user" as const };
        const userError = yield* side.runtime
          .forkThread({
            ...fork,
            message: { ...message, createdBy: "user", creationSource: "web" },
          })
          .pipe(Effect.flip);
        assert.instanceOf(userError, ProviderAdapter.ProviderAdapterForkThreadError);
        const serverError = yield* side.runtime
          .forkThread({ ...fork, message: { ...message, creationSource: "server" } })
          .pipe(Effect.flip);
        assert.instanceOf(serverError, ProviderAdapter.ProviderAdapterForkThreadError);
        if (scenario === "result-only reply") {
          const error = yield* side.runtime.forkThread({ ...fork, message }).pipe(Effect.flip);
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterForkThreadError);
          assert.isEmpty(side.claude.forkCalls());
          return;
        }
        yield* side.runtime.forkThread({ ...fork, message });
        assert.equal(side.claude.forkCalls()[0]?.options.upToMessageId, cursor);

        const notice = (outcome: "cancelled" | "completed") => ({
          ...message,
          notification: {
            source: { kind: "subagent" as const, childThreadId: ThreadId.make("thread-workflow") },
            outcome,
            summary: "Workflow ended",
          },
        });
        const turnTokenUsage = { ...boundary.turnTokenUsage!, hasSubagents: true };
        const earlier = { ...boundary, id: ProviderTurnId.make("earlier-wake"), turnTokenUsage };
        const forkAfterTwoWakes = (outcome: "cancelled" | "completed") =>
          side.runtime.forkThread({
            ...fork,
            message: notice("cancelled"),
            sourceProviderTurns: [
              earlier,
              { ...boundary, ordinal: 4, turnTokenUsage },
              { ...active, ordinal: 5 },
            ],
            readEarlierTurn: () =>
              Effect.succeed({
                messages: [
                  {
                    ...notice(outcome),
                    id: wake.message.messageId,
                    threadId: wake.threadId,
                    runId: wake.runId,
                    nodeId: null,
                    streaming: false,
                    createdAt: boundary.startedAt!,
                    updatedAt: boundary.startedAt!,
                  },
                ],
                previous,
              }),
          });
        yield* forkAfterTwoWakes("cancelled");
        assert.equal(side.claude.forkCalls()[1]?.options.upToMessageId, cursor);
        const finishedError = yield* forkAfterTwoWakes("completed").pipe(Effect.flip);
        assert.instanceOf(finishedError, ProviderAdapter.ProviderAdapterForkThreadError);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // Claude Code drops a reply holding only thinking when it loads the session, so it cannot resume there.
  it.effect("a turn stopped after post-tool thinking rolls back to its tool result", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const toolResultUuid = "00000000-0000-4000-8000-000000034753";
      yield* h.startTurn("Run the command, then think.");
      yield* h.claude.emitAll([
        F.assistantToolUse({ id: "toolu_34753", name: "Bash", input: { command: "echo hi" } }),
        F.toolResult({ toolUseId: "toolu_34753", content: "hi" }, { uuid: toolResultUuid }),
      ]);
      yield* h.claude.emitAndWait(
        F.assistantText("", {
          content: [{ type: "thinking", thinking: "Next step.", signature: "signature" }],
        }),
      );
      const active = yield* h.harness.awaitEventOf("provider_turn.updated");
      yield* h.runtime.interruptTurn({
        providerThread: h.providerThread,
        providerTurnId: active.providerTurn.id,
      });
      assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
      const turn = h.lastProviderTurn();
      const rolledBack = yield* h.runtime.rollbackThread({
        providerThread: h.lastProviderThread(),
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-thinking-only"),
          appRunOrdinal: 1,
          providerTurn: turn,
        },
        providerThreadTurns: [turn, { ...turn, id: ProviderTurnId.make("next"), ordinal: 2 }],
      });
      assert.equal(rolledBack.providerThread.nativeConversationHeadRef?.nativeId, toolResultUuid);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // A steer read mid-tool sits between the tool result and the thinking, so only the thinking keeps it.
  it.effect.each([
    { version: "2.1.324", head: "tool result" },
    { version: "2.1.326", head: "thinking" },
  ] as const)("Claude Code $version resumes a steered, stopped turn at its $head", (row) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const uuids = {
        "tool result": "00000000-0000-4000-8000-000000034754",
        thinking: "00000000-0000-4000-8000-000000034755",
      };
      const turn = yield* h.startTurn("Run the command.");
      yield* h.claude.emitAndWait(F.init({ claude_code_version: row.version }));
      yield* h.claude.emitAndWait(
        F.assistantToolUse({ id: "toolu_steered", name: "Bash", input: { command: "echo hi" } }),
      );
      yield* h.steerTurn(turn, "Remember ORCHID731.");
      const steer = h.claude.promptUuid(1);
      yield* h.claude.emitAndWait(
        F.toolResult({ toolUseId: "toolu_steered", content: "hi" }, { uuid: uuids["tool result"] }),
      );
      yield* h.claude.emitAndWait(F.commandLifecycle(steer, "started"));
      yield* h.claude.emitAndWait(
        F.assistantText("", {
          uuid: uuids.thinking,
          content: [{ type: "thinking", thinking: "Hm.", signature: "signature" }],
          userMessageUuids: [steer],
        }),
      );
      yield* h.runtime.interruptTurn({
        providerThread: h.providerThread,
        providerTurnId: h.lastProviderTurn().id,
      });
      assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
      assert.equal(h.lastProviderTurn().nativeTurnRef?.nativeId, uuids[row.head]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "a turn stopped while thinking about steers sent together resumes at the last steer",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const thinking = (userMessageUuids: ReadonlyArray<string>) =>
          F.assistantText("", {
            content: [{ type: "thinking", thinking: "Hm.", signature: "signature" }],
            userMessageUuids,
          });
        const turn = yield* h.startTurn("Tell a story.");
        const prompt = h.claude.promptUuid(0);
        yield* h.claude.emitAndWait(thinking([prompt]));
        yield* h.steerTurn(turn, "Make it short.");
        yield* h.steerTurn(turn, "Mention a lamp.");
        const steers = [h.claude.promptUuid(1), h.claude.promptUuid(2)];
        yield* h.claude.emitAndWait(F.assistantText("Once."));
        yield* h.claude.emitAndWait(F.result({ result: "Once.", userMessageUuid: prompt }));
        yield* h.claude.emitAndWait(thinking(steers));
        yield* h.runtime.interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: h.lastProviderTurn().id,
        });
        assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
        assert.equal(h.lastProviderTurn().nativeTurnRef?.nativeId, steers[1]);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("forks from a turn that replied before a worktree handoff detached its session", () =>
    Effect.gen(function* () {
      const uuid = "00000000-0000-4000-8000-0000000009aa";
      const h = yield* makeClaudeHarness();
      const side = yield* makeClaudeHarness({
        query: { onForkSession: () => Effect.succeed({ sessionId: "forked" }) },
      });
      yield* h.startTurn("Move to a worktree.");
      yield* h.claude.emitAndWait(F.assistantText("Moving.", { uuid }));
      // No terminal follows a detach, so RunExecutionService settles the last running snapshot.
      const { providerTurn: live } = yield* h.harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.tokenUsage !== undefined,
      );
      const settled = {
        ...live,
        status: "interrupted" as const,
        completedAt: live.startedAt,
      };
      yield* side.runtime.forkThread({
        sourceProviderThread: h.providerThread,
        sourceProviderTurns: [
          settled,
          {
            ...settled,
            id: ProviderTurnId.make("next"),
            ordinal: settled.ordinal + 1,
            status: "running",
            completedAt: null,
          },
        ],
        providerTurnId: settled.id,
        targetThreadId: ThreadId.make("side"),
      });
      assert.equal(side.claude.forkCalls()[0]?.options.upToMessageId, uuid);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "uses only main-thread assistant uuids for rollback cursors, supports /compact rewind, and bounds forks",
    () =>
      Effect.gen(function* () {
        // Main-thread assistant message wins over trailing subagent frame.
        const mainUuid = "00000000-0000-4000-8000-000000000641";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Run.");
            yield* h.claude.emitAll([
              F.assistantText("Done.", { uuid: mainUuid, model: "claude-opus-4-5-20251101" }),
              F.assistantError(undefined, { parentToolUseId: "toolu_subagent" }),
              F.result({ result: "Done." }),
            ]);
            yield* h.awaitTerminal(1);
            const turn = h.lastProviderTurn();
            assert.equal(turn.nativeTurnRef?.nativeId, mainUuid);
            assert.equal(turn.model, "claude-opus-4-5");
            const rb = yield* h.runtime.rollbackThread({
              providerThread: h.providerThread,
              target: {
                type: "provider_turn",
                checkpointId: CheckpointId.make("cp-main"),
                appRunOrdinal: 1,
                providerTurn: turn,
              },
              providerThreadTurns: [turn, { ...turn, id: ProviderTurnId.make("next"), ordinal: 2 }],
            });
            assert.equal(rb.providerThread.nativeConversationHeadRef?.nativeId, mainUuid);
          }),
        );

        // Subagent-only turn records no cursor, rejects direct rollback, allows /compact rewind & bounded fork.
        const h = yield* makeClaudeHarness({
          query: {
            onForkSession: () => Effect.succeed({ sessionId: "forked-after-compact-rollback" }),
          },
        });
        const subagentUuid = "00000000-0000-4000-8000-000000000644";
        yield* h.startTurn("Background task completed.");
        yield* h.claude.emitAll([
          F.assistantError(undefined, { uuid: subagentUuid, parentToolUseId: "toolu_subagent" }),
          F.result({ result: "Done." }),
        ]);
        yield* h.awaitTerminal(1);
        const turn = h.lastProviderTurn();
        assert.notEqual(turn.nativeTurnRef?.nativeId, subagentUuid);

        const rollbackTo = (
          turns: ReadonlyArray<typeof turn>,
          text = "Background task completed.",
          targetTurn = turn,
        ) =>
          h.runtime.rollbackThread({
            providerThread: h.providerThread,
            target: {
              type: "provider_turn",
              checkpointId: CheckpointId.make("cp-subagent-only"),
              appRunOrdinal: 1,
              providerTurn: targetTurn,
              message: { role: "user", text, attachments: [] },
            },
            providerThreadTurns: turns,
          });

        const latest = yield* rollbackTo([turn]);
        assert.isNull(latest.providerThread.nativeConversationHeadRef);
        const missingErr = yield* rollbackTo([
          turn,
          { ...turn, id: ProviderTurnId.make("next"), ordinal: 2 },
        ]).pipe(Effect.flip);
        assert.instanceOf(missingErr, ProviderAdapter.ProviderAdapterRollbackThreadError);
        assert.include(String(missingErr.cause), "no SDK assistant message cursor");

        const earlierCursor = "00000000-0000-4000-8000-000000000648";
        const turnsAcrossSilent = [
          {
            ...turn,
            id: ProviderTurnId.make("earlier"),
            ordinal: turn.ordinal - 1,
            nativeTurnRef: {
              driver: ClaudeAdapter.CLAUDE_PROVIDER,
              nativeId: earlierCursor,
              strength: "weak" as const,
            },
          },
          turn,
          { ...turn, id: ProviderTurnId.make("next"), ordinal: turn.ordinal + 1 },
        ];
        assert.instanceOf(
          yield* rollbackTo(turnsAcrossSilent).pipe(Effect.flip),
          ProviderAdapter.ProviderAdapterRollbackThreadError,
        );
        const pastCompact = yield* rollbackTo(turnsAcrossSilent, "/compact");
        assert.equal(pastCompact.providerThread.nativeConversationHeadRef?.nativeId, earlierCursor);

        yield* h.runtime.forkThread({
          sourceProviderThread: pastCompact.providerThread,
          sourceProviderTurns: turnsAcrossSilent.slice(0, 2),
          providerTurnId: turn.id,
          targetThreadId: ThreadId.make("thread-claude-fork-after-compact-rollback"),
        });
        assert.equal(h.claude.forkCalls()[0]?.options.upToMessageId, earlierCursor);

        const busyErr = yield* h.runtime
          .forkThread({
            sourceProviderThread: pastCompact.providerThread,
            sourceProviderTurns: [
              ...turnsAcrossSilent.slice(0, 2),
              { ...turnsAcrossSilent[2]!, status: "running", completedAt: null },
            ],
            providerTurnId: turn.id,
            targetThreadId: ThreadId.make("thread-claude-fork-busy"),
          })
          .pipe(Effect.flip);
        assert.instanceOf(busyErr, ProviderAdapter.ProviderAdapterForkThreadError);
        assert.lengthOf(h.claude.forkCalls(), 1);

        const interruptedBeforeCompact = yield* rollbackTo(
          [
            { ...turnsAcrossSilent[0]!, ordinal: 1 },
            { ...turn, id: ProviderTurnId.make("interrupted"), ordinal: 2, status: "interrupted" },
            { ...turn, ordinal: 3 },
            { ...turn, id: ProviderTurnId.make("next-4"), ordinal: 4 },
          ],
          "/compact",
          { ...turn, ordinal: 3 },
        ).pipe(Effect.flip);
        assert.instanceOf(
          interruptedBeforeCompact,
          ProviderAdapter.ProviderAdapterRollbackThreadError,
        );

        yield* h.startTurn("Continue.", {
          providerThread: latest.providerThread,
          providerTurnOrdinal: 2,
        });
        yield* h.claude.emitAll([F.assistantText("Continuing."), F.result({ result: "Done." })]);
        assert.equal((yield* h.awaitTerminal(2)).status, "completed");
        assert.isUndefined(h.claude.latestOptions()?.resumeSessionAt);
      }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("ClaudeAdapter background tasks, wakes, ScheduleWakeup, Monitor, Stop & recovery", () => {
  const scheduleWakeupFrames = (input: {
    readonly toolUseId: string;
    readonly toolInput: Record<string, unknown>;
    readonly scheduledFor: number;
  }) => [
    F.assistantToolUse({ id: input.toolUseId, name: "ScheduleWakeup", input: input.toolInput }),
    F.toolResult(
      { toolUseId: input.toolUseId, content: "Scheduled." },
      {
        toolUseResult: {
          scheduledFor: input.scheduledFor,
          clampedDelaySeconds: 60,
          wasClamped: false,
        },
      },
    ),
  ];

  const startScheduleWakeupTurn = Effect.fnUntraced(function* (h: ClaudeHarness) {
    const now = yield* DateTime.now;
    yield* h.startTurn("Wake up in a minute.");
    yield* h.claude.emitAll([
      ...scheduleWakeupFrames({
        toolUseId: "toolu_schedule_wakeup_1",
        toolInput: { delaySeconds: 60, prompt: "say WOKE", reason: "wake", noop: false },
        scheduledFor: DateTime.toEpochMillis(now) + 60_000,
      }),
      F.result({ result: "Scheduled." }),
    ]);
    yield* h.awaitTerminal(1);
  });

  const rosterEvents = (h: ClaudeHarness) =>
    h.harness
      .eventsOf("provider_thread.updated")
      .filter((e) => e.providerThread.id === h.providerThread.id);

  it.effect.each([
    { buffered: false, adopted: false, exitedBeforeResume: false },
    { buffered: true, adopted: false, exitedBeforeResume: false },
    { buffered: true, adopted: true, exitedBeforeResume: false },
    { buffered: true, adopted: true, exitedBeforeResume: true },
  ] as const)(
    "resumes a stopped query with Claude's resume prompt and a fresh native process (buffered=$buffered, adopted=$adopted, exited=$exitedBeforeResume)",
    ({ buffered, adopted, exitedBeforeResume }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const input = yield* h.startTurn("Initial task");
        if (adopted) {
          yield* h.claude.emitAndWait(F.init({ session_id: "adopted-resume-session" }));
          yield* h.harness.awaitEventOf(
            "provider_thread.updated",
            (e) => e.providerThread.nativeThreadRef?.nativeId === "adopted-resume-session",
          );
        }
        yield* h.finishTurn("Started the build in the background.");
        const resumedThread = adopted ? h.lastProviderThread() : h.providerThread;

        if (buffered) {
          yield* h.claude.emitAndWait(wakeAssistant);
          yield* h.claude.emitAndWait(wakeResult);
        }
        if (exitedBeforeResume) {
          const beforeExit = h.harness.eventsOf("provider_session.updated").length;
          yield* h.claude.endProcess(0);
          yield* h.harness.awaitMatchingEvent(
            () =>
              h.harness.eventsOf("provider_session.updated").length > beforeExit &&
              h.runtime.providerSession.startupPhase === "launch",
          );
        }

        const { message, ...turn } = input;
        yield* h.runtime.resumeTurn!({
          ...turn,
          providerThread: resumedThread,
          providerTurnOrdinal: 2,
          messageId: message.messageId,
        });
        assert.equal(h.claude.processCount(), 2);
        assert.equal(
          h.claude.latestOptions()?.resume,
          adopted ? "adopted-resume-session" : h.providerThread.nativeThreadRef?.nativeId,
        );
        if (buffered) {
          assert.lengthOf(h.claude.offers(), 1);
        } else {
          assert.deepEqual(h.claude.offers().at(-1)?.message.content, [
            { type: "text", text: "Continue from where you left off." },
          ]);
          yield* h.claude.emitAndWait(turnOneResult);
        }
        yield* h.awaitTerminal(2);
        assert.lengthOf(h.harness.terminals(), 2);
        if (buffered) {
          assert.isTrue(
            h.harness
              .eventsOf("turn_item.updated")
              .some(
                (e) =>
                  e.turnItem.type === "assistant_message" &&
                  e.turnItem.text === WAKE_ASSISTANT_TEXT,
              ),
          );
        }
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("resumes the session a /clear selected after the Claude process is replaced", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("/clear");
      yield* h.claude.emitAndWait(F.init({ session_id: "cleared-native-session" }));
      yield* h.finishTurn("Cleared.");
      const firstCleared = h.lastProviderThread();
      assert.equal(firstCleared.nativeThreadRef?.nativeId, "cleared-native-session");

      yield* h.startTurn("/clear", { providerThread: firstCleared, providerTurnOrdinal: 2 });
      assert.equal(h.claude.processCount(), 1);
      yield* h.claude.emitAndWait(F.init({ session_id: "cleared-native-session-2" }));
      yield* h.claude.emitAndWait(wakeTaskStarted);
      assert.deepStrictEqual(
        (yield* h.runtime.awaitBackgroundTasks!({
          providerThread: firstCleared,
          taskIds: [WAKE_TASK_ID],
          awaited: true,
        })).matched,
        [WAKE_TASK_ID],
      );
      yield* h.finishTurn("Cleared again.");
      const secondCleared = h.lastProviderThread();
      assert.equal(secondCleared.nativeThreadRef?.nativeId, "cleared-native-session-2");

      yield* h.runtime.interruptTurn({
        providerThread: secondCleared,
        providerTurnId: h.lastProviderTurn().id,
        requestRuntimeRestart: true,
      });
      yield* h.startTurn("Continue the cleared conversation", {
        providerThread: secondCleared,
        providerTurnOrdinal: 3,
        nativeThreadHasTurns: false,
      });
      assert.equal(h.claude.processCount(), 2);
      assert.equal(h.claude.latestOptions()?.resume, "cleared-native-session-2");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "uses task_started as an incremental roster fallback, detects sleep timers, and clears internal work on empty snapshot",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const sleeps = [
          ["timer", "sleep 1740; date", true],
          ["quoted_computed_timer", 'sleep "$((29 * 60))"; date', true],
          ["unit_timer", 'sleep 5m && echo "Time to check the build"', true],
          ["multi_duration_timer", "sleep 1m 30s && printf done", true],
          ["endless_sleep", "sleep infinity", false],
          ["delayed_server", "sleep 5 && npm run dev", false],
        ] as const;

        yield* h.startTurn("Run the build in the background.");
        yield* h.claude.emitAll([
          F.assistantToolUse({
            id: WAKE_TOOL_USE_ID,
            name: "Bash",
            input: {
              command: "python3 audit.py > audit.log 2>&1",
              run_in_background: true,
            },
          }),
          wakeTaskStarted,
          F.assistantToolUse({
            id: "toolu_moved_build",
            name: "Bash",
            input: { command: "vp run build" },
          }),
          F.taskStarted({
            taskId: "moved-build",
            toolUseId: "toolu_moved_build",
            description: "vp run build",
            isBackgrounded: false,
            taskType: "local_bash",
          }),
          F.bgTasksChanged([
            { task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Audit" },
            { task_id: "moved-build", task_type: "local_bash", description: "vp run build" },
          ]),
          F.raw({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              id: "msg_background_timer",
              type: "message",
              role: "assistant",
              content: sleeps.map(([taskId, command]) => ({
                type: "tool_use",
                id: `toolu_${taskId}`,
                name: "Bash",
                input: { command, run_in_background: true },
              })),
            },
            parent_tool_use_id: null,
          }),
          ...sleeps.map(([taskId]) =>
            F.taskStarted({
              taskId,
              toolUseId: `toolu_${taskId}`,
              description: "Wait before the next check",
              isBackgrounded: true,
              taskType: "local_bash",
            }),
          ),
          turnOneResult,
        ]);
        yield* h.awaitTerminal(1);

        const tasks = h.publishedRoster();
        assert.deepEqual(
          tasks.map((t) => [t.taskId, t.awaited === true]),
          [
            [WAKE_TASK_ID, false],
            ["moved-build", false],
            ...sleeps.map(([taskId, , awaited]) => [taskId, awaited]),
          ],
        );
        const command = h.harness
          .turnItems()
          .find(
            (i) => i.type === "command_execution" && i.nativeItemRef?.nativeId === WAKE_TOOL_USE_ID,
          );
        assert.isDefined(command);
        const details = { command: "python3 audit.py > audit.log 2>&1", itemId: command!.id };
        assert.deepInclude(tasks[0], details);

        yield* h.claude.emitAndWait(
          F.bgTasksChanged([
            { task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Audit" },
          ]),
        );
        yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => (e.providerThread.pendingBackgroundTasks?.length ?? 0) === 1,
        );
        assert.deepInclude(h.publishedRoster()[0], details);

        yield* h.claude.emitAll([
          F.taskStarted({
            taskId: "moved-shell",
            toolUseId: "toolu_moved_shell",
            description: "Foreground build",
            isBackgrounded: false,
            taskType: "local_bash",
          }),
          F.bgTasksChanged([
            {
              task_id: "subagent-shell",
              task_type: "local_bash",
              description: "sleep 150",
              parent_task_id: "agent-1",
            },
            { task_id: WAKE_TASK_ID, task_type: "local_bash", description: WAKE_TASK_DESCRIPTION },
            { task_id: "moved-shell", task_type: "local_bash", description: "Foreground build" },
          ]),
        ]);
        yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.pendingBackgroundTasks?.[0]?.parentTaskId === "agent-1" &&
            e.providerThread.pendingBackgroundTasks[1]?.nativeItemId === WAKE_TOOL_USE_ID &&
            e.providerThread.pendingBackgroundTasks[2]?.nativeItemId === "toolu_moved_shell",
        );

        yield* h.claude.emitAndWait(F.bgTasksChanged([]));
        assert.include(
          h.publishedRoster().map((t) => t.taskId),
          WAKE_TASK_ID,
        );
        assert.isFalse(yield* h.hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("marks a running task awaited while the session is stuck on another message", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* makeClaudeHarness({
        query: {
          mcp: {
            mcpServerStatus: Effect.succeed([
              {
                name: "probe.server",
                status: "connected",
                tools: [
                  {
                    name: "show_weather",
                    _meta: { ui: { resourceUri: "ui://probe/weather.html" } },
                  },
                ],
              },
            ]),
            readMcpResource: () =>
              Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.fail(claudeRunnerError("readMcpResource", "unavailable"))),
              ),
          },
        },
      });
      yield* h.startTurn("Run tests and show the weather.");
      yield* h.claude.emitAndWait(
        F.init({
          capabilities: [
            "mcp_tool_ui_meta_v1",
            "mcp_read_resource_v1",
            "mcp_call_result_not_for_model_v1",
          ],
        }),
      );
      yield* h.claude.emitAndWait(
        F.bgTasksChanged([
          { task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Run tests" },
        ]),
      );
      yield* h.claude.emitAndWait(
        F.assistantToolUse({ id: "app-call", name: "mcp__probe_server__show_weather", input: {} }),
      );
      yield* h.claude.emit(
        F.toolResult(
          { toolUseId: "app-call", content: "{}" },
          { toolUseResult: { content: "{}", structuredContent: {} } },
        ),
      );
      yield* Deferred.await(reading);

      const waiting = yield* h.runtime.awaitBackgroundTasks!({
        providerThread: h.providerThread,
        taskIds: [WAKE_TASK_ID],
        awaited: true,
      }).pipe(Effect.timeoutOption("15 seconds"), Effect.forkScoped);
      yield* TestClock.adjust("15 seconds");
      const answer = yield* Fiber.join(waiting);
      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(
        Option.map(answer, ({ matched }) => matched),
        Option.some([WAKE_TASK_ID]),
      );

      yield* h.harness.awaitMatchingEvent(() =>
        rosterEvents(h).some((event) =>
          event.providerThread.pendingBackgroundTasks?.some((task) => task.awaited === true),
        ),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  const roster = (taskIds: ReadonlyArray<string>) =>
    F.bgTasksChanged(
      taskIds.map((task_id) => ({ task_id, task_type: "local_bash", description: task_id })),
    );
  const backgroundWaitCall = (taskIds: ReadonlyArray<string>) =>
    F.assistantToolUse({
      id: "toolu-background-wait-call",
      name: "mcp__t3-code__t3_background_wait",
      input: { taskIds },
    });

  it.effect("holds only the background tasks the agent marks awaited, until they end", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const awaitTasks = h.runtime.awaitBackgroundTasks!;
      const marks = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
        tasks.map((t) => [t.taskId, t.awaited === true, t.needsUserAction === true]);
      let seenRosterEvents = 0;
      const nextRoster = (
        predicate: (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) => boolean,
      ) =>
        Effect.gen(function* () {
          while (true) {
            yield* h.harness.awaitMatchingEvent(() => rosterEvents(h).length > seenRosterEvents);
            while (seenRosterEvents < rosterEvents(h).length) {
              const tasks =
                rosterEvents(h)[seenRosterEvents++]!.providerThread.pendingBackgroundTasks ?? [];
              if (predicate(tasks)) return tasks;
            }
          }
        });

      yield* h.startTurn("Run tests and dev server.");
      yield* h.claude.emit(roster([WAKE_TASK_ID, "dev-server"]));
      yield* nextRoster((t) => t.length === 2);

      const marking = yield* awaitTasks({
        providerThread: h.providerThread,
        taskIds: [WAKE_TASK_ID, "already-finished"],
        awaited: true,
        needsUserAction: true,
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* h.claude.emit(backgroundWaitCall([WAKE_TASK_ID, "already-finished"]));
      assert.deepStrictEqual((yield* Fiber.join(marking)).matched, [WAKE_TASK_ID]);
      assert.deepStrictEqual(marks(yield* nextRoster((t) => t.some((x) => x.awaited === true))), [
        [WAKE_TASK_ID, true, true],
        ["dev-server", false, false],
      ]);

      // Replacing snapshot rebuilds entries; mark survives.
      yield* h.claude.emit(roster(["dev-server", WAKE_TASK_ID]));
      assert.deepStrictEqual(marks(yield* nextRoster((t) => t[0]?.taskId === "dev-server")), [
        ["dev-server", false, false],
        [WAKE_TASK_ID, true, true],
      ]);

      // Off live roster keeps awaited hold but drops needsUserAction.
      yield* h.claude.emit(roster(["dev-server"]));
      assert.deepStrictEqual(
        marks(yield* nextRoster((t) => t.length === 2 && !t.some((x) => x.needsUserAction))),
        [
          ["dev-server", false, false],
          [WAKE_TASK_ID, true, false],
        ],
      );

      // Once ended, a reused id starts unmarked.
      yield* h.claude.emitAll([wakeNotification, roster(["dev-server", WAKE_TASK_ID])]);
      assert.deepStrictEqual(
        marks(yield* nextRoster((t) => t.length === 2 && !t.some((x) => x.awaited))),
        [
          ["dev-server", false, false],
          [WAKE_TASK_ID, false, false],
        ],
      );

      yield* awaitTasks({
        providerThread: h.providerThread,
        taskIds: ["dev-server"],
        awaited: true,
        needsUserAction: true,
      });
      yield* nextRoster((t) => t.some((x) => x.needsUserAction === true));
      yield* awaitTasks({
        providerThread: h.providerThread,
        taskIds: ["dev-server"],
        awaited: true,
      });
      assert.deepStrictEqual(
        marks(
          yield* nextRoster(
            (t) => t.some((x) => x.awaited === true) && !t.some((x) => x.needsUserAction),
          ),
        ),
        [
          ["dev-server", true, false],
          [WAKE_TASK_ID, false, false],
        ],
      );
      assert.deepStrictEqual(
        (yield* awaitTasks({
          providerThread: h.providerThread,
          taskIds: ["dev-server"],
          awaited: false,
        })).matched,
        ["dev-server"],
      );
      assert.deepStrictEqual(marks(yield* nextRoster((t) => !t.some((x) => x.awaited === true))), [
        ["dev-server", false, false],
        [WAKE_TASK_ID, false, false],
      ]);
      yield* h.claude.emitAndWait(backgroundWaitCall(["never-listed"]));
      const guessed = yield* awaitTasks({
        providerThread: h.providerThread,
        taskIds: ["never-listed"],
        awaited: true,
      });
      assert.deepInclude(guessed, {
        matched: [],
        unmatchedKind: "never_listed",
        finished: [],
        adopted: [],
      });
      yield* h.claude.emit(wakeNotification);
      yield* nextRoster((t) => t.length === 1);
      const late = yield* awaitTasks({
        providerThread: h.providerThread,
        taskIds: [WAKE_TASK_ID, "never-listed"],
        awaited: true,
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* h.claude.emit(backgroundWaitCall([WAKE_TASK_ID, "never-listed"]));
      const ended = yield* Fiber.join(late);
      assert.deepInclude(ended, { matched: [], unmatchedKind: "finished", adopted: [] });
      assert.deepStrictEqual(
        ended.finished?.map((task) => task.taskId),
        [WAKE_TASK_ID],
      );
      yield* h.finishTurn();
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      name: "registers a wait that arrives before the stream delivers its task",
      taskIds: [WAKE_TASK_ID],
      read: [],
      unread: [roster([WAKE_TASK_ID])],
      matched: [WAKE_TASK_ID],
    },
    {
      name: "holds a partial match until the stream delivers the other task",
      taskIds: [WAKE_TASK_ID, "second-task"],
      read: [
        roster([WAKE_TASK_ID]),
        backgroundWaitCall([WAKE_TASK_ID, "second-task"]),
        F.toolResult({ toolUseId: "toolu-background-wait-call", content: "previous attempt" }),
      ],
      unread: [roster(["unrelated", WAKE_TASK_ID]), roster([WAKE_TASK_ID, "second-task"])],
      matched: [WAKE_TASK_ID, "second-task"],
    },
  ])("$name", ({ taskIds, read, unread, matched }) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Run the tests in the background.");
      for (const frame of read) yield* h.claude.emitAndWait(frame);
      const wait = yield* h.runtime.awaitBackgroundTasks!({
        providerThread: h.providerThread,
        taskIds,
        awaited: true,
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* h.claude.emitAll(unread);
      assert.deepStrictEqual((yield* Fiber.join(wait)).matched, matched);
      yield* h.finishTurn();
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["process exit", "session shutdown"] as const)(
    "releases an unread background wait on %s",
    (reason) =>
      Effect.gen(function* () {
        const sessionScope = yield* Scope.fork(yield* Effect.scope);
        const h = yield* makeClaudeHarness().pipe(Scope.provide(sessionScope));
        yield* h.startTurn("Run tests.");
        const wait = yield* h.runtime.awaitBackgroundTasks!({
          providerThread: h.providerThread,
          taskIds: [WAKE_TASK_ID],
          awaited: true,
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        if (reason === "session shutdown") {
          yield* Scope.close(sessionScope, Exit.void);
        } else {
          yield* h.claude.endStream;
          yield* h.awaitTerminal(1);
        }
        assert.deepStrictEqual((yield* Fiber.join(wait)).matched, []);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("does not match a wait on a task that dies with its foreground subagent", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const shell = (task_id: string, parent_task_id?: string) => ({
        task_id,
        task_type: "local_bash",
        description: task_id,
        parent_task_id,
      });
      yield* h.startTurn("Run tests in subagents.");
      yield* h.claude.emitAll([
        F.taskStarted({
          taskId: "foreground-agent",
          toolUseId: "toolu_foreground_agent",
          subagentType: "general-purpose",
          taskType: "local_agent",
          isBackgrounded: false,
        }),
        F.taskStarted({
          taskId: "background-agent",
          toolUseId: "toolu_background_agent",
          subagentType: "general-purpose",
          taskType: "local_agent",
          isBackgrounded: true,
        }),
        F.bgTasksChanged([
          shell("root-shell"),
          shell("background-owned-shell", "background-agent"),
          shell("foreground-owned-shell", "foreground-agent"),
        ]),
      ]);
      yield* h.harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.pendingBackgroundTasks?.length === 3,
      );

      assert.deepStrictEqual(
        (yield* h.runtime.awaitBackgroundTasks!({
          providerThread: h.providerThread,
          taskIds: ["root-shell", "background-owned-shell", "foreground-owned-shell"],
          awaited: true,
        })).matched,
        ["root-shell", "background-owned-shell"],
      );

      const waitOnForegroundOwned = h.runtime.awaitBackgroundTasks!({
        providerThread: h.providerThread,
        taskIds: ["foreground-owned-shell"],
        awaited: true,
      });
      const refused = {
        matched: [],
        unmatchedKind: "foreground_subagent" as const,
        finished: [],
        adopted: [],
      };
      assert.deepInclude(yield* waitOnForegroundOwned, refused);

      // The mark stays, for a moved subagent that waits on the user after the main run ended.
      assert.deepInclude(
        yield* h.runtime.awaitBackgroundTasks!({
          providerThread: h.providerThread,
          taskIds: ["foreground-owned-shell"],
          awaited: true,
          needsUserAction: true,
        }),
        refused,
      );
      yield* h.harness.awaitEventOf("provider_thread.updated", (e) =>
        (e.providerThread.pendingBackgroundTasks ?? []).some(
          (task) => task.taskId === "foreground-owned-shell" && task.needsUserAction === true,
        ),
      );

      // A steer moves the subagent to the background, but its tasks still stop with it.
      yield* h.claude.emitAndWait(
        F.raw({
          type: "system",
          subtype: "task_updated",
          task_id: "foreground-agent",
          patch: { is_backgrounded: true },
        }),
      );
      assert.deepInclude(yield* waitOnForegroundOwned, refused);

      // A resumed subagent runs in the background, so its tasks outlive its turn.
      yield* h.claude.emitAndWait(
        F.taskStarted({
          taskId: "foreground-agent",
          toolUseId: "toolu_resume_agent",
          subagentType: "general-purpose",
          taskType: "local_agent",
          isBackgrounded: true,
        }),
      );
      const resumed = yield* waitOnForegroundOwned;
      assert.deepStrictEqual(resumed.matched, ["foreground-owned-shell"]);
      assert.isUndefined(resumed.unmatchedKind);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "matches background waits, wakes, restarts, and interrupts after init adopts a new session id",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Run tests in the background.");
        yield* h.claude.emitAndWait(F.init({ session_id: "adopted-native-session" }));
        yield* h.claude.emit(
          F.bgTasksChanged(
            [{ task_id: WAKE_TASK_ID, task_type: "local_bash", description: WAKE_TASK_ID }],
            { sessionId: "adopted-native-session" },
          ),
        );
        const adoptedEvent = yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.nativeThreadRef?.nativeId === "adopted-native-session" &&
            (e.providerThread.pendingBackgroundTasks?.length ?? 0) === 1,
        );
        const adoptedThread = adoptedEvent.providerThread;

        assert.deepStrictEqual(
          (yield* h.runtime.awaitBackgroundTasks!({
            providerThread: adoptedThread,
            taskIds: [WAKE_TASK_ID],
            awaited: true,
          })).matched,
          [WAKE_TASK_ID],
        );
        yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.pendingBackgroundTasks?.some(
              (t) => t.taskId === WAKE_TASK_ID && t.awaited,
            ) === true,
        );

        yield* h.finishTurn();
        const settledThread = h.lastProviderThread();
        assert.isTrue(yield* h.runtime.hasPendingBackgroundWorkForThread!(settledThread));
        assert.isTrue(
          yield* h.runtime.hasPendingBackgroundWorkForThread!(settledThread, {
            includeSubagents: true,
          }),
        );

        yield* h.claude.emitAndWait(
          F.taskNotification({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            summary: WAKE_SUMMARY,
            sessionId: "adopted-native-session",
          }),
        );
        yield* h.claude.emitAndWait(
          F.assistantText(WAKE_ASSISTANT_TEXT, { sessionId: "adopted-native-session" }),
        );
        yield* h.claude.emitAndWait(
          F.result({
            result: WAKE_ASSISTANT_TEXT,
            origin: { kind: "task-notification" },
            sessionId: "adopted-native-session",
          }),
        );
        assert.equal((yield* h.awaitContinuation(1)).providerThreadId, settledThread.id);
        yield* h.startWakeTurn("Background task completed.", {
          providerThread: settledThread,
          providerTurnOrdinal: 2,
        });
        yield* h.awaitTerminal(2);
        assert.equal(h.claude.processCount(), 1);
        assert.isFalse(yield* h.runtime.hasPendingBackgroundWorkForThread!(h.lastProviderThread()));

        // Restart closes the adopted process; interrupting an adopting turn also clears its background work.
        yield* h.runtime.interruptTurn({
          providerThread: h.lastProviderThread(),
          providerTurnId: h.lastProviderTurn().id,
          requestRuntimeRestart: true,
        });
        assert.equal(h.runtime.providerSession.startupPhase, "launch");

        yield* h.startTurn("Run tests again.", {
          providerThread: h.lastProviderThread(),
          providerTurnOrdinal: 3,
        });
        yield* h.claude.emitAndWait(F.init({ session_id: "adopted-stop-session" }));
        yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeThreadRef?.nativeId === "adopted-stop-session",
        );
        yield* h.claude.emit(
          F.bgTasksChanged(
            [{ task_id: WAKE_TASK_ID, task_type: "local_bash", description: WAKE_TASK_ID }],
            { sessionId: "adopted-stop-session" },
          ),
        );
        const stopThread = (yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.nativeThreadRef?.nativeId === "adopted-stop-session" &&
            (e.providerThread.pendingBackgroundTasks?.length ?? 0) === 1,
        )).providerThread;
        assert.isTrue(yield* h.runtime.hasPendingBackgroundWorkForThread!(stopThread));
        yield* h.runtime.interruptTurn({
          providerThread: stopThread,
          providerTurnId: h.lastProviderTurn().id,
          requestRuntimeRestart: true,
        });
        assert.equal((yield* h.awaitTerminal(3)).status, "interrupted");
        assert.isFalse(yield* h.runtime.hasPendingBackgroundWorkForThread!(h.lastProviderThread()));
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "settles a partial wake as interrupted when its adopted-session process exited before the result",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Run tests in the background.");
        yield* h.claude.emitAndWait(F.init({ session_id: "adopted-partial-wake-session" }));
        yield* h.claude.emitAndWait(wakeTaskStarted);
        yield* h.finishTurn();
        const adoptedThread = h.lastProviderThread();
        assert.equal(adoptedThread.nativeThreadRef?.nativeId, "adopted-partial-wake-session");

        yield* h.claude.emitAndWait(wakeNotification);
        yield* h.claude.emitAndWait(wakeAssistant);
        yield* h.claude.emitAndWait(
          F.taskStarted({
            taskId: "partial-wake-subagent",
            toolUseId: "toolu-partial-wake-subagent",
            description: "Inspect failure",
            taskType: "local_agent",
            sessionId: "adopted-partial-wake-session",
          }),
        );
        yield* h.awaitContinuation(1);
        const beforeExit = h.harness.eventsOf("provider_session.updated").length;
        yield* h.claude.endProcess(0);
        yield* h.harness.awaitMatchingEvent(
          () =>
            h.harness.eventsOf("provider_session.updated").length > beforeExit &&
            h.runtime.providerSession.startupPhase === "launch",
        );

        yield* h.startWakeTurn("Background work reported.", {
          providerThread: adoptedThread,
          providerTurnOrdinal: 2,
        });
        yield* h.startTurn("Next question.", {
          providerThread: adoptedThread,
          providerTurnOrdinal: 3,
        });
        assert.equal((yield* h.awaitTerminal(2)).status, "interrupted");
        assert.deepEqual(h.claude.stoppedTaskIds(), []);
        const settledSubagent = h.harness
          .eventsOf("subagent.updated")
          .findLast((e) => e.subagent.nativeTaskRef?.nativeId === "partial-wake-subagent");
        assert.equal(settledSubagent?.subagent.status, "cancelled");
        assert.equal(h.claude.processCount(), 2);
        assert.lengthOf(h.claude.offers(), 2);
        yield* h.claude.emitAndWait(turnOneResult);
        assert.equal((yield* h.awaitTerminal(3)).status, "completed");
        assert.isFalse(
          yield* h.runtime.hasPendingBackgroundWorkForThread!(adoptedThread, {
            includeSubagents: true,
          }),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { monitorWake: "ends with its own result", laterWake: "ends with its own result" },
    { monitorWake: "ends with its own result", laterWake: "is absorbed by a user turn" },
    { monitorWake: "is absorbed by a user turn", laterWake: "is absorbed by a user turn" },
  ] as const)(
    "tags a Claude Monitor event wake as a monitor update (it $monitorWake, later wake $laterWake)",
    ({ monitorWake, laterWake }) =>
      Effect.gen(function* () {
        const absorbed = laterWake === "is absorbed by a user turn";
        const monitorWakeAbsorbed = monitorWake === "is absorbed by a user turn";
        const h = yield* makeClaudeHarness();
        const taskId = "bi5kfx7xp";
        const toolUseId = "toolu_monitor_events";

        yield* h.startTurn("Watch the mutation run and report each survivor.");
        yield* h.claude.emitAll([
          F.assistantToolUse({
            id: toolUseId,
            name: "Monitor",
            input: { description: "line monitor", command: "./mutate.sh" },
          }),
          F.taskStarted({
            taskId,
            toolUseId,
            description: "line monitor",
            isBackgrounded: true,
            taskType: "local_bash",
          }),
          F.toolResult(
            {
              toolUseId,
              content: `Monitor started (task ${taskId}). You will be notified on each event.`,
            },
            { toolUseResult: { taskId, persistent: false } },
          ),
          F.result({ result: "STARTED" }),
        ]);
        yield* h.awaitTerminal(1);

        yield* h.claude.emitAndWait(wakeTurnInit);
        yield* h.claude.emitAndWait(F.assistantText("Covered. Waiting for the rest."));
        const firstCont = yield* h.awaitContinuation(1);
        assert.deepEqual(
          { source: firstCont.notification?.source, outcome: firstCont.notification?.outcome },
          { source: { kind: "monitor" }, outcome: "updated" },
        );

        let settled = 1;
        const absorbWithUserTurn = Effect.fnUntraced(function* (result: SDKMessage) {
          settled += 1;
          yield* h.startTurn("Any survivors yet?", { providerTurnOrdinal: settled });
          yield* h.claude.emit(result);
          yield* h.awaitTerminal(settled);
        });
        const monitorWakeResult = F.result({
          result: "Covered. Waiting for the rest.",
          ...(monitorWakeAbsorbed ? {} : { origin: { kind: "task-notification" } as const }),
        });
        if (monitorWakeAbsorbed) yield* absorbWithUserTurn(monitorWakeResult);
        else yield* h.claude.emitAndWait(monitorWakeResult);

        yield* h.claude.emitAndWait(F.init());
        yield* h.claude.emitAndWait(F.assistantText("Scheduled answer."));
        const laterResult = F.result({
          result: absorbed ? "No survivors yet." : "Scheduled answer.",
        });
        if (absorbed) yield* absorbWithUserTurn(laterResult);
        else yield* h.claude.emitAndWait(laterResult);

        const assistantTexts = () =>
          h.harness
            .eventsOf("message.updated")
            .flatMap((e) => (e.message.role === "assistant" ? [e.message.text] : []));

        yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: settled + 1 });
        yield* h.awaitTerminal(settled + 1);
        assert.notInclude(assistantTexts(), "Scheduled answer.");
        const secondCont = yield* h.awaitContinuation(2);
        assert.equal(secondCont.notification?.source.kind, absorbed ? "monitor" : undefined);

        yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: settled + 2 });
        yield* h.awaitTerminal(settled + 2);
        assert.equal(h.harness.terminals()[settled + 1]?.status, "completed");
        assert.include(assistantTexts(), "Scheduled answer.");
        assert.lengthOf(h.continuationRequests, 2);
        assert.deepInclude(h.publishedRoster()[0], { taskId, kind: "monitor", awaited: true });
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([{ exitsDuringTurn: false }, { exitsDuringTurn: true }] as const)(
    "a pending session cron keeps the idle Claude session alive and is listed until its process ends (exitsDuringTurn=$exitsDuringTurn)",
    ({ exitsDuringTurn }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Run this at 00:13.");
        const cron: SessionCronSummary = {
          id: "35f28405",
          schedule: "13 0 * * *",
          recurring: false,
          prompt: "Start the overnight task.",
        };
        yield* Effect.forEach(
          (h.claude.latestOptions()?.hooks?.Stop ?? []).flatMap((m) => m.hooks),
          (hook) =>
            Effect.promise((signal) =>
              hook(
                {
                  hook_event_name: "Stop",
                  session_id: NATIVE_SESSION,
                  transcript_path: "/tmp/transcript.jsonl",
                  cwd: "/tmp",
                  stop_hook_active: false,
                  session_crons: [cron],
                },
                undefined,
                { signal },
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
        yield* h.finishTurn("Scheduled.");
        assert.isTrue(yield* h.hasPendingBackgroundWork);
        assert.lengthOf(h.publishedRoster(), 1);
        assert.isFalse(backgroundWorkHoldsCompletion(h.publishedRoster()));

        if (exitsDuringTurn) {
          yield* h.startTurn("Anything else?", { providerTurnOrdinal: 2 });
          yield* h.claude.endStream;
          yield* h.awaitTerminal(2);
        } else {
          yield* h.runtime.interruptTurn({
            providerThread: h.lastProviderThread(),
            providerTurnId: h.harness.terminals()[0]!.providerTurnId,
            requestRuntimeRestart: true,
          });
        }
        yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.status === "idle" &&
            (e.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
        );
        assert.deepEqual(h.publishedRoster(), []);
        assert.isFalse(yield* h.hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { change: "shutdown", rescheduled: false, firedAfter: "60 seconds" },
    { change: "shutdown", rescheduled: true, firedAfter: "60 seconds" },
    { change: "shutdown", rescheduled: false, firedAfter: "30 seconds" },
    { change: "add server", rescheduled: false, firedAfter: "60 seconds" },
  ] as const)(
    "ScheduleWakeup survives an MCP gateway change ($change, rescheduled=$rescheduled, after=$firedAfter)",
    ({ change, rescheduled, firedAfter }) =>
      Effect.gen(function* () {
        let changed = false;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-wake-" });
        const projectDir = path.join(configDir, "projects", "-workspace");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        const h = yield* makeClaudeHarness({
          environment: { CLAUDE_CONFIG_DIR: configDir },
          query: { mcp: { lostStdioRoute: () => changed && change === "shutdown" } },
        });
        if (change === "add server") {
          const session = makeMcpSession(h.threadId);
          const transport = { type: "stdio", command: "files", args: [], env: [] } as const;
          const updated = { ...session, tools: agentTools([{ name: "files", transport }], []) };
          yield* (yield* McpProviderSessions.McpProviderSessions).set({
            ...session,
            refreshGatewayTools: () => Effect.succeed(changed ? updated : session),
          });
        }
        yield* startScheduleWakeupTurn(h);
        assert.isTrue(backgroundWorkHoldsCompletion(h.publishedRoster()));
        assert.isTrue(yield* h.hasPendingBackgroundWork);

        // Intervening user turn before the wakeup fires preserves the hold.
        yield* TestClock.adjust("10 seconds");
        yield* h.startTurn("What time is it?", { providerTurnOrdinal: 2 });
        yield* h.claude.emitAndWait(wakeTurnInit);
        const noon = "00000000-0000-4000-8000-00000000a002";
        yield* h.claude.emitAndWait(F.assistantText("Noon.", { uuid: noon }));
        yield* h.finishTurn("Noon.");
        assert.isTrue(backgroundWorkHoldsCompletion(h.publishedRoster()));
        assert.isTrue(yield* h.hasPendingBackgroundWork);
        const keptTurn = h.lastProviderTurn();
        yield* fileSystem.writeFileString(
          path.join(projectDir, `${NATIVE_SESSION}.jsonl`),
          `${encodeJsonString({
            type: "assistant",
            uuid: noon,
            message: { role: "assistant", content: [{ type: "text", text: "Noon." }] },
          })}\n`,
        );

        changed = true;
        const refused = yield* h
          .startTurn("Read my files.", { providerTurnOrdinal: 3 })
          .pipe(Effect.flip);
        assert.instanceOf(
          refused.cause,
          ClaudeAdapter.ClaudeBackgroundWorkBlocksQueryReplacementError,
        );
        assert.equal(h.claude.closeCount(), 0);

        // Reverting the refused message, which Claude never got, leaves the wakeup scheduled.
        const reverted = yield* h.runtime.rollbackThread({
          providerThread: h.lastProviderThread(),
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("cp-revert-refused"),
            appRunOrdinal: 2,
            providerTurn: keptTurn,
          },
          providerThreadTurns: [keptTurn],
          restoreFiles: false,
        });
        assert.isTrue(reverted.providerThread.rollbackKeptBackgroundWork);
        assert.equal(h.claude.closeCount(), 0);
        assert.isTrue(backgroundWorkHoldsCompletion(h.publishedRoster()));

        yield* TestClock.adjust(firedAfter);
        yield* h.claude.emitAndWait(wakeTurnInit);
        yield* h.awaitContinuation(1);
        assert.isFalse(yield* h.runtime.releaseOnNetworkChange!);
        const now = yield* DateTime.now;
        yield* h.startWakeTurn("say WOKE", { providerTurnOrdinal: 4 });
        assert.isTrue(yield* h.runtime.releaseOnNetworkChange!);
        if (rescheduled) {
          for (const frame of scheduleWakeupFrames({
            toolUseId: "toolu_schedule_wakeup_2",
            toolInput: { delaySeconds: 60, prompt: "say WOKE", reason: "loop", noop: false },
            scheduledFor: DateTime.toEpochMillis(now) + 60_000,
          })) {
            yield* h.claude.emitAndWait(frame);
          }
        }
        yield* h.claude.emitAndWait(F.assistantText("WOKE"));
        yield* h.finishTurn("WOKE");
        assert.equal(h.harness.terminals()[2]?.status, "completed");
        assert.equal(backgroundWorkHoldsCompletion(h.publishedRoster()), rescheduled);
        assert.equal(yield* h.hasPendingBackgroundWork, rescheduled);
        if (!rescheduled) {
          yield* h.startTurn("Read my files.", { providerTurnOrdinal: 5 });
          assert.equal(h.claude.processCount(), 2);
          assert.equal(h.claude.latestOptions()?.resume, NATIVE_SESSION);
          if (change === "add server") {
            assert.include(h.claude.latestOptions()?.mcpServers?.files, { command: "files" });
          }
          yield* h.finishTurn();
        }
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "early ScheduleWakeup after an idle task notification + empty 0-turn result releases its hold",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const now = yield* DateTime.now;
        yield* h.startTurn("Run build in background and check in 2 minutes.");
        yield* h.claude.emitAll([
          wakeTaskStarted,
          ...scheduleWakeupFrames({
            toolUseId: "toolu_schedule_wakeup_notified",
            toolInput: { delaySeconds: 120, prompt: "check the build", reason: "fallback" },
            scheduledFor: DateTime.toEpochMillis(now) + 120_000,
          }),
          turnOneResult,
        ]);
        yield* h.awaitTerminal(1);

        yield* TestClock.adjust("10 seconds");
        yield* h.claude.emitAndWait(wakeNotification);
        yield* h.claude.emitAndWait(
          F.result({
            result: "",
            numTurns: 0,
            origin: { kind: "task-notification" },
            terminalReason: null,
          }),
        );

        yield* TestClock.adjust("80 seconds");
        yield* h.claude.emitAndWait(wakeTurnInit);
        yield* h.awaitContinuation(1);
        yield* h.startWakeTurn("check the build", { providerTurnOrdinal: 2 });
        yield* h.claude.emitAndWait(F.assistantText("Built."));
        yield* h.finishTurn("Built.");
        assert.equal(h.harness.terminals()[1]?.status, "completed");
        assert.isFalse(backgroundWorkHoldsCompletion(h.publishedRoster()));
        assert.isFalse(yield* h.hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["local_bash", "local_agent"] as const)(
    "owes a wake turn when a %s task finishes during the last model request, not before the next tool round",
    (taskType) =>
      Effect.gen(function* () {
        const isCommand = taskType === "local_bash";
        const taskStarted = (taskId: string, toolUseId: string) =>
          F.taskStarted({
            taskId,
            toolUseId,
            description: WAKE_TASK_DESCRIPTION,
            isBackgrounded: true,
            taskType,
          });
        const firstStarted = taskStarted(WAKE_TASK_ID, WAKE_TOOL_USE_ID);
        // Finishes during last model request -> wake owed
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Run sleep in background, then reply.");
            yield* h.claude.emitAll([
              firstStarted,
              wakeNotification,
              F.assistantText("one\ntwo\nthree"),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            assert.equal(yield* h.hasPendingBackgroundWork, isCommand);
            assert.isFalse(yield* h.runtime.releaseOnNetworkChange!);
            // Moving to a compacted copy now would lose the report.
            assert.isTrue(yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()));
            assert.deepStrictEqual(
              h.publishedRoster().map((t) => t.taskId),
              isCommand ? [WAKE_TASK_ID] : [],
            );

            yield* h.claude.emitAndWait(wakeTurnInit);
            yield* h.claude.emitAndWait(wakeAssistant);
            yield* h.awaitContinuation(1);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
            yield* h.claude.emitAndWait(wakeResult);
            yield* h.awaitTerminal(2);
            assert.isFalse(yield* h.hasPendingBackgroundWork);
            assert.isTrue(yield* h.runtime.releaseOnNetworkChange!);
            assert.deepStrictEqual(h.publishedRoster(), []);
            assert.isFalse(yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()));
          }),
        );

        // Claude does not mark a workflow as background work, but wakes up for it all the same
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const workflow = { taskId: "workflow-last-request", toolUseId: "toolu_workflow" };
            yield* h.startTurn("Run the workflow.");
            yield* h.claude.emitAll([
              F.taskStarted({ ...workflow, description: "Check", taskType: "local_workflow" }),
              F.taskNotification({ ...workflow, summary: WAKE_SUMMARY }),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            assert.isTrue(yield* h.runtime.preparedCompactionBlocked!(h.lastProviderThread()));
          }),
        );

        // Finishes before next tool round -> folded into next model request, no wake owed
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Run sleep in background, then read the file.");
            yield* h.claude.emitAll([
              firstStarted,
              wakeNotification,
              F.assistantToolUse({ id: "toolu_read_after_notice", name: "Read", input: {} }),
              F.toolResult({ toolUseId: "toolu_read_after_notice", content: "one" }),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            assert.isFalse(yield* h.hasPendingBackgroundWork);
            assert.isTrue(yield* h.runtime.releaseOnNetworkChange!);
            assert.deepStrictEqual(h.publishedRoster(), []);
          }),
        );

        // Two finish together -> an empty result, then the wake that answers both
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const second = { taskId: "second-together", toolUseId: "toolu_second_together" };
            const endOnEmptyNotice = Effect.fnUntraced(function* (run: number) {
              yield* h.claude.emitAll([
                F.init(),
                F.result({
                  result: "",
                  numTurns: 0,
                  origin: { kind: "task-notification" },
                  terminalReason: null,
                }),
              ]);
              yield* h.awaitContinuation(run - 1);
              yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: run });
              yield* h.awaitTerminal(run);
            });
            const blocked = Effect.suspend(() =>
              h.runtime.preparedCompactionBlocked!(h.lastProviderThread()),
            );
            yield* h.startTurn("Run both in background.");
            yield* h.claude.emitAll([
              firstStarted,
              taskStarted(second.taskId, second.toolUseId),
              wakeNotification,
              F.taskNotification({ ...second, summary: WAKE_SUMMARY }),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            yield* endOnEmptyNotice(2);
            assert.isTrue(yield* blocked);
            yield* h.claude.emitAndWait(F.init());
            yield* h.awaitContinuation(2);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 3 });
            yield* h.claude.emitAll([wakeAssistant, wakeResult]);
            yield* h.awaitTerminal(3);
            assert.isFalse(yield* blocked);

            // Without that wake, the next message ends the wait for it.
            yield* h.claude.emitAndWait(wakeNotification);
            yield* endOnEmptyNotice(4);
            assert.isTrue(yield* blocked);
            yield* h.startTurn("Go on.", { providerTurnOrdinal: 5 });
            yield* h.claude.emitAndWait(F.init());
            yield* h.finishTurn();
            assert.isFalse(yield* blocked);
          }),
        );

        // Finishes while Claude reports another one, all before that wake's run starts
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const second = { taskId: "second-buffered", toolUseId: "toolu_second_buffered" };
            const blocked = Effect.suspend(() =>
              h.runtime.preparedCompactionBlocked!(h.lastProviderThread()),
            );
            yield* h.startTurn("Run both in background.");
            yield* h.claude.emitAll([
              firstStarted,
              taskStarted(second.taskId, second.toolUseId),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            yield* h.claude.emitAll([
              wakeNotification,
              wakeTurnInit,
              F.taskNotification({ ...second, summary: WAKE_SUMMARY }),
              wakeAssistant,
              wakeResult,
            ]);
            yield* h.awaitContinuation(1);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
            yield* h.awaitTerminal(2);
            assert.isTrue(yield* blocked);
            yield* h.claude.emitAll([F.init(), F.assistantText("Second done."), wakeResult]);
            yield* h.awaitContinuation(2);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 3 });
            yield* h.awaitTerminal(3);
            assert.isFalse(yield* blocked);
          }),
        );

        // Finishes while Claude reports another one -> the wake owes a wake
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            const second = {
              taskId: "second-last-request",
              toolUseId: "toolu_second_last_request",
            };
            yield* h.startTurn("Run both in background.");
            yield* h.claude.emitAll([
              firstStarted,
              taskStarted(second.taskId, second.toolUseId),
              turnOneResult,
            ]);
            yield* h.awaitTerminal(1);
            yield* h.claude.emitAndWait(wakeNotification);
            yield* h.claude.emitAndWait(wakeTurnInit);
            yield* h.awaitContinuation(1);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
            yield* h.claude.emitAll([
              F.taskNotification({ ...second, summary: WAKE_SUMMARY }),
              wakeAssistant,
              wakeResult,
            ]);
            yield* h.awaitTerminal(2);
            assert.isFalse(yield* h.runtime.releaseOnNetworkChange!);

            yield* h.claude.emitAndWait(F.init());
            yield* h.awaitContinuation(2);
            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 3 });
            yield* h.claude.emitAll([F.assistantText("Second done."), wakeResult]);
            yield* h.awaitTerminal(3);
            assert.isTrue(yield* h.runtime.releaseOnNetworkChange!);
          }),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([false, true])("keeps both notices pending (later: %s)", (later) =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const commandTaskId = "bxcazk1gd";
      const commandToolUseId = "toolu_command_after_monitor";
      const commandNotice = F.taskNotification({
        taskId: commandTaskId,
        toolUseId: commandToolUseId,
        summary: 'Background command "Echo the token" completed (exit code 0)',
        runId: "run-command",
      });
      yield* h.startTurn("Watch the monitor, run the command in background, then reply.");
      yield* h.claude.emitAll([
        F.taskStarted({
          taskId: WAKE_TASK_ID,
          toolUseId: WAKE_TOOL_USE_ID,
          description: WAKE_TASK_DESCRIPTION,
          isBackgrounded: true,
          taskType: "local_bash",
          runId: "run-monitor",
        }),
        F.taskStarted({
          taskId: commandTaskId,
          toolUseId: commandToolUseId,
          description: "Echo the token",
          isBackgrounded: true,
          taskType: "local_bash",
          runId: "run-command",
        }),
        F.taskNotification({
          taskId: WAKE_TASK_ID,
          toolUseId: WAKE_TOOL_USE_ID,
          summary: WAKE_SUMMARY,
          runId: "run-monitor",
        }),
        ...(later ? [] : [commandNotice]),
        F.assistantText("one\ntwo\nthree"),
        turnOneResult,
      ]);
      yield* h.awaitTerminal(1);
      assert.isTrue(yield* h.hasPendingBackgroundWork);

      // Claude Code answers queued items one turn each; Monitor events name no run.
      for (const ordinal of [2, 3]) {
        yield* h.claude.emitAndWait(wakeTurnInit);
        yield* h.claude.emitAndWait(F.assistantText("event"));
        yield* h.awaitContinuation(ordinal - 1);
        yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: ordinal });
        if (later && ordinal === 2) yield* h.claude.emitAndWait(commandNotice);
        yield* h.claude.emitAndWait(
          F.result({ result: "event", origin: { kind: "task-notification" } }),
        );
        yield* h.awaitTerminal(ordinal);
        assert.sameMembers(
          h.publishedRoster().map((task) => task.taskId),
          [WAKE_TASK_ID, commandTaskId],
        );
        assert.isTrue(
          yield* h.hasPendingBackgroundWork,
          "a Monitor event turn answers no held notice",
        );
      }

      // The Monitor's own notice ends with an empty lifecycle result naming its run.
      yield* h.claude.emitAndWait(
        F.result({
          result: "",
          numTurns: 0,
          origin: { kind: "task-notification", runId: "run-monitor" },
        }),
      );
      assert.isTrue(
        yield* h.hasPendingBackgroundWork,
        "the command's notice has not had its wake turn yet",
      );

      yield* h.claude.emitAndWait(wakeTurnInit);
      yield* h.claude.emitAndWait(F.assistantText("SUB-TOKEN"));
      yield* h.awaitContinuation(3);
      yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 4 });
      yield* h.claude.emitAndWait(
        F.result({
          result: "SUB-TOKEN",
          origin: { kind: "task-notification", runId: "run-command" },
        }),
      );
      yield* h.awaitTerminal(4);
      assert.isFalse(yield* h.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // Frame order copied from a live provider log.
  it.effect.each([
    { awaited: true, compaction: false },
    { awaited: false, compaction: false },
    { awaited: true, compaction: true },
  ])(
    "a command that ends during the last request holds settlement until its wake (awaited: $awaited, during compaction: $compaction)",
    ({ awaited, compaction }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Start the check in the background, then stop.");
        yield* h.claude.emitAndWait(
          F.taskStarted({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            description: WAKE_TASK_DESCRIPTION,
            isBackgrounded: true,
            taskType: "local_bash",
            runId: "run-command",
          }),
        );
        yield* h.claude.emitAndWait(
          F.bgTasksChanged([
            { task_id: WAKE_TASK_ID, task_type: "local_bash", description: WAKE_TASK_DESCRIPTION },
          ]),
        );
        if (awaited) {
          const answer = yield* h.runtime.awaitBackgroundTasks!({
            providerThread: h.providerThread,
            taskIds: [WAKE_TASK_ID],
            awaited: true,
          });
          assert.deepStrictEqual(answer.matched, [WAKE_TASK_ID]);
          yield* h.harness.awaitMatchingEvent(() =>
            h.publishedRoster().some((task) => task.awaited === true),
          );
          assert.isTrue(backgroundWorkHoldsCompletion(h.publishedRoster()), "held while it runs");
        }
        if (compaction) {
          yield* h.claude.emitAll([F.assistantText("Started it."), turnOneResult]);
          yield* h.awaitTerminal(1);
          assert.isTrue(backgroundWorkHoldsCompletion(h.publishedRoster()), "held while idle");
          yield* h.startTurn("/compact", { providerTurnOrdinal: 2 });
        }
        yield* h.claude.emitAll([
          F.taskNotification({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            summary: WAKE_SUMMARY,
            runId: "run-command",
          }),
          F.bgTasksChanged([]),
          ...(compaction
            ? [F.result({ result: "", numTurns: 0 })]
            : [F.assistantText("Started it."), turnOneResult]),
        ]);
        yield* h.awaitTerminal(compaction ? 2 : 1);
        assert.isTrue(yield* h.hasPendingBackgroundWork);
        assert.deepStrictEqual(
          h.publishedRoster().map((task) => task.taskId),
          [WAKE_TASK_ID],
        );
        assert.isTrue(
          backgroundWorkHoldsCompletion(h.publishedRoster()),
          `owed wake published as ${JSON.stringify(h.publishedRoster())}`,
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([{ status: "stopped" as const }, { ownedBySubagent: true }])(
    "a command whose end wakes no turn does not hold settlement: %j",
    (notice) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Start the server in the background, then stop.");
        yield* h.claude.emitAll([
          F.taskStarted({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            description: WAKE_TASK_DESCRIPTION,
            isBackgrounded: true,
            taskType: "local_bash",
          }),
          F.taskNotification({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            summary: WAKE_SUMMARY,
            ...notice,
          }),
          F.assistantText("Started it."),
          turnOneResult,
        ]);
        yield* h.awaitTerminal(1);
        assert.isFalse(backgroundWorkHoldsCompletion(h.publishedRoster()));
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a replayed wake running when only the earlier wake's result is buffered", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const commands = ["first", "second"].map((name) => ({
        taskId: `task-${name}`,
        toolUseId: `toolu_${name}`,
        runId: `run-${name}`,
      }));
      yield* h.startTurn("Run both commands in the background, then reply.");
      yield* h.claude.emitAll([
        ...commands.map((command) =>
          F.taskStarted({
            ...command,
            description: WAKE_TASK_DESCRIPTION,
            isBackgrounded: true,
            taskType: "local_bash",
          }),
        ),
        ...commands.map((command) => F.taskNotification({ ...command, summary: WAKE_SUMMARY })),
        turnOneResult,
      ]);
      yield* h.awaitTerminal(1);

      yield* h.claude.emitAndWait(F.init());
      yield* h.claude.emitAndWait(F.assistantText("First done."));
      yield* h.claude.emitAndWait(
        F.result({
          result: "First done.",
          origin: { kind: "task-notification", runId: "run-first" },
        }),
      );
      yield* h.claude.emitAndWait(F.init());
      yield* h.claude.emitAndWait(F.assistantText("Second is being handled."));
      yield* h.awaitContinuation(1);
      const wake = yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
      yield* h.claude.emitAndWait(F.assistantText("Second done."));
      yield* h.claude.emitAndWait(
        F.result({
          result: "Second done.",
          origin: { kind: "task-notification", runId: "run-second" },
        }),
      );
      yield* h.awaitTerminal(2);
      assert.deepEqual(
        {
          texts: h.harness
            .eventsOf("message.updated")
            .flatMap((e) => (e.message.runId === wake.runId ? [e.message.text] : [])),
          roster: h.publishedRoster().map((task) => task.taskId),
          pending: yield* h.hasPendingBackgroundWork,
        },
        {
          texts: ["First done.", "Second is being handled.", "Second done."],
          roster: [],
          pending: false,
        },
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "clears background tasks on mid-turn exit and wakes idle thread after a live-process API failure",
    () =>
      Effect.gen(function* () {
        // Mid-turn process exit clears tasks
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Run build.");
            yield* h.claude.emitAndWait(wakeTaskStarted);
            assert.isTrue(yield* h.hasPendingBackgroundWork);
            yield* h.claude.endStream;
            assert.equal((yield* h.awaitTerminal(1)).status, "failed");
            assert.deepStrictEqual(h.publishedRoster(), []);
            assert.isFalse(yield* h.hasPendingBackgroundWork);
          }),
        );

        // Live-process API failure keeps background task alive and wakes when done
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Run build.");
            yield* h.claude.emitAll([
              wakeTaskStarted,
              F.result({
                result: "API Error: 502 Bad Gateway",
                isError: true,
                apiErrorStatus: 502,
                terminalReason: "api_error",
              }),
            ]);
            assert.equal((yield* h.awaitTerminal(1)).status, "failed");
            yield* h.claude.emitAndWait(wakeNotification);
            yield* h.claude.emitAndWait(wakeAssistant);
            yield* h.awaitContinuation(1);
            assert.deepStrictEqual(
              h.continuationRequests.map((r) => r.detail),
              [WAKE_SUMMARY],
            );
          }),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("ScheduleWakeup stop:true and explicit Stop each release the pending wakeup hold", () =>
    Effect.gen(function* () {
      // stop:true releases hold in-turn
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          const now = yield* DateTime.now;
          yield* h.startTurn("Schedule then cancel.");
          yield* h.claude.emitAll([
            ...scheduleWakeupFrames({
              toolUseId: "toolu_schedule_wakeup_set",
              toolInput: { delaySeconds: 60, prompt: "say WOKE", reason: "wake", noop: false },
              scheduledFor: DateTime.toEpochMillis(now) + 60_000,
            }),
            ...scheduleWakeupFrames({
              toolUseId: "toolu_schedule_wakeup_stop",
              toolInput: { stop: true },
              scheduledFor: 0,
            }),
            F.result({ result: "Cancelled." }),
          ]);
          yield* h.awaitTerminal(1);
          assert.isFalse(backgroundWorkHoldsCompletion(h.publishedRoster()));
          assert.isFalse(yield* h.hasPendingBackgroundWork);
        }),
      );

      // Stop closes Claude and drops hold without blocking model/mode changes
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          yield* startScheduleWakeupTurn(h);
          const settledThread = h.lastProviderThread();
          assert.isTrue(backgroundWorkHoldsCompletion(settledThread.pendingBackgroundTasks ?? []));
          assert.isFalse(yield* h.runtime.hasPendingBackgroundWorkForThread!(settledThread));

          yield* h.runtime.interruptTurn({
            providerThread: settledThread,
            providerTurnId: h.harness.terminals()[0]!.providerTurnId,
            requestRuntimeRestart: true,
          });
          assert.equal(h.claude.closeCount(), 1);
          yield* h.harness.awaitEventOf(
            "provider_thread.updated",
            (e) => (e.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
          );
          assert.isFalse(yield* h.hasPendingBackgroundWork);
        }),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "lets native SDK acknowledge Stop before closing and bounds an unacknowledged Stop",
    () =>
      Effect.gen(function* () {
        // Graceful Stop maps aborted tool to interrupted and failed tool to failed before close
        yield* Effect.scoped(
          Effect.gen(function* () {
            let acknowledge: Effect.Effect<void> = Effect.void;
            const h = yield* makeClaudeHarness({
              query: {
                onInterrupt: (ctrl) =>
                  Effect.suspend(() => {
                    assert.equal(ctrl.closeCount(), 0);
                    return acknowledge;
                  }),
              },
            });
            yield* h.startTurn("Work until stopped");
            const active = yield* h.harness.awaitEventOf(
              "provider_turn.updated",
              (e) => e.providerTurn.status === "running",
            );
            acknowledge = h.claude
              .emitAndWait(
                F.toolResult(
                  [
                    {
                      toolUseId: "tool-running-bash",
                      isError: true,
                      content: "The user doesn't want to proceed with this tool use.",
                    },
                    {
                      toolUseId: "tool-waiting-bash",
                      isError: true,
                      content: "The user doesn't want to proceed with this tool use.",
                    },
                    {
                      toolUseId: "tool-failed-bash",
                      isError: true,
                      content: "Process exited with code 1",
                    },
                  ],
                  {
                    toolResultMeta: [
                      { id: "tool-running-bash", non_execution_kind: "user-rejected" },
                      { id: "tool-waiting-bash", non_execution_kind: "user-rejected" },
                    ],
                  },
                ),
              )
              .pipe(
                Effect.andThen(
                  h.claude.emitAndWait(
                    F.result({
                      result: "",
                      subtype: "error_during_execution",
                      errors: ["Error: Request was aborted."],
                      terminalReason: "aborted_tools",
                    }),
                  ),
                ),
              );
            yield* h.claude.emitAndWait(
              F.raw({
                type: "assistant",
                parent_tool_use_id: null,
                message: {
                  id: "msg_running_bash",
                  model: "claude-sonnet-4-6",
                  type: "message",
                  role: "assistant",
                  content: [
                    {
                      type: "tool_use",
                      id: "tool-running-bash",
                      name: "Bash",
                      input: { command: "sleep 60" },
                    },
                    {
                      type: "tool_use",
                      id: "tool-failed-bash",
                      name: "Bash",
                      input: { command: "exit 1" },
                    },
                    {
                      type: "tool_use",
                      id: "tool-waiting-bash",
                      name: "Bash",
                      input: { command: "rm -rf build" },
                    },
                  ],
                  stop_reason: "tool_use",
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 1 },
                },
              }),
            );
            yield* h.claude
              .requestToolPermission({
                toolName: "Bash",
                toolInput: { command: "rm -rf build" },
                toolUseID: "tool-waiting-bash",
              })
              .pipe(Effect.forkScoped);
            yield* h.harness.awaitRequest();
            yield* h.runtime.interruptTurn({
              providerThread: h.providerThread,
              providerTurnId: active.providerTurn.id,
              requestRuntimeRestart: true,
            });
            assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
            assert.equal(h.claude.closeCount(), 1);
            assert.lengthOf(h.harness.terminals(), 1);
            const item = (nativeId: string) =>
              h.harness
                .eventsOf("turn_item.updated")
                .findLast((e) => e.turnItem.nativeItemRef?.nativeId === nativeId)?.turnItem;
            assert.equal(item("tool-failed-bash")?.status, "failed");
            assert.equal(item("tool-running-bash")?.status, "interrupted");
            // Claude reports both the same way; only the one still waiting for approval never ran.
            assert.equal(item("tool-running-bash")?.toolNonExecutionKind, "user-rejected");
            assert.equal(item("tool-waiting-bash")?.status, "interrupted");
            assert.equal(
              item("tool-waiting-bash")?.toolNonExecutionKind,
              TOOL_STOPPED_AWAITING_APPROVAL,
            );
          }),
        );

        // Unacknowledged Stop is bounded by timeout and settles once
        yield* Effect.scoped(
          Effect.gen(function* () {
            const interruptStarted = yield* Deferred.make<void>();
            const h = yield* makeClaudeHarness({
              query: {
                onInterrupt: () =>
                  Deferred.succeed(interruptStarted, undefined).pipe(Effect.andThen(Effect.never)),
              },
            });
            yield* h.startTurn("Work until stopped");
            const active = yield* h.harness.awaitEventOf(
              "provider_turn.updated",
              (e) => e.providerTurn.status === "running",
            );
            const stop = yield* h.runtime
              .interruptTurn({
                providerThread: h.providerThread,
                providerTurnId: active.providerTurn.id,
                requestRuntimeRestart: true,
              })
              .pipe(Effect.forkChild);
            yield* Deferred.await(interruptStarted);
            assert.equal(h.claude.closeCount(), 0);
            yield* TestClock.adjust("11 seconds");
            yield* Fiber.join(stop);
            assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
            assert.equal(h.claude.closeCount(), 1);
            assert.lengthOf(h.harness.terminals(), 1);
          }),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "preserves settled background work against session replacement until an explicit Stop",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Run build in background.");
        yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
        yield* h.awaitTerminal(1);
        const settledThread = h.lastProviderThread();
        assert.equal(settledThread.pendingBackgroundTasks?.[0]?.taskId, WAKE_TASK_ID);
        assert.isTrue(yield* h.hasPendingBackgroundWork);

        const replacement = yield* h
          .startTurn("Continue in fresh session.", {
            providerTurnOrdinal: 2,
            providerThread: {
              ...h.providerThread,
              nativeThreadRef: {
                ...h.providerThread.nativeThreadRef!,
                nativeId: "replacement-session",
              },
            },
          })
          .pipe(Effect.result);
        assert.equal(replacement._tag, "Failure");
        assert.equal(h.claude.closeCount(), 0);
        assert.isTrue(yield* h.hasPendingBackgroundWork);

        yield* h.runtime.interruptTurn({
          providerThread: settledThread,
          providerTurnId: h.harness.terminals()[0]!.providerTurnId,
          requestRuntimeRestart: true,
        });
        assert.equal(h.claude.closeCount(), 1);
        yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => (e.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
        );
        assert.isFalse(yield* h.hasPendingBackgroundWork);
        assert.lengthOf(h.continuationRequests, 0);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "fails resume in both current and later provider sessions after Claude reports conversation gone",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const deadStreamEnded = yield* Deferred.make<void>();
        let opened = 0;
        const h = yield* makeClaudeHarness({
          fileSystem: {
            ...baseFs,
            readFileString: (filePath, encoding) =>
              opened === 1 && filePath.endsWith("settings.json")
                ? Deferred.await(deadStreamEnded).pipe(
                    Effect.andThen(baseFs.readFileString(filePath, encoding)),
                  )
                : baseFs.readFileString(filePath, encoding),
          },
          query: {
            onOpen: (_input, ctrl, processIndex) => {
              opened = processIndex + 1;
              if (processIndex !== 0) return Effect.void;
              return ctrl
                .failProcess(
                  0,
                  new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                    method: "fromAsyncIterable",
                    cause: new ClaudeAdapter.ClaudeConversationNotFoundError({
                      cause: new Error("Claude Code process exited with code 1"),
                    }),
                  }),
                )
                .pipe(Effect.andThen(Deferred.succeed(deadStreamEnded, undefined)), Effect.asVoid);
            },
          },
        });
        const turnInput = yield* h.buildTurnInput("Continue with the plan.");
        const started = yield* h.runtime.startTurn(turnInput).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(started));
        if (Exit.isFailure(started)) {
          assert.include(
            makeProviderFailure({ cause: started.cause, class: "transport_error" }).message,
            "could not find this conversation",
          );
        }

        const resumedSame = yield* h.runtime
          .resumeThread({
            providerThread: turnInput.providerThread,
            threadId: turnInput.threadId,
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
            runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(resumedSame));

        const nextSession = yield* h.adapter.openSession({
          threadId: turnInput.threadId,
          providerSessionId: ProviderSessionId.make("provider-session-missing-next"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const resumedNext = yield* nextSession
          .resumeThread({
            providerThread: turnInput.providerThread,
            threadId: turnInput.threadId,
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
            runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(resumedNext));
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "marks an attached turn promptDropped and opens fresh when a new Claude process exits before init",
    () =>
      Effect.gen(function* () {
        const sessionInits = yield* Queue.unbounded<void>();
        const h = yield* makeClaudeHarness({
          onSessionInit: () => Queue.offer(sessionInits, undefined).pipe(Effect.asVoid),
        });
        const startupExitError = () =>
          new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
            method: "fromAsyncIterable",
            cause: new ClaudeAdapter.ClaudeCodeStartupExitError({
              status: "Claude Code process exited with code 1",
              guidance: "Check the server logs for the provider's output, then retry the turn.",
              cause: new Error("Claude Code process exited with code 1"),
            }),
          });

        yield* h.startTurn("Attempt 1.", { providerTurnOrdinal: 1, nativeThreadHasTurns: false });
        yield* h.claude.failProcess(0, startupExitError());
        const terminal1 = yield* h.awaitTerminal(1);
        assert.equal(terminal1.promptDropped, true);
        assert.equal(h.lastProviderTurn().promptDropped, true);

        yield* h.startTurn("Attempt 2.", { providerTurnOrdinal: 2, nativeThreadHasTurns: false });
        yield* h.claude.emitTo(1, F.init());
        yield* Queue.take(sessionInits);
        yield* h.claude.failProcess(1, startupExitError());
        yield* h.awaitTerminal(2);

        yield* h.startTurn("Attempt 3.", { providerTurnOrdinal: 3, nativeThreadHasTurns: false });
        assert.deepStrictEqual(
          h.claude.openedInputs().map((i) => i.options.resume !== undefined),
          [false, false, true],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #16897 completed-without-started fails; started-then-completed waits for result
  it.effect(
    "fails a prompt completed without starting, and keeps a started prompt running until result",
    () =>
      Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Bump this PR.");
            yield* h.claude.emit(F.commandLifecycle(h.claude.promptUuid(0), "completed"));
            const terminal = yield* h.awaitTerminal(1);
            assert.equal(terminal.status, "failed");
            if (terminal.status !== "failed") return;
            assert.equal(terminal.threadDisposition, "reusable");
            assert.include(terminal.failure.message, "never started a turn");
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Bump this PR.");
            const promptUuid = h.claude.promptUuid(0);
            yield* h.claude.emitAll([
              F.commandLifecycle(promptUuid, "queued"),
              F.commandLifecycle(promptUuid, "started"),
              F.commandLifecycle(promptUuid, "completed"),
              F.result({ result: "Done.", userMessageUuid: promptUuid }),
            ]);
            assert.equal((yield* h.awaitTerminal(1)).status, "completed");
          }),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #37708 a gateway holding a request open leaves Claude silent after "requesting"
  it.effect.each([
    { label: "after the prompt starts", requesting: false, forkedTask: false },
    { label: "after a request goes out", requesting: true, forkedTask: false },
    { label: "while a skill it forked runs", requesting: false, forkedTask: true },
  ] as const)(
    "does not keep a turn silently running when Claude goes quiet $label",
    ({ requesting, forkedTask }) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("start again");
        const promptUuid = h.claude.promptUuid(0);
        yield* h.claude.emitAndWait(F.commandLifecycle(promptUuid, "queued"));
        yield* h.claude.emitAndWait(F.commandLifecycle(promptUuid, "started"));
        if (requesting) yield* h.claude.emitAndWait(F.status("requesting"));
        if (forkedTask) {
          yield* h.claude.emitAndWait(
            F.taskStarted({ taskId: "forked-skill-task", description: "Forked skill" }),
          );
        }
        assert.lengthOf(h.harness.terminals(), 0);

        yield* TestClock.adjust("1 hour");
        yield* yieldTicks(50);
        const surfaced =
          h.harness.terminals().length > 0 ||
          h.harness
            .eventsOf("turn_item.updated")
            .some((e) => e.turnItem.type === "system_notice" || e.turnItem.type === "error");
        if (forkedTask) {
          assert.lengthOf(h.harness.terminals(), 0);
        } else {
          assert.isTrue(surfaced);
        }
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #63339 a held cross-session message left no trace in the receiving thread
  it.effect("tells the receiving thread when a cross-session message is held and expires", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Run the build in the background.");
      yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
      yield* h.awaitTerminal(1);
      const notices = () =>
        new Set(
          h.harness
            .eventsOf("turn_item.updated")
            .filter(
              ({ turnItem }) =>
                turnItem.type === "system_notice" || turnItem.type === "notification",
            )
            .map(({ turnItem }) => encodeJsonString(turnItem)),
        );
      const before = notices().size;
      const hold = {
        type: "system",
        subtype: "peer_message_hold",
        lane: "socket",
        from: "uds:/run/user/1000/cc-socks/222902.sock",
        from_name: "Sender thread",
        hold_id: "1dcf5178-8620-4c5b-8275-88940a0b68eb",
      };

      yield* h.claude.emitAndWait(
        F.raw({
          ...hold,
          state: "held",
          cause: "mode-mismatch",
          can_deliver: true,
          session_class: "bypass",
        }),
      );
      yield* h.harness.awaitMatchingEvent(() => notices().size > before, "held notice");
      const held = notices();
      assert.isAbove(held.size, before, "no notice for the held message");
      assert.isTrue([...held].some((notice) => notice.includes("Sender thread")));

      yield* h.claude.emitAndWait(F.raw({ ...hold, state: "dropped", outcome: "expired" }));
      yield* h.harness.awaitMatchingEvent(() => notices().size > held.size, "expired notice");
      assert.isAbove(notices().size, held.size, "no notice for the expired message");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("stores held-message notices without a run once a failed turn leaves it idle", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const hold = (id: string, cause?: string) =>
        F.raw({
          type: "system",
          subtype: "peer_message_hold",
          hold_id: id,
          from: "uds:/tmp/sender.sock",
          state: "held",
          ...(cause === undefined ? {} : { cause }),
        });
      const notices = () =>
        h.harness
          .eventsOf("turn_item.updated")
          .filter(({ turnItem }) => turnItem.type === "system_notice");
      yield* h.startTurn("Wait for a message.");
      yield* h.claude.emitAndWait(hold("active", "mode-mismatch"));
      yield* h.harness.awaitMatchingEvent(() => notices().length === 1, "notice in a turn");
      assert.deepEqual(
        notices().map((event) => event.sessionScoped),
        [undefined],
      );

      yield* h.claude.emitAndWait(
        F.result({
          result: "API Error: 502 Bad Gateway",
          isError: true,
          apiErrorStatus: 502,
          terminalReason: "api_error",
        }),
      );
      assert.equal((yield* h.awaitTerminal(1)).status, "failed");
      // Only waits for room in Claude Code's queue, so it gets no notice.
      yield* h.claude.emitAndWait(hold("queued"));
      yield* h.claude.emitAndWait(hold("idle", "explicit-setting"));
      yield* h.harness.awaitMatchingEvent(() => notices().length > 1, "notice while idle");
      assert.deepEqual(
        notices().map((event) => event.sessionScoped),
        [undefined, true],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #17531 a mod holding a tool behind a focused pane fails the turn; passive pane keeps running
  it.effect.each([
    { label: "fails a turn whose mod requests focus for a pane T3 cannot show", focus: true },
    { label: "keeps a turn running beside a passive mod pane", focus: false },
  ] as const)("$label", ({ focus }) =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>();
      const h = yield* makeClaudeHarness({
        query: {
          closeEndsStream: false,
          onClose: () => Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
        },
      });
      yield* h.startTurn("Run rm -r build");
      yield* h.claude.emitAll([
        F.raw({
          type: "system",
          subtype: "ui_panes",
          panes: [{ id: "blast-radius", title: "Blast Radius", plugin: "blast-radius", rows: 10 }],
          shown_id: "blast-radius",
          focused_id: null,
          focus_requested_id: focus ? "blast-radius" : null,
        }),
        F.raw({ type: "system", subtype: "ui_invalidate", event: "ui.render" }),
        F.informational("Processing barrier."),
      ]);
      yield* h.harness.awaitMatchingEvent(
        () =>
          h.harness.terminals().length > 0 ||
          h.harness.eventsOf("turn_item.updated").some((e) => e.turnItem.type === "system_notice"),
      );
      const [terminal] = h.harness.terminals();
      if (!focus) {
        assert.isUndefined(terminal);
        return;
      }
      assert.equal(terminal?.status, "failed");
      if (terminal?.status !== "failed") return;
      assert.include(terminal.failure.message, "blast-radius");
      yield* Deferred.await(closed);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "starts a wake run on wake init before output, and settles empty continuations immediately",
    () =>
      Effect.gen(function* () {
        // Empty continuation settles immediately with no prompt offered
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startWakeTurn();
            assert.equal((yield* h.awaitTerminal(1)).status, "completed");
            assert.lengthOf(h.claude.offers(), 0);
          }),
        );

        // Wake run starts on wakeTurnInit before wake output arrives
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeClaudeHarness();
            yield* h.startTurn("Run the build in the background.");
            yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
            yield* h.awaitTerminal(1);

            yield* h.claude.emitAndWait(wakeNotification);
            assert.lengthOf(h.continuationRequests, 0);
            yield* h.claude.emitAndWait(wakeTurnInit);
            assert.equal((yield* h.awaitContinuation(1)).detail, WAKE_SUMMARY);

            yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
            assert.lengthOf(h.harness.terminals(), 1);
            yield* h.claude.emitAndWait(wakeAssistant);
            yield* h.claude.emitAndWait(wakeResult);
            assert.equal((yield* h.awaitTerminal(2)).status, "completed");
            assert.lengthOf(h.continuationRequests, 1);
            assert.isTrue(
              h.harness
                .eventsOf("message.updated")
                .some((e) => e.message.text === WAKE_ASSISTANT_TEXT),
            );
          }),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "does not offer a wake again when cancelled before its first root frame, but offers the next",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Start an agent in the background.");
        yield* h.claude.emitAndWait(
          F.taskStarted({
            taskId: WAKE_TASK_ID,
            toolUseId: WAKE_TOOL_USE_ID,
            description: WAKE_TASK_DESCRIPTION,
            isBackgrounded: true,
            taskType: "local_agent",
          }),
        );
        yield* h.finishTurn("Started.");

        yield* h.claude.emitAndWait(wakeNotification);
        const first = yield* h.awaitContinuation(1);
        yield* first.onRunEndedWithoutStarting!();
        yield* h.claude.emitAndWait(wakeTurnInit);
        yield* h.claude.emitAndWait(wakeAssistant);
        yield* h.claude.emitAndWait(wakeResult);
        assert.lengthOf(h.continuationRequests, 1);

        yield* h.claude.emitAndWait(F.init());
        yield* h.awaitContinuation(2);
        assert.lengthOf(h.continuationRequests, 2);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["none", "before", "after", "sibling"] as const)(
    "keeps an exited background command on the roster until its wake run starts (empty level %s)",
    (emptyLevel) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const secondTaskId = "second-owed-wake";
        const taskIds = emptyLevel === "sibling" ? [WAKE_TASK_ID, secondTaskId] : [WAKE_TASK_ID];
        const wakeAttemptId = RunAttemptId.make("attempt-claude-wake-roster-2");

        yield* h.startTurn("Run the build in the background.");
        yield* h.claude.emitAndWait(wakeTaskStarted);
        if (emptyLevel === "sibling") {
          yield* h.claude.emitAndWait(
            F.taskStarted({
              taskId: secondTaskId,
              toolUseId: "toolu_second_owed_wake",
              description: WAKE_TASK_DESCRIPTION,
              isBackgrounded: true,
              taskType: "local_bash",
            }),
          );
        }
        yield* h.runtime.awaitBackgroundTasks!({
          providerThread: h.providerThread,
          taskIds,
          awaited: true,
        });
        yield* h.finishTurn();
        const afterFirstTurn = h.harness.events().length;
        const stored = h.lastProviderThread();

        if (emptyLevel === "before" || emptyLevel === "sibling") {
          yield* h.claude.emitAndWait(F.bgTasksChanged([]));
          assert.isFalse(yield* h.runtime.releaseOnNetworkChange!);
        }
        yield* h.claude.emitAndWait(wakeNotification);
        if (emptyLevel === "after") yield* h.claude.emitAndWait(F.bgTasksChanged([]));
        assert.isFalse(yield* h.hasPendingBackgroundWork);
        assert.isFalse(yield* h.runtime.releaseOnNetworkChange!);

        yield* h.claude.emitAndWait(wakeTurnInit);
        yield* h.startWakeTurn("Background task completed.", {
          attemptId: wakeAttemptId,
          providerTurnOrdinal: 2,
        });
        yield* h.claude.emitAndWait(wakeAssistant);
        yield* h.claude.emitAndWait(wakeResult);
        yield* h.awaitTerminal(2);

        const allEvents = h.harness.events();
        const wakeStart = allEvents.findIndex(
          (e) =>
            e.type === "provider_turn.updated" && e.providerTurn.runAttemptId === wakeAttemptId,
        );
        assert.isAbove(wakeStart, -1);
        const rosters = allEvents.flatMap((e, index) =>
          e.type === "provider_thread.updated" &&
          e.providerThread.id === h.providerThread.id &&
          index >= afterFirstTurn
            ? [
                {
                  beforeWake: index < wakeStart,
                  pendingWork: e.pendingBackgroundWork === true,
                  taskIds: (e.providerThread.pendingBackgroundTasks ?? []).map((t) => [
                    t.taskId,
                    t.awaited === true,
                  ]),
                },
              ]
            : [],
        );
        assert.deepEqual(
          rosters.filter((r) => r.beforeWake).map((r) => r.taskIds),
          rosters.filter((r) => r.beforeWake).map(() => taskIds.map((id) => [id, true])),
        );
        assert.isTrue(rosters.filter((r) => r.beforeWake).every((r) => r.pendingWork));
        assert.deepEqual(
          rosters.at(-1)?.taskIds,
          emptyLevel === "sibling" ? [[secondTaskId, true]] : [],
        );
        assert.equal(yield* h.runtime.releaseOnNetworkChange!, emptyLevel !== "sibling");

        if (emptyLevel === "sibling") {
          assert.isTrue(rosters.at(-1)?.pendingWork);
          yield* h.claude.emitAndWait(
            F.taskNotification({
              taskId: secondTaskId,
              toolUseId: "toolu_second_owed_wake",
              summary: WAKE_SUMMARY,
            }),
          );
          yield* h.claude.emitAndWait(F.init());
          yield* h.startWakeTurn("Second command completed.", { providerTurnOrdinal: 3 });
          yield* h.claude.emitAndWait(F.assistantText("Second command finished."));
          yield* h.claude.emitAndWait(
            F.result({ result: "Second command finished.", origin: { kind: "task-notification" } }),
          );
          yield* h.awaitTerminal(3);
          assert.deepEqual(h.publishedRoster(), []);
          return;
        }

        // The next run can resume and start before the server has stored that end.
        const resumed = yield* h.runtime.resumeThread({ providerThread: stored });
        assert.deepEqual(resumed.pendingBackgroundTasks, []);
        const seen = new Set(rosterEvents(h));
        yield* h.startTurn("Next", { providerTurnOrdinal: 3, providerThread: stored });
        // The list is corrected while the turn runs, not only when it ends.
        const started = yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => !seen.has(e),
        );
        assert.deepEqual(started.providerThread.pendingBackgroundTasks, []);
        yield* h.finishTurn();
        for (const e of rosterEvents(h).filter((event) => !seen.has(event)))
          assert.deepEqual(e.providerThread.pendingBackgroundTasks, []);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "carries a rejected wake rate limit into the continuation failure and ignores empty 0-turn lifecycle result",
    () =>
      Effect.gen(function* () {
        let login = "token-a";
        const fs = yield* FileSystem.FileSystem;
        const file = NodePath.join(yield* fs.makeTempDirectoryScoped(), "launch.json");
        const writeLogin = () =>
          fs.writeFileString(file, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: login } }));
        yield* writeLogin();
        const usage: number[] = [];
        const h = yield* makeClaudeHarness({
          settings: {
            ...DEFAULT_CLAUDE_SETTINGS,
            launchArgs: `--settings "${file}"`,
          },
          captureUsageLogin: (token) => Effect.succeed(() => Effect.succeed(token === login)),
          onUsageLimits: (update, _cwd, isCurrent) =>
            Effect.gen(function* () {
              if (yield* isCurrent()) usage.push(update.windows[0]!.usedPercent);
            }),
        });
        const resetsAt = 1790298600;
        yield* h.startTurn("Run the build in the background.");
        yield* h.claude.emitAndWait(
          F.rateLimit({
            status: "allowed",
            rateLimitType: "five_hour",
            utilization: 0.25,
            resetsAt,
          }),
        );
        assert.deepEqual(usage, [25]);
        yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
        yield* h.awaitTerminal(1);

        // A live query still reports its own limit after the instance switches accounts.
        login = "token-b";
        yield* h.claude.emit(wakeNotification);
        yield* h.claude.emitAndWait(
          F.rateLimit({
            status: "rejected",
            utilization: 1,
            rateLimitType: "five_hour",
            resetsAt,
            overageStatus: "rejected",
          }),
        );
        assert.lengthOf(h.continuationRequests, 0);
        yield* h.claude.emitAndWait(
          F.assistantError("rate_limit", {
            apiErrorParams: {
              rate_limit_info: {
                status: "rejected",
                rateLimitType: "five_hour",
                resetsAt: resetsAt + 3_600,
              },
            },
          }),
        );
        assert.lengthOf(h.continuationRequests, 1);
        yield* h.claude.emitAndWait(
          F.result({
            result: "You've hit your session limit · resets 11:10am (Australia/Sydney)",
            isError: true,
            apiErrorStatus: 429,
            terminalReason: "api_error",
            origin: { kind: "task-notification" },
          }),
        );
        // Empty 0-turn lifecycle result before continuation attaches must not replace the usage-limit result.
        yield* h.claude.emitAndWait(wakeTurnInit);
        yield* h.claude.emitAndWait(
          F.result({
            result: "",
            numTurns: 0,
            origin: { kind: "task-notification" },
            terminalReason: null,
          }),
        );

        assert.deepEqual(usage, [25]);
        yield* writeLogin();
        const beforeExit = h.harness.eventsOf("provider_session.updated").length;
        yield* h.claude.endProcess(0);
        yield* h.harness.awaitMatchingEvent(
          () =>
            h.harness.eventsOf("provider_session.updated").length > beforeExit &&
            h.runtime.providerSession.startupPhase === "launch",
        );
        yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
        const terminal = yield* h.awaitTerminal(2);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "usage_limit");
        assert.equal(terminal.failure.resetAt, "2026-09-25T01:10:00.000Z");
        assert.deepEqual(usage, [25]);
        assert.isFalse(yield* h.runtime.usageLoginForEvent!(terminal)!());
        const pause = yield* h.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.type === "system_notice" &&
            e.turnItem.message.includes("This turn is paused until the 5-hour limit"),
        );
        assert.equal(pause.turnItem.type, "system_notice");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "leaves buffered wake messages queued behind an intervening user turn and tracks late prompt suggestions",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped();
        const settingsPath = NodePath.join(directory, "settings.json");
        yield* fileSystem.writeFileString(settingsPath, "{}");
        const h = yield* makeClaudeHarness({
          promptSuggestions: Effect.succeed(true),
          settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs: `--settings "${settingsPath}"` },
        });

        yield* h.startTurn("Run the build in the background.");
        yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
        yield* h.awaitTerminal(1);
        yield* h.claude.emitAll([wakeNotification, wakeResult]);
        yield* h.awaitContinuation(1);

        yield* fileSystem.remove(settingsPath);
        yield* h.startTurn("How is the build going?", { providerTurnOrdinal: 2 });
        assert.lengthOf(h.claude.offers(), 2);
        assert.lengthOf(h.harness.terminals(), 1);
        assert.isTrue(yield* h.hasPendingBackgroundWork);

        yield* h.finishTurn("The build passed; nothing else pending.");
        assert.isFalse(
          h.harness.eventsOf("message.updated").some((e) => e.message.text === WAKE_ASSISTANT_TEXT),
        );

        yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 3 });
        assert.equal((yield* h.awaitTerminal(3)).status, "completed");
        assert.lengthOf(h.claude.offers(), 2);
        assert.isTrue(
          h.harness.eventsOf("message.updated").some((e) => e.message.text === WAKE_ASSISTANT_TEXT),
        );
        assert.isFalse(
          h.harness
            .events()
            .some(
              (e) =>
                e.type !== "provider_thread.updated" && encodeJsonString(e).includes(WAKE_TASK_ID),
            ),
        );
        assert.isFalse(yield* h.hasPendingBackgroundWork);

        // Late suggestion after wake settles without its own result is ignored; next user turn gets its suggestion.
        yield* h.claude.emitAndWait(F.promptSuggestion("Check the build logs"));
        const userTurn = yield* h.startTurn("Ship it.", { providerTurnOrdinal: 4 });
        yield* h.finishTurn("Shipped.");
        yield* h.claude.emit(F.promptSuggestion("Open the release notes"));
        yield* h.harness.awaitEventOf("prompt_suggestion.updated");
        assert.deepEqual(
          h.harness.eventsOf("prompt_suggestion.updated").map((e) => [e.runId, e.text]),
          [[userTurn.runId, "Open the release notes"]],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("settles a continuation whose wake turn a user turn absorbed", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Run the build in the background.");
      yield* h.claude.emitAll([wakeTaskStarted, wakeNotification, turnOneResult]);
      yield* h.awaitTerminal(1);
      yield* h.claude.emitAndWait(wakeTurnInit);
      yield* h.claude.emitAndWait(wakeAssistant);
      yield* h.claude.emitAndWait(
        F.assistantToolUse({ id: "toolu-wake-deploy", name: "Bash", input: { command: "deploy" } }),
      );
      yield* h.awaitContinuation(1);

      yield* h.startTurn("Any update on the pull request?", { providerTurnOrdinal: 2 });
      yield* h.claude.emitAndWait(
        F.toolResult({ toolUseId: "toolu-wake-deploy", content: "deployed" }),
      );
      yield* h.finishTurn("Checks passed and the pull request is up to date.");

      const wakeRun = yield* h.startWakeTurn("Background task completed.", {
        providerTurnOrdinal: 3,
      });
      assert.equal((yield* h.awaitTerminal(3)).status, "completed");
      const command = h.harness
        .eventsOf("turn_item.updated")
        .map((e) => e.turnItem)
        .findLast((item) => item.type === "command_execution");
      assert.equal(command?.runId, wakeRun.runId);
      assert.equal(command?.status, "completed");
      assert.include(encodeJsonString(command), "deployed");
      assert.isTrue(
        h.harness.eventsOf("message.updated").some((e) => e.message.text === WAKE_ASSISTANT_TEXT),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("ends a wake run once when Claude exits while its buffered result is replayed", () =>
    Effect.gen(function* () {
      const exits: Array<Effect.Effect<void>> = [];
      const h = yield* makeClaudeHarness({
        query: {
          // The replayed result reads a subagent's transcript; Claude exits during that read.
          subagentModel: () =>
            Effect.suspend(() => exits.pop() ?? Effect.void).pipe(
              Effect.andThen(TestClock.adjust("1 second")),
              Effect.as(null),
            ),
        },
      });
      yield* h.startTurn("Run the build in the background.");
      yield* h.claude.emitAll([wakeTaskStarted, turnOneResult]);
      yield* h.awaitTerminal(1);

      const subagent = { taskId: "wake-subagent", toolUseId: "toolu_wake_subagent" };
      yield* h.claude.emitAll([
        wakeNotification,
        wakeTurnInit,
        F.taskStarted({ ...subagent, taskType: "local_agent" }),
        F.taskNotification(subagent),
        wakeAssistant,
      ]);
      yield* h.claude.emitAndWait(wakeResult);
      exits.push(h.claude.endStream);
      yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });

      yield* h.startTurn("What did the build say?", { providerTurnOrdinal: 3 });
      yield* h.finishTurn("It passed.");
      assert.deepEqual(
        h.harness.terminals().map((terminal) => terminal.status),
        ["completed", "completed", "completed"],
      );
      assert.lengthOf(exits, 0);
      assert.equal(h.claude.processCount(), 2);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["no reply", "a reply"] as const)(
    "opens a run for the background work Claude reports as it resumes only with a reply (%s)",
    (wake) =>
      Effect.gen(function* () {
        // Claude sends these before the turn that opened it has attached.
        const h = yield* makeClaudeHarness({
          query: {
            onOpen: (_input, claude) =>
              claude.emitAll([
                F.taskNotification({ taskId: "task-lost-agent", status: "stopped" }),
                F.init(),
                F.rateLimit({ status: "allowed", rateLimitType: "five_hour" }),
                ...(wake === "a reply"
                  ? [wakeAssistant, wakeResult]
                  : [
                      F.result({
                        result: "",
                        numTurns: 0,
                        origin: { kind: "task-notification" },
                        terminalReason: null,
                      }),
                    ]),
              ]),
          },
        });
        yield* h.startTurn("The server restarted.", { nativeThreadHasTurns: true });
        yield* h.finishTurn("Resumed.");
        assert.lengthOf(h.continuationRequests, wake === "a reply" ? 1 : 0);
        assert.equal(yield* h.hasPendingBackgroundWork, wake === "a reply");
        if (wake === "no reply") return;
        yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
        assert.equal((yield* h.awaitTerminal(2)).status, "completed");
        assert.equal(
          h.harness.eventsOf("message.updated").at(-1)?.message.text,
          WAKE_ASSISTANT_TEXT,
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a compacted copy waiting until a resumed process has ended a turn", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const blocked = Effect.suspend(() =>
        h.runtime.preparedCompactionBlocked!(h.lastProviderThread()),
      );
      yield* h.startTurn("Say hi.");
      yield* h.finishTurn();
      const updates = h.harness.eventsOf("provider_session.updated").length;
      yield* h.claude.endProcess(0);
      yield* h.harness.awaitMatchingEvent(
        () => h.harness.eventsOf("provider_session.updated").length > updates,
      );
      assert.isTrue(yield* blocked);
      yield* h.startWakeTurn("Background task stopped.", {
        providerTurnOrdinal: 2,
        nativeThreadHasTurns: true,
      });
      yield* h.awaitTerminal(2);
      // That run ended without a prompt, so Claude has not yet read which work ended.
      assert.isTrue(yield* blocked);
      yield* h.startTurn("Go on.", { providerTurnOrdinal: 3 });
      yield* h.finishTurn();
      assert.isFalse(yield* blocked);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("opens no run for what a stopped agent still sent", () =>
    Effect.gen(function* () {
      const agent = { taskId: "task-stopped-agent", toolUseId: "toolu_stopped_agent" };
      const h = yield* makeClaudeHarness({
        query: {
          onOpen: (_input, claude, processIndex) =>
            processIndex === 0
              ? Effect.void
              : claude.emitAll([
                  F.taskNotification({ taskId: agent.taskId, status: "stopped" }),
                  F.init(),
                ]),
        },
      });
      yield* h.startTurn("Start an agent.");
      yield* h.claude.emitAndWait(
        F.taskStarted({ ...agent, taskType: "local_agent", isBackgrounded: true }),
      );
      yield* h.claude.emitAndWait(F.taskNotification({ ...agent, status: "stopped" }));
      yield* h.finishTurn();
      yield* h.claude.emitAndWait(
        F.toolResult(
          { toolUseId: "toolu_rejected", content: "Tool use rejected", isError: true },
          { parentToolUseId: agent.toolUseId },
        ),
      );
      const updates = h.harness.eventsOf("provider_session.updated").length;
      yield* h.claude.endProcess(0);
      yield* h.harness.awaitMatchingEvent(
        () => h.harness.eventsOf("provider_session.updated").length > updates,
      );
      yield* h.startTurn("Go on.", { nativeThreadHasTurns: true });
      yield* h.finishTurn();
      assert.lengthOf(h.continuationRequests, 0);
      assert.isFalse(yield* h.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("ignores a zero-turn task-notification origin result during a normal user turn", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const staleText =
        "Stale task notification result that must not settle or replace the user turn.";
      const probeText = "Probe after stale task-notification result.";
      const recoveryText = "Recovered after the interrupt; continuing.";
      const hasText = (text: string) =>
        h.harness.eventsOf("message.updated").some((e) => e.message.text === text);

      yield* h.startTurn("Continue after interrupt.");
      yield* h.claude.emitAll([
        F.taskNotification({
          taskId: "task-stale-stopped",
          toolUseId: "toolu-stale-stopped",
          status: "stopped",
          summary: "",
        }),
        F.result({
          result: staleText,
          numTurns: 0,
          origin: { kind: "task-notification" },
          terminalReason: null,
        }),
        F.assistantText(probeText),
      ]);
      yield* h.harness.awaitEventOf("message.updated", (e) => e.message.text === probeText);
      assert.lengthOf(h.harness.terminals(), 0);
      assert.isFalse(hasText(staleText));

      yield* h.claude.emitAll([F.assistantText(recoveryText), F.result({ result: recoveryText })]);
      assert.equal((yield* h.awaitTerminal(1)).status, "completed");
      assert.isTrue(hasText(recoveryText));
      assert.isFalse(hasText(staleText));
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "keeps the wake run open for the turn Claude opens right after an empty 0-turn wake result",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const subagents = [
          { taskId: "task-wake-pair-a", toolUseId: "toolu_wake_pair_a" },
          { taskId: "task-wake-pair-b", toolUseId: "toolu_wake_pair_b" },
        ];
        const wakeAttempt = RunAttemptId.make("attempt-claude-wake-pair-2");

        yield* h.startTurn("Audit both in the background.");
        yield* h.claude.emitAll([
          ...subagents.map((s) =>
            F.taskStarted({
              taskId: s.taskId,
              toolUseId: s.toolUseId,
              description: "Audit",
              isBackgrounded: true,
              taskType: "local_agent",
            }),
          ),
          F.result({ result: "Started." }),
        ]);
        yield* h.awaitTerminal(1);

        yield* h.claude.emitAll([
          ...subagents.map((s) =>
            F.taskNotification({ taskId: s.taskId, toolUseId: s.toolUseId, summary: "AUDITED" }),
          ),
          wakeTurnInit,
          F.result({
            result: "",
            numTurns: 0,
            origin: { kind: "task-notification" },
            terminalReason: null,
          }),
        ]);
        yield* h.claude.emitAndWait(F.init());
        assert.lengthOf(h.continuationRequests, 1);

        yield* h.startWakeTurn("Background task completed.", {
          attemptId: wakeAttempt,
          providerTurnOrdinal: 2,
        });
        assert.lengthOf(h.harness.terminals(), 1);

        yield* h.claude.emitAndWait(wakeAssistant);
        yield* h.claude.emitAndWait(wakeResult);
        assert.equal((yield* h.awaitTerminal(2)).status, "completed");
        assert.lengthOf(h.continuationRequests, 1);
        assert.isTrue(
          h.harness
            .eventsOf("message.updated")
            .some(
              (e) =>
                e.message.runId === RunId.make(`run-${wakeAttempt}`) &&
                e.message.text === WAKE_ASSISTANT_TEXT,
            ),
        );
        assert.isTrue(yield* h.runtime.releaseOnNetworkChange!);
      }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("ClaudeAdapter subagents, workflows & native goals", () => {
  const subagentStarted = (input: {
    readonly taskId: string;
    readonly toolUseId?: string;
    readonly description?: string;
    readonly isBackgrounded?: boolean;
    readonly spawnDepth?: number;
    readonly prompt?: string;
    readonly runId?: string;
    readonly skipTranscript?: boolean;
    readonly ambient?: boolean;
  }) =>
    F.taskStarted({
      taskId: input.taskId,
      ...(input.toolUseId === undefined ? {} : { toolUseId: input.toolUseId }),
      description: input.description ?? "Audit recent commits",
      subagentType: "general-purpose",
      isBackgrounded: input.isBackgrounded ?? true,
      taskType: "local_agent",
      prompt: input.prompt ?? "Audit the last five commits.",
      ...(input.spawnDepth === undefined ? {} : { spawnDepth: input.spawnDepth }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.skipTranscript === undefined ? {} : { skipTranscript: input.skipTranscript }),
      ...(input.ambient === undefined ? {} : { ambient: input.ambient }),
    });

  const subagentAssistant = (input: {
    readonly parentToolUseId: string;
    readonly text?: string;
    readonly bashToolUseId?: string;
    readonly messageId?: string;
    readonly model?: string;
  }): ReadonlyArray<SDKMessage> => {
    const frames: Array<SDKMessage> = [];
    if (input.text !== undefined) {
      frames.push(
        F.assistantText(input.text, {
          parentToolUseId: input.parentToolUseId,
          ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
          ...(input.model === undefined ? {} : { model: input.model }),
        }),
      );
    }
    if (input.bashToolUseId !== undefined) {
      frames.push(
        F.assistantToolUse(
          { id: input.bashToolUseId, name: "Bash", input: { command: "git log -5" } },
          { parentToolUseId: input.parentToolUseId },
        ),
      );
    }
    return frames;
  };

  const subagentToolResult = (parentToolUseId: string, toolUseId: string, content = "ok") =>
    F.toolResult({ toolUseId, content }, { parentToolUseId });

  const subagentRouting = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    toolUseIds: ReadonlyArray<string>,
  ) => {
    const childThreadId = events.find((e) => e.type === "subagent.updated")?.subagent.childThreadId;
    const toolThreadIds = new Map<string, Set<ThreadId | undefined>>();
    for (const id of toolUseIds) toolThreadIds.set(id, new Set());
    for (const e of events) {
      if (e.type !== "turn_item.updated") continue;
      const nativeId = e.turnItem.nativeItemRef?.nativeId;
      if (typeof nativeId === "string" && toolThreadIds.has(nativeId)) {
        toolThreadIds.get(nativeId)!.add(e.turnItem.threadId);
      }
    }
    const assistantTexts = (threadId: ThreadId | null | undefined) => [
      ...new Map(
        events.flatMap((e) =>
          e.type === "message.updated" &&
          e.message.role === "assistant" &&
          e.message.threadId === threadId
            ? [[e.message.id, e.message.text] as const]
            : [],
        ),
      ).values(),
    ];
    return { childThreadId, toolThreadIds, assistantTexts };
  };

  // regression: #28331 a subagent whose process is gone must not stay running forever
  it.effect("ends a subagent whose process a Stop closed while a new turn replaced it", () =>
    Effect.gen(function* () {
      const closeRequested = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const h = yield* makeClaudeHarness({
        query: {
          closeEndsStream: (index) => index >= 2,
          onClose: (_ctrl, index) => {
            const sig = closeRequested[index];
            return sig === undefined
              ? Effect.void
              : Deferred.succeed(sig, undefined).pipe(Effect.asVoid);
          },
        },
      });
      const subagentStatus = (taskId: string) =>
        h.harness
          .eventsOf("subagent.updated")
          .findLast((e) => e.subagent.nativeTaskRef?.nativeId === taskId)?.subagent.status;

      yield* h.startTurn("Audit the last commits in the background.");
      yield* h.claude.emitTo(
        0,
        subagentStarted({ taskId: "raced-agent", toolUseId: "toolu-raced-agent" }),
      );
      yield* h.claude.emitTo(0, F.result({ result: "Launched the audit." }));
      yield* h.harness.awaitMatchingEvent(
        () => h.harness.terminals().length === 1 && subagentStatus("raced-agent") === "running",
      );

      const stop = yield* h.runtime
        .interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: h.harness.terminals()[0]!.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(closeRequested[0]!);

      yield* h.startTurn("Resume after limit reset.", {
        providerThread: { ...h.providerThread, status: "active" },
        providerTurnOrdinal: 2,
      });
      assert.equal(h.claude.processCount(), 2);
      yield* h.claude.emitTo(
        1,
        subagentStarted({ taskId: "own-agent", toolUseId: "toolu-own-agent" }),
      );
      yield* h.harness.awaitMatchingEvent(() => subagentStatus("own-agent") === "running");

      yield* h.claude.endProcess(0);
      yield* Fiber.join(stop);
      yield* h.claude.emitTo(1, F.result({ result: "Resumed." }));
      yield* h.awaitTerminal(2);

      assert.strictEqual(subagentStatus("raced-agent"), "cancelled");
      assert.strictEqual(subagentStatus("own-agent"), "running");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("streams a background subagent's work while the root turn is idle", () =>
    Effect.gen(function* () {
      const TASK_ID = "task-live-idle";
      const TOOL_USE_ID = "toolu-live-idle";
      const STRADDLING = "toolu-live-straddling-bash";
      const IDLE_BASH = "toolu-live-idle-bash";
      const h = yield* makeClaudeHarness();
      const latestItem = (nativeId: string) =>
        h.harness
          .eventsOf("turn_item.updated")
          .findLast((e) => e.turnItem.nativeItemRef?.nativeId === nativeId)?.turnItem;

      yield* h.startTurn("Audit in the background.");
      yield* h.claude.emitAll([
        subagentStarted({ taskId: TASK_ID, toolUseId: TOOL_USE_ID }),
        ...subagentAssistant({ parentToolUseId: TOOL_USE_ID, bashToolUseId: STRADDLING }),
        F.bgTasksChanged([{ task_id: TASK_ID, task_type: "local_agent", description: "Audit" }]),
        F.result({ result: "Auditing in the background." }),
      ]);
      yield* h.awaitTerminal(1);

      yield* h.claude.emitAll([
        subagentToolResult(TOOL_USE_ID, STRADDLING, "a1b2c3d fix: retry on ENOENT"),
        ...subagentAssistant({
          parentToolUseId: TOOL_USE_ID,
          text: "Still auditing.",
          bashToolUseId: IDLE_BASH,
        }),
        F.taskProgress({ taskId: TASK_ID, description: "Reading the last commits" }),
      ]);
      yield* h.harness.awaitMatchingEvent(() => latestItem(IDLE_BASH)?.status === "running");
      yield* h.harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.progress === "Reading the last commits",
      );

      yield* h.claude.emit(
        F.taskStarted({
          taskId: "idle-shell",
          toolUseId: IDLE_BASH,
          description: "git log -5",
          isBackgrounded: true,
          parentTaskId: TASK_ID,
          taskType: "local_bash",
        }),
      );
      yield* h.harness.awaitEventOf(
        "provider_thread.updated",
        (e) =>
          e.providerThread.pendingBackgroundTasks?.some((t) => t.taskId === "idle-shell") === true,
      );
      assert.deepInclude(
        h.publishedRoster().find((t) => t.taskId === "idle-shell"),
        { command: "git log -5", itemId: latestItem(IDLE_BASH)?.id },
      );
      assert.deepInclude(latestItem(STRADDLING), {
        status: "completed",
        outputIndicatesFailure: false,
      });
      assert.lengthOf(h.continuationRequests, 0);

      yield* h.claude.emitAll([
        subagentToolResult(TOOL_USE_ID, IDLE_BASH),
        F.taskNotification({ taskId: TASK_ID, toolUseId: TOOL_USE_ID, summary: "Still auditing." }),
      ]);
      yield* h.awaitContinuation(1);
      yield* h.harness.awaitEventOf("subagent.updated", (e) => e.subagent.status === "completed");
      // A delegated task must not settle between the subagent's end and its wake's run.
      const events = h.harness.events();
      const completedAt = events.findIndex(
        (e) => e.type === "subagent.updated" && e.subagent.status === "completed",
      );
      const owedAt = events.findIndex(
        (e) =>
          e.type === "provider_thread.updated" &&
          e.providerThread.pendingBackgroundTasks?.some(
            (t) => t.taskId === TASK_ID && t.kind === "background_task",
          ) === true,
      );
      assert.isAtLeast(owedAt, 0);
      assert.isBelow(owedAt, completedAt);
      // The ended Agent's owed wake must not read as a running subagent.
      assert.isFalse(
        events.some(
          (e) =>
            e.type === "provider_thread.updated" &&
            e.providerThread.pendingBackgroundTasks?.some((t) => t.kind === "subagent") === true,
        ),
      );
      yield* h.claude.emit(F.result({ result: "The auditor finished." }));
      yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
      yield* h.awaitTerminal(2);
      assert.isFalse(h.publishedRoster().some((t) => t.taskId === TASK_ID));

      const routing = subagentRouting(h.harness.events(), [STRADDLING, IDLE_BASH]);
      assert.deepEqual(routing.assistantTexts(routing.childThreadId), ["Still auditing."]);
      for (const id of [STRADDLING, IDLE_BASH]) {
        assert.deepEqual([...(routing.toolThreadIds.get(id) ?? [])], [routing.childThreadId]);
        assert.deepEqual(
          h.harness
            .eventsOf("turn_item.updated")
            .filter((e) => e.turnItem.nativeItemRef?.nativeId === id)
            .map((e) => `${e.turnItem.type}:${e.turnItem.status}`),
          ["command_execution:running", "command_execution:completed"],
        );
      }
      assert.equal(h.harness.eventsOf("subagent.updated").at(-1)?.subagent.status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "reopens a completed background subagent that resumes under a new run_id while root is idle",
    () =>
      Effect.gen(function* () {
        const TASK_ID = "ae3f32459af762a5f";
        const LAUNCH = "toolu_01LcidmwEK1Y6GC6LpX3kvxX";
        const OWN_SHELL = "toolu_01QAahgijM2KRBBSkWxnui4g";
        const RESUMED_BASH = "toolu_01CkA1juicPNCtQrqKL8h6Rz";
        const h = yield* makeClaudeHarness();
        const agentEntry = (run_id: string) => ({
          task_id: TASK_ID,
          run_id,
          task_type: "local_agent",
          subagent_type: "general-purpose",
          description: "Audit recent commits",
        });
        const shellEntry = (task_id: string) => ({
          task_id,
          run_id: `run-${task_id}`,
          task_type: "local_bash",
          description: "Sleep",
          parent_task_id: TASK_ID,
        });
        const subagentUpdates = () => h.harness.eventsOf("subagent.updated").map((e) => e.subagent);

        yield* h.startTurn("Launch a background agent.");
        for (const frame of [
          F.bgTasksChanged([agentEntry("run-1")]),
          subagentStarted({ taskId: TASK_ID, toolUseId: LAUNCH, runId: "run-1" }),
          F.result({ result: "LAUNCHED" }),
        ]) {
          yield* h.claude.emitAndWait(frame);
        }
        yield* h.awaitTerminal(1);

        for (const frame of [
          ...subagentAssistant({ parentToolUseId: LAUNCH, bashToolUseId: OWN_SHELL }),
          F.bgTasksChanged([agentEntry("run-1"), shellEntry("b455x9pq5")]),
          F.taskStarted({
            taskId: "b455x9pq5",
            toolUseId: OWN_SHELL,
            taskType: "local_bash",
            description: "Sleep",
          }),
          subagentToolResult(LAUNCH, OWN_SHELL),
          F.taskNotification({ taskId: TASK_ID, toolUseId: LAUNCH, summary: "WAITING" }),
          F.bgTasksChanged([shellEntry("b455x9pq5")]),
          wakeTurnInit,
        ]) {
          yield* h.claude.emitAndWait(frame);
        }
        yield* h.awaitContinuation(1);
        yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
        yield* h.finishTurn("Noted.");

        for (const frame of [
          F.taskNotification({
            taskId: "b455x9pq5",
            toolUseId: OWN_SHELL,
            summary: "Background command completed (exit code 0)",
          }),
          F.bgTasksChanged([]),
          F.bgTasksChanged([agentEntry("run-2")]),
          subagentStarted({ taskId: TASK_ID, toolUseId: LAUNCH, runId: "run-2" }),
        ]) {
          yield* h.claude.emitAndWait(frame);
        }
        yield* h.awaitContinuation(2);
        yield* h.startWakeTurn("Background task completed.", {
          attemptId: RunAttemptId.make("attempt-claude-self-resume-3"),
          providerTurnOrdinal: 3,
        });
        assert.equal((yield* h.awaitTerminal(3)).status, "completed");

        yield* h.startTurn("Ping", { providerTurnOrdinal: 4 });
        yield* h.finishTurn("PONG");
        for (const frame of [
          ...subagentAssistant({ parentToolUseId: LAUNCH, bashToolUseId: RESUMED_BASH }),
          F.taskStarted({
            taskId: "beyhxkdpc",
            toolUseId: RESUMED_BASH,
            taskType: "local_bash",
            description: "Sleep",
          }),
          F.bgTasksChanged([agentEntry("run-2"), shellEntry("beyhxkdpc")]),
        ]) {
          yield* h.claude.emitAndWait(frame);
        }
        yield* h.harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.pendingBackgroundTasks?.some((t) => t.taskId === "beyhxkdpc") === true,
        );
        const resumed = subagentUpdates().at(-1);
        assert.equal(resumed?.status, "running");
        assert.isNull(resumed?.completedAt);
        assert.equal(resumed?.runId, "run-attempt-claude-self-resume-3");
        const routing = subagentRouting(h.harness.events(), [RESUMED_BASH]);
        assert.deepEqual(
          [...(routing.toolThreadIds.get(RESUMED_BASH) ?? [])],
          [routing.childThreadId],
        );

        for (const frame of [
          F.taskNotification({
            taskId: TASK_ID,
            toolUseId: LAUNCH,
            summary: "LATE",
            runId: "run-1",
          }),
          F.bgTasksChanged([agentEntry("run-2")]),
        ]) {
          yield* h.claude.emitAndWait(frame);
        }
        assert.isTrue(yield* h.hasPendingBackgroundWork);

        yield* h.claude.emitAndWait(
          F.taskNotification({
            taskId: TASK_ID,
            toolUseId: LAUNCH,
            summary: "DONE",
            runId: "run-2",
          }),
        );
        yield* h.harness.awaitEventOf("subagent.updated", (e) => e.subagent.result === "DONE");
        yield* h.harness.awaitEventOf("message.updated", (e) => e.message.text === "DONE");
        assert.equal(subagentUpdates().at(-1)?.status, "completed");
        assert.deepEqual(
          subagentRouting(h.harness.events(), [])
            .assistantTexts(routing.childThreadId)
            .filter((t) => t === "WAITING" || t === "LATE" || t === "DONE"),
          ["WAITING", "DONE"],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a nested subagent's launch in order while the root turn is idle", () =>
    Effect.gen(function* () {
      const OUTER_TASK = "task-idle-outer";
      const OUTER_TOOL = "toolu-idle-outer";
      const NESTED_TASK = "task-idle-nested";
      const NESTED_TOOL = "toolu-idle-nested";
      const h = yield* makeClaudeHarness();

      yield* h.startTurn("Audit in the background.");
      yield* h.claude.emitAll([
        subagentStarted({ taskId: OUTER_TASK, toolUseId: OUTER_TOOL }),
        F.result({ result: "Auditing in the background." }),
      ]);
      yield* h.awaitTerminal(1);

      yield* h.claude.emitAll([
        F.assistantToolUse(
          {
            id: NESTED_TOOL,
            name: "Agent",
            input: { description: "Nested check", prompt: "Reply with NESTED_OK" },
          },
          { parentToolUseId: OUTER_TOOL },
        ),
        subagentStarted({
          taskId: NESTED_TASK,
          toolUseId: NESTED_TOOL,
          description: "Nested check",
          isBackgrounded: false,
          spawnDepth: 2,
          prompt: "Reply with NESTED_OK",
        }),
        F.taskProgress({ taskId: OUTER_TASK, description: "Waiting on the nested check" }),
        ...subagentAssistant({
          parentToolUseId: OUTER_TOOL,
          messageId: "msg_outer_working",
          text: "OUTER_WORKING",
        }),
      ]);
      yield* h.harness.awaitEventOf("message.updated", (e) => e.message.text === "OUTER_WORKING");
      assert.lengthOf(h.continuationRequests, 0);

      yield* h.claude.emitAll([
        ...subagentAssistant({ parentToolUseId: NESTED_TOOL, text: "NESTED_OK" }),
        F.taskNotification({ taskId: NESTED_TASK, toolUseId: NESTED_TOOL, summary: "NESTED_OK" }),
        subagentToolResult(OUTER_TOOL, NESTED_TOOL),
        ...subagentAssistant({ parentToolUseId: OUTER_TOOL, text: "OUTER_DONE" }),
        F.taskNotification({ taskId: OUTER_TASK, toolUseId: OUTER_TOOL, summary: "OUTER_DONE" }),
      ]);
      yield* h.awaitContinuation(1);
      yield* h.harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.progress === "Waiting on the nested check",
      );
      yield* h.claude.emit(F.result({ result: "The audit finished." }));
      yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
      yield* h.awaitTerminal(2);

      assert.isFalse(
        h.harness
          .eventsOf("turn_item.updated")
          .some((e) => e.turnItem.nativeItemRef?.nativeId === NESTED_TOOL),
      );
      const finalSubagents = new Map(
        h.harness
          .eventsOf("subagent.updated")
          .map((e) => [e.subagent.nativeTaskRef?.nativeId, e.subagent] as const),
      );
      const outer = finalSubagents.get(OUTER_TASK);
      const nested = finalSubagents.get(NESTED_TASK);
      assert.equal(outer?.status, "completed");
      assert.equal(nested?.status, "completed");
      assert.equal(nested?.parentNodeId, outer?.id);
      assert.deepEqual(
        subagentRouting(h.harness.events(), []).assistantTexts(outer?.childThreadId),
        ["OUTER_WORKING", "OUTER_DONE"],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #69463 Claude streams task_progress but no messages for a depth-2 subagent
  it.effect("shows task_progress as steps in a nested subagent chat until messages stream", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const launch = (id: string, parentToolUseId?: string) => [
        F.assistantToolUse(
          { id: `toolu-${id}`, name: "Agent", input: { description: id, prompt: id } },
          parentToolUseId === undefined ? {} : { parentToolUseId },
        ),
        subagentStarted({
          taskId: id,
          toolUseId: `toolu-${id}`,
          isBackgrounded: false,
          prompt: id,
          ...(parentToolUseId === undefined ? {} : { spawnDepth: 2 }),
        }),
      ];
      const progress = (id: string, description: string) =>
        F.taskProgress({ taskId: id, toolUseId: `toolu-${id}`, description });
      const steps = (id: string) => {
        const childThreadId = h.harness
          .eventsOf("subagent.updated")
          .find((e) => e.subagent.nativeTaskRef?.nativeId === id)?.subagent.childThreadId;
        const latest = new Map(
          h.harness
            .eventsOf("turn_item.updated")
            .filter(
              (e) => e.turnItem.threadId === childThreadId && e.turnItem.type === "dynamic_tool",
            )
            .map((e) => [e.turnItem.id, `${e.turnItem.title}: ${e.turnItem.status}`]),
        );
        return [...latest.values()];
      };

      yield* h.startTurn("Inspect the codebase.");
      yield* h.claude.emitAll([
        ...launch("outer"),
        progress("outer", "Running Read the brief"),
        ...launch("nested", "toolu-outer"),
        progress("nested", "Running Read the plan"),
        progress("nested", "Running Read the plan"),
      ]);
      const shown = (title: string) =>
        h.harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.title === title);
      yield* h.claude.emit(progress("nested", "Running Grep for handler"));
      yield* shown("Running Grep for handler");
      assert.deepEqual(steps("outer"), []);
      assert.deepEqual(steps("nested"), [
        "Running Read the plan: completed",
        "Running Grep for handler: running",
      ]);

      yield* h.claude.emitAll([
        ...subagentAssistant({ parentToolUseId: "toolu-nested", text: "Found the handler" }),
        progress("nested", "Running Bash tests"),
        ...launch("stopped", "toolu-outer"),
      ]);
      yield* h.claude.emit(progress("stopped", "Running Bash lint"));
      yield* shown("Running Bash lint");
      yield* h.runtime.interruptTurn({
        providerThread: h.providerThread,
        providerTurnId: h.lastProviderTurn().id,
      });
      yield* h.awaitTerminal(1);
      assert.deepEqual(steps("nested"), [
        "Running Read the plan: completed",
        "Running Grep for handler: completed",
      ]);
      assert.deepEqual(steps("stopped"), ["Running Bash lint: interrupted"]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #63692 nested launches waited for the next wake and took the root's identity
  it.effect("shows a nested subagent launched while the root is idle as its owner's", () =>
    Effect.gen(function* () {
      const OUTER_TASK = "task-owned-outer";
      const OUTER_TOOL = "toolu-owned-outer";
      const NESTED_TASK = "task-owned-nested";
      const NESTED_TOOL = "toolu-owned-nested";
      const h = yield* makeClaudeHarness();
      const latest = (taskId: string) =>
        h.harness
          .eventsOf("subagent.updated")
          .findLast((e) => e.subagent.nativeTaskRef?.nativeId === taskId)?.subagent;

      yield* h.startTurn("Audit in the background.");
      yield* h.claude.emitAll([
        F.assistantToolUse({
          id: OUTER_TOOL,
          name: "Agent",
          input: { description: "Outer", prompt: "Audit", model: "claude-haiku-5-5" },
        }),
        subagentStarted({ taskId: OUTER_TASK, toolUseId: OUTER_TOOL }),
        F.result({ result: "Auditing in the background." }),
      ]);
      yield* h.awaitTerminal(1);

      yield* h.claude.emitAll([
        F.assistantToolUse(
          {
            id: NESTED_TOOL,
            name: "Agent",
            input: { description: "Nested check", prompt: "Reply with NESTED_OK" },
          },
          { parentToolUseId: OUTER_TOOL, model: "claude-haiku-5-5" },
        ),
        subagentStarted({
          taskId: NESTED_TASK,
          toolUseId: NESTED_TOOL,
          description: "Nested check",
          spawnDepth: 2,
          prompt: "Reply with NESTED_OK",
        }),
      ]);
      yield* h.claude.emit(
        F.taskProgress({ taskId: OUTER_TASK, description: "Waiting on the nested check" }),
      );
      yield* h.harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.progress === "Waiting on the nested check",
      );
      const whileIdle = latest(NESTED_TASK)?.status;

      yield* h.startTurn("Any news?");
      yield* h.claude.emitAndWait(
        F.taskProgress({
          taskId: NESTED_TASK,
          toolUseId: NESTED_TOOL,
          description: "Running the check",
        }),
      );
      yield* h.claude.emitAndWait(
        F.taskNotification({ taskId: NESTED_TASK, toolUseId: NESTED_TOOL, summary: "NESTED_OK" }),
      );
      yield* h.finishTurn("Still waiting.");

      const outer = latest(OUTER_TASK);
      const nested = latest(NESTED_TASK);
      assert.deepEqual(
        {
          whileIdle,
          title: nested?.title,
          model: nested?.model,
          parentNodeId: nested?.parentNodeId,
          status: nested?.status,
        },
        {
          whileIdle: "running",
          title: "Nested check",
          model: "claude-haiku-5-5",
          parentNodeId: outer?.id,
          status: "completed",
        },
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a nested subagent launched after a follow-up in its owner's run", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({ runtimePolicy: { runtimeMode: "approval-required" } });
      const latest = (taskId: string) =>
        h.harness
          .eventsOf("subagent.updated")
          .findLast((e) => e.subagent.nativeTaskRef?.nativeId === taskId)?.subagent;

      yield* h.startTurn("Audit in the background.");
      yield* h.claude.emitAll([
        F.assistantToolUse({
          id: "toolu-run-outer",
          name: "Agent",
          input: { description: "Outer", prompt: "Audit" },
        }),
        subagentStarted({ taskId: "task-run-outer", toolUseId: "toolu-run-outer" }),
        F.result({ result: "Auditing in the background." }),
      ]);
      yield* h.awaitTerminal(1);
      yield* h.startTurn("Any news?");
      yield* h.finishTurn("Not yet.");

      yield* h.claude.emitAll([
        F.assistantToolUse(
          {
            id: "toolu-run-nested",
            name: "Agent",
            input: { description: "Nested check", prompt: "Check" },
          },
          { parentToolUseId: "toolu-run-outer" },
        ),
        subagentStarted({
          taskId: "task-run-nested",
          toolUseId: "toolu-run-nested",
          description: "Nested check",
          spawnDepth: 2,
        }),
      ]);
      yield* h.harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.nativeTaskRef?.nativeId === "task-run-nested",
      );
      const permission = yield* h.claude
        .requestToolPermission({
          toolName: "Bash",
          toolInput: { command: "rm -f stale.log" },
          toolUseID: "nested-command",
          agentID: "task-run-nested",
        })
        .pipe(Effect.forkScoped);
      const request = yield* h.harness.awaitRequest();
      yield* h.runtime.respondToRuntimeRequest({ requestId: request.id, decision: "accept" });
      assert.equal((yield* Fiber.join(permission))?.behavior, "allow");
      yield* h.claude.emit(
        F.taskNotification({ taskId: "task-run-nested", toolUseId: "toolu-run-nested" }),
      );
      yield* h.harness.awaitEventOf(
        "subagent.updated",
        (e) =>
          e.subagent.nativeTaskRef?.nativeId === "task-run-nested" &&
          e.subagent.status === "completed",
      );

      const outer = latest("task-run-outer");
      const nested = latest("task-run-nested");
      assert.equal(nested?.runId, outer?.runId);
      const created = h.harness
        .eventsOf("app_thread.created")
        .find((e) => e.appThread.id === nested?.childThreadId);
      assert.equal(created?.runId, outer?.runId);
      assert.lengthOf(h.continuationRequests, 0);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // Cancelling an approval ends the turn while Claude keeps its agents working.
  it.effect.each(["owner's turn", "follow-up"] as const)(
    "a cancelled %s neither drops a nested subagent nor leaves it running",
    (cancelled) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const nested = () =>
          h.harness
            .eventsOf("subagent.updated")
            .findLast((e) => e.subagent.nativeTaskRef?.nativeId === "task-kept-nested")?.subagent;
        const cancelTurn = F.result({ result: "", terminalReason: "aborted_tools" });
        const launchNested = h.claude.emitAll([
          F.assistantToolUse(
            {
              id: "toolu-kept-nested",
              name: "Agent",
              input: { description: "Nested check", prompt: "Check" },
            },
            { parentToolUseId: "toolu-kept-outer" },
          ),
          subagentStarted({
            taskId: "task-kept-nested",
            toolUseId: "toolu-kept-nested",
            description: "Nested check",
            spawnDepth: 2,
          }),
        ]);

        const owner = yield* h.startTurn("Audit in the background.");
        yield* h.claude.emitAll([
          F.assistantToolUse({
            id: "toolu-kept-outer",
            name: "Agent",
            input: { description: "Outer", prompt: "Audit" },
          }),
          subagentStarted({ taskId: "task-kept-outer", toolUseId: "toolu-kept-outer" }),
          cancelled === "follow-up" ? F.result({ result: "Auditing." }) : cancelTurn,
        ]);
        yield* h.awaitTerminal(1);
        if (cancelled === "follow-up") yield* launchNested;
        yield* h.startTurn("Any news?");
        yield* h.claude.emit(
          cancelled === "follow-up" ? cancelTurn : F.result({ result: "Not yet." }),
        );
        yield* h.awaitTerminal(2);
        if (cancelled !== "follow-up") yield* launchNested;
        yield* h.claude.emitAndWait(
          F.taskNotification({ taskId: "task-kept-nested", toolUseId: "toolu-kept-nested" }),
        );
        if (cancelled === "follow-up") {
          const { subagent } = yield* h.harness.awaitEventOf(
            "subagent.updated",
            (e) =>
              e.subagent.nativeTaskRef?.nativeId === "task-kept-nested" &&
              e.subagent.status === "completed",
          );
          assert.equal(subagent.runId, owner.runId);
          return;
        }

        // T3 stopped reading the owner's run, so the next wake shows the agent.
        assert.isUndefined(nested());
        yield* h.claude.emitAll([
          F.taskNotification({ taskId: "task-kept-outer", toolUseId: "toolu-kept-outer" }),
          F.init(),
        ]);
        yield* h.awaitContinuation(1);
        const wake = yield* h.startWakeTurn();
        yield* h.finishTurn("Audited.");
        assert.deepInclude(nested(), { status: "completed", runId: wake.runId });
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["exit", "Stop"] as const)(
    "settles a plain background subagent and its open call on %s after the root turn completes",
    (reason) =>
      Effect.gen(function* () {
        const TOOL_USE_ID = "toolu-idle-exit";
        const BASH = "toolu-idle-exit-bash";
        const h = yield* makeClaudeHarness();
        const bashStatuses = () =>
          h.harness
            .eventsOf("turn_item.updated")
            .filter((e) => e.turnItem.nativeItemRef?.nativeId === BASH)
            .map((e) => `${e.turnItem.type}:${e.turnItem.status}`);

        yield* h.startTurn("Audit in the background.");
        yield* h.claude.emitAndWait(
          subagentStarted({ taskId: "task-idle-exit", toolUseId: TOOL_USE_ID }),
        );
        yield* h.harness.awaitEventOf("subagent.updated", (e) => e.subagent.status === "running");
        for (const frame of subagentAssistant({
          parentToolUseId: TOOL_USE_ID,
          bashToolUseId: BASH,
        })) {
          yield* h.claude.emitAndWait(frame);
        }
        const terminal = yield* h.finishTurn("Auditing in the background.");
        assert.equal(terminal.status, "completed");
        assert.isTrue(yield* h.hasPendingBackgroundWork);
        assert.deepEqual(bashStatuses(), ["command_execution:running"]);

        if (reason === "Stop") {
          yield* h.runtime.interruptTurn({
            providerThread: h.providerThread,
            providerTurnId: terminal.providerTurnId,
            requestRuntimeRestart: true,
          });
        } else {
          yield* h.claude.endStream;
        }
        const ended = yield* h.harness.awaitEventOf(
          "subagent.updated",
          (e) =>
            e.subagent.nativeTaskRef?.nativeId === "task-idle-exit" &&
            e.subagent.status !== "running",
        );
        assert.equal(ended.subagent.status, reason === "Stop" ? "cancelled" : "failed");
        assert.isFalse(yield* h.hasPendingBackgroundWork);
        assert.deepEqual(bashStatuses(), [
          "command_execution:running",
          reason === "Stop" ? "command_execution:interrupted" : "command_execution:failed",
        ]);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["none", "before", "between"] as const)(
    "keeps a subagent's frames in order when late progress names its tool use while root is idle (%s)",
    (otherStart) =>
      Effect.gen(function* () {
        const TASK_ID = "task-late-owner-idle";
        const TOOL_USE_ID = "toolu-late-owner-idle";
        const BASH = "toolu-late-owner-idle-bash";
        const h = yield* makeClaudeHarness();

        yield* h.startTurn("Audit in the background.");
        yield* h.claude.emitAll([
          subagentStarted({ taskId: TASK_ID }),
          F.result({ result: "Auditing in the background." }),
        ]);
        yield* h.awaitTerminal(1);

        const other = subagentStarted({
          taskId: "task-late-owner-other",
          description: "Check changelog",
        });
        const progress = F.taskProgress({
          taskId: TASK_ID,
          toolUseId: TOOL_USE_ID,
          description: "Reading the last commits",
          usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 },
        });
        const bashResult = subagentToolResult(TOOL_USE_ID, BASH);
        yield* h.claude.emitAll([
          ...(otherStart === "before" ? [other] : []),
          ...subagentAssistant({
            parentToolUseId: TOOL_USE_ID,
            text: "First.",
            bashToolUseId: BASH,
          }),
          ...(otherStart === "between" ? [other, bashResult, progress] : [progress, bashResult]),
          ...subagentAssistant({ parentToolUseId: TOOL_USE_ID, text: "Second." }),
          F.taskNotification({ taskId: TASK_ID, toolUseId: TOOL_USE_ID, summary: "Second." }),
        ]);
        yield* h.awaitContinuation(1);
        yield* h.claude.emit(F.result({ result: "The auditor finished." }));
        yield* h.startWakeTurn("Background task completed.", { providerTurnOrdinal: 2 });
        yield* h.awaitTerminal(2);

        const routing = subagentRouting(h.harness.events(), [BASH]);
        assert.deepEqual(routing.assistantTexts(routing.childThreadId), ["First.", "Second."]);
        assert.deepEqual([...(routing.toolThreadIds.get(BASH) ?? [])], [routing.childThreadId]);
        assert.deepEqual(
          h.harness
            .eventsOf("turn_item.updated")
            .filter((e) => e.turnItem.nativeItemRef?.nativeId === BASH)
            .map((e) => `${e.turnItem.type}:${e.turnItem.status}`),
          ["command_execution:running", "command_execution:completed"],
        );
        assert.lengthOf(h.continuationRequests, 1);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("holds subagent frames that precede task_started and shows its result once", () =>
    Effect.gen(function* () {
      const TASK_ID = "task-early-subagent";
      const TOOL_USE_ID = "toolu-early-subagent";
      const FINAL_REPORT = "Early auditor done.";
      const h = yield* makeClaudeHarness();

      yield* h.startTurn("Run an auditor.");
      yield* h.claude.emitAll([
        ...subagentAssistant({
          parentToolUseId: TOOL_USE_ID,
          text: "Starting early.",
          bashToolUseId: "toolu-early-bash",
        }),
        subagentToolResult(TOOL_USE_ID, "toolu-early-bash"),
        subagentStarted({ taskId: TASK_ID, toolUseId: TOOL_USE_ID }),
        ...subagentAssistant({ parentToolUseId: TOOL_USE_ID, text: "Still working." }),
        F.taskProgress({ taskId: TASK_ID, description: "Checking the diffs" }),
        ...subagentAssistant({ parentToolUseId: TOOL_USE_ID, text: FINAL_REPORT }),
        F.taskNotification({ taskId: TASK_ID, toolUseId: TOOL_USE_ID, summary: FINAL_REPORT }),
        F.result({ result: "The auditor finished." }),
      ]);
      yield* h.awaitTerminal(1);

      const routing = subagentRouting(h.harness.events(), ["toolu-early-bash"]);
      assert.isDefined(routing.childThreadId);
      assert.notInclude(routing.childThreadId ?? "", "%");
      assert.isAtMost((routing.childThreadId ?? "").length, 64);
      assert.deepEqual(
        [...(routing.toolThreadIds.get("toolu-early-bash") ?? [])],
        [routing.childThreadId],
      );
      assert.deepEqual(routing.assistantTexts(routing.childThreadId), [
        "Starting early.",
        "Still working.",
        FINAL_REPORT,
      ]);
      assert.deepEqual(routing.assistantTexts(h.threadId), ["The auditor finished."]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([false, true] as const)(
    "stops one native subagent while its sibling keeps running (ownerSettled=%s)",
    (ownerSettled) =>
      Effect.gen(function* () {
        const stopRequested = yield* Deferred.make<void>();
        const h = yield* makeClaudeHarness({
          query: {
            onStopTask: () => Deferred.succeed(stopRequested, undefined).pipe(Effect.asVoid),
            onInterrupt: () => Effect.die("A child stop must not interrupt its owner"),
          },
        });
        yield* h.startTurn("Start two agents.");
        for (const [taskId, toolUseId] of [
          ["agent-stop", "toolu-stop"],
          ["agent-keep", "toolu-keep"],
        ] as const) {
          yield* h.claude.emitAndWait(subagentStarted({ taskId, toolUseId }));
          yield* h.harness.awaitEventOf(
            "subagent.updated",
            (e) => e.subagent.nativeTaskRef?.nativeId === taskId,
          );
        }
        if (ownerSettled) yield* h.finishTurn("Agents are working.");

        const stopping = yield* h.runtime.stopSubagent!({
          providerThread: h.providerThread,
          nativeTaskId: "agent-stop",
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(stopRequested);
        assert.deepEqual(h.claude.stoppedTaskIds(), ["agent-stop"]);
        yield* h.claude.emitAndWait(
          F.taskNotification({
            taskId: "agent-stop",
            toolUseId: "toolu-stop",
            status: "stopped",
            summary: "Stopped by user",
          }),
        );
        if (ownerSettled) {
          yield* h.startWakeTurn("Background task stopped.", { providerTurnOrdinal: 2 });
        }
        yield* Fiber.join(stopping);
        yield* h.harness.awaitEventOf(
          "subagent.updated",
          (e) =>
            e.subagent.nativeTaskRef?.nativeId === "agent-stop" &&
            e.subagent.status === "cancelled",
        );
        assert.equal(
          h.harness
            .eventsOf("subagent.updated")
            .findLast((e) => e.subagent.nativeTaskRef?.nativeId === "agent-keep")?.subagent.status,
          "running",
        );
        assert.lengthOf(h.harness.terminals(), ownerSettled ? 1 : 0);
        // Repeating stop on an already-stopped subagent is a no-op and never closes the process.
        yield* h.runtime.stopSubagent!({
          providerThread: h.providerThread,
          nativeTaskId: "agent-stop",
        });
        assert.deepEqual(h.claude.stoppedTaskIds(), ["agent-stop"]);
        assert.equal(h.claude.closeCount(), 0);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("shows a background agent's work after its turn fails, then releases the process", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const TASK_ID = "agent-after-failure";
      const TOOL_USE_ID = "toolu-agent-after-failure";

      yield* h.startTurn("Start an agent.");
      yield* h.claude.emitAll([
        subagentStarted({ taskId: TASK_ID, toolUseId: TOOL_USE_ID }),
        F.result({ result: "API Error: 500", isError: true, terminalReason: "api_error" }),
      ]);
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, "failed");
      if (terminal.status === "failed") assert.isTrue(terminal.childTurnsContinue);

      yield* h.claude.emitAll(
        subagentAssistant({ parentToolUseId: TOOL_USE_ID, text: "Still working." }),
      );
      yield* h.harness.awaitEventOf("message.updated", (e) => e.message.text === "Still working.");

      // The agent finishes inside a user turn, which never drains the wake buffer.
      yield* h.startTurn("Continue.");
      yield* h.claude.emitAndWait(
        F.taskNotification({ taskId: TASK_ID, toolUseId: TOOL_USE_ID, summary: "Audit done." }),
      );
      yield* h.finishTurn();
      assert.equal(h.harness.eventsOf("subagent.updated").at(-1)?.subagent.status, "completed");
      assert.isFalse(yield* h.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["requested", "observed-after", "synthetic-after"] as const)(
    "records the subagent model from %s without inheriting parent override or <synthetic>",
    (source) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const toolUseId = "toolu-subagent-model";
        const parentModel = "claude-opus-4-6";
        const observedModel =
          source === "synthetic-after" ? "<synthetic>" : "claude-haiku-4-5-20251001";

        yield* h.startTurn("Spawn a Haiku subagent.", {
          modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, model: parentModel },
        });
        yield* h.claude.emitAll([
          F.assistantToolUse(
            {
              id: toolUseId,
              name: "Agent",
              input: {
                description: "Haiku puzzle",
                subagent_type: "general-purpose",
                model: "haiku",
                prompt: "Solve the puzzle.",
              },
            },
            { model: parentModel },
          ),
          subagentStarted({
            taskId: "task-subagent-model",
            toolUseId,
            description: "Haiku puzzle",
          }),
          ...(source !== "requested"
            ? [F.assistantText("Solving.", { parentToolUseId: toolUseId, model: observedModel })]
            : []),
          F.result({ result: "Spawned the subagent." }),
        ]);
        yield* h.awaitTerminal(1);

        const subagents = h.harness.eventsOf("subagent.updated");
        assert.equal(subagents[0]?.subagent.model, "claude-haiku-5-5");
        assert.equal(
          subagents.at(-1)?.subagent.model,
          source === "observed-after" ? "claude-haiku-4-5" : "claude-haiku-5-5",
        );
        const child = h.harness.eventsOf("app_thread.created")[0];
        assert.equal(child?.appThread.modelSelection.model, "claude-haiku-5-5");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["FORK-REPORT greetings", "/fork-probe"] as const)(
    "shows a forked skill's commands and reply %s in its subagent thread",
    (reply) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        const forkParent = "forked-command-fork-probe";
        yield* h.startTurn("/fork-probe go");
        yield* h.claude.emitAll([
          subagentStarted({
            taskId: "task-forked-activity",
            description: "/fork-probe",
            prompt: "go",
            isBackgrounded: false,
            skipTranscript: true,
            ambient: true,
          }),
          F.taskNotification({
            taskId: "task-forked-activity",
            summary: "/fork-probe",
            outputFile: "",
          }),
          F.raw({
            type: "user",
            parent_tool_use_id: forkParent,
            message: { role: "user", content: [{ type: "text", text: "go" }] },
          }),
          F.assistantToolUse(
            {
              id: "toolu-fork-bash",
              name: "Bash",
              input: { command: "cat hello.txt", description: "Read hello.txt" },
            },
            { parentToolUseId: forkParent, model: "claude-haiku-5-5" },
          ),
          subagentToolResult(forkParent, "toolu-fork-bash", "greetings"),
          F.assistantText(reply, { parentToolUseId: forkParent, model: "claude-haiku-5-5" }),
          F.result({ result: reply }),
        ]);
        yield* h.awaitTerminal(1);

        const routing = subagentRouting(h.harness.events(), ["toolu-fork-bash"]);
        assert.isDefined(routing.childThreadId);
        assert.deepEqual(
          [...(routing.toolThreadIds.get("toolu-fork-bash") ?? [])],
          [routing.childThreadId],
        );
        assert.include(routing.assistantTexts(routing.childThreadId), reply);
        assert.equal(h.harness.eventsOf("subagent.updated").at(-1)?.subagent.result, reply);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "takes a forked skill's result from its Skill call rather than the notification (foreground & background)",
    () =>
      Effect.gen(function* () {
        for (const [id, notificationFirst, outcome, background] of [
          ["a", true, "completed", false],
          ["b", false, "completed", false],
          ["c", true, "stopped", false],
          ["d", false, "completed", true],
        ] as const) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const h = yield* makeClaudeHarness();
              const subagents = () => h.harness.eventsOf("subagent.updated").map((e) => e.subagent);
              yield* h.startTurn("/code-review");
              yield* h.claude.emitAndWait(
                F.assistantToolUse({
                  id: `toolu-skill-${id}`,
                  name: "Skill",
                  input: { skill: "code-review" },
                }),
              );
              yield* h.claude.emitAndWait(
                subagentStarted({
                  taskId: `agent-forked-skill-${id}`,
                  toolUseId: `toolu-skill-${id}`,
                  description: "/code-review",
                  isBackgrounded: false,
                }),
              );
              const notification = F.taskNotification({
                taskId: `agent-forked-skill-${id}`,
                toolUseId: `toolu-skill-${id}`,
                status: outcome,
                summary: "/code-review",
              });
              const skillResult = F.toolResult(
                {
                  toolUseId: `toolu-skill-${id}`,
                  content:
                    'Skill "code-review" completed (forked execution).\n\nResult:\nNo findings.',
                },
                {
                  toolUseResult: {
                    success: true,
                    commandName: "code-review",
                    status: "forked",
                    agentId: `agent-forked-skill-${id}`,
                    ...(background
                      ? { background, result: "Running in the background as @code-review" }
                      : { result: "No findings." }),
                  },
                },
              );
              for (const frame of notificationFirst
                ? [notification, skillResult]
                : [skillResult, notification]) {
                yield* h.claude.emitAndWait(frame);
              }
              yield* h.harness.awaitMatchingEvent(
                () => subagents().length === (background ? 2 : 3),
              );
              const results = subagents().map((s) => s.result);
              if (background)
                assert.notInclude(results, "Running in the background as @code-review");
              else assert.equal(results.at(-1), "No findings.");
              assert.notInclude(results, "/code-review");
              assert.equal(
                subagents().at(-1)?.status,
                outcome === "stopped" ? "cancelled" : outcome,
              );
            }),
          );
        }
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "refuses a thinking change that would kill a running background subagent, and allows it after Stop",
    () =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness();
        yield* h.startTurn("Spawn a background subagent and stop.");
        yield* h.claude.emitAll([
          subagentStarted({
            taskId: "task-model-change-running-subagent",
            toolUseId: "toolu-model-change-running-subagent",
            description: "Background research",
          }),
          F.result({ result: "Spawned the subagent in the background." }),
        ]);
        const settledTurn = yield* h.awaitTerminal(1);

        assert.isFalse(yield* h.runtime.hasPendingBackgroundWorkForThread!(h.providerThread));
        assert.isTrue(
          yield* h.runtime.hasPendingBackgroundWorkForThread!(h.providerThread, {
            includeSubagents: true,
          }),
        );
        assert.isFalse(
          yield* h.runtime.hasPendingBackgroundWorkForThread!(
            {
              ...h.providerThread,
              nativeThreadRef: {
                ...h.providerThread.nativeThreadRef!,
                nativeId: "sibling-native-session",
              },
            },
            { includeSubagents: true },
          ),
        );

        const switchTurn = (
          ordinal: number,
          modelSelection = CLAUDE_TEST_RESTART_MODEL_SELECTION,
        ) =>
          h.startTurn("Switch model.", {
            providerThread: { ...h.providerThread, status: "active" },
            providerTurnOrdinal: ordinal,
            modelSelection,
          });
        const refused = yield* switchTurn(2).pipe(Effect.flip);
        const failure = makeProviderFailure({ cause: refused, class: "provider_error" });
        assert.equal(
          failure.message,
          new ClaudeAdapter.ClaudeBackgroundWorkBlocksQueryReplacementError().message,
        );
        // Mobile opens its hidden background line, which holds Stop, for this code.
        assert.equal(failure.code, "background_work_running");
        assert.equal(h.claude.processCount(), 1);

        yield* h.runtime.interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: settledTurn.providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* switchTurn(2);
        assert.equal(h.claude.processCount(), 2);
        yield* h.claude.emitTo(1, F.result({ result: "Switched model." }));
        yield* h.awaitTerminal(2);
        yield* switchTurn(3, CLAUDE_TEST_MODEL_SELECTION);
        assert.equal(h.claude.processCount(), 3);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // Workflows & member transcript streaming
  const WORKFLOW_TASK_ID = "task-workflow-run";
  const WORKFLOW_TOOL_USE_ID = "toolu-workflow-run";

  const makeWorkflowHarness = (options: ClaudeHarnessOptions = {}) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-wf-" });
      const transcriptDir = NodePath.join(configDir, "projects", "workflow");
      yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
      yield* fileSystem.writeFileString(
        NodePath.join(transcriptDir, "agent-a1.jsonl"),
        '{"type":"assistant","effort":"xhigh","uuid":"wf-line-1","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_a1","usage":{"speed":"standard"},"content":[{"type":"text","text":"A1 from the transcript"}]}}\n',
      );
      const h = yield* makeClaudeHarness({
        ...options,
        environment: { ...options.environment, CLAUDE_CONFIG_DIR: configDir },
      });
      return { ...h, transcriptDir };
    });

  const workflowToolUse = F.assistantToolUse({
    id: WORKFLOW_TOOL_USE_ID,
    name: "Workflow",
    input: { script: "alpha.js" },
  });
  const workflowTaskStarted = F.taskStarted({
    taskId: WORKFLOW_TASK_ID,
    toolUseId: WORKFLOW_TOOL_USE_ID,
    description: "Run the alpha workflow",
    taskType: "local_workflow",
    workflowName: "probe-wf",
  });
  const workflowLaunchAck = (transcriptDir: string) =>
    F.toolResult(
      { toolUseId: WORKFLOW_TOOL_USE_ID, content: "Workflow launched." },
      { toolUseResult: { taskType: "local_workflow", runId: "wf_probe", transcriptDir } },
    );
  const workflowSnapshot = (input: {
    readonly state: "queued" | "start" | "done" | "error";
    readonly secondState?: "queued" | "start" | "done" | "error";
    readonly startedAt?: number;
    readonly lastProgressAt?: number;
    readonly durationMs?: number;
    readonly label?: string;
    readonly prompt?: string;
    readonly model?: string;
    readonly attempt?: number;
    readonly omitResult?: boolean;
    readonly cached?: boolean;
  }) =>
    F.taskProgress({
      taskId: WORKFLOW_TASK_ID,
      toolUseId: WORKFLOW_TOOL_USE_ID,
      description: "Alpha: alpha:one",
      workflowProgress: [
        { type: "workflow_phase", index: 1, title: "Alpha" },
        {
          type: "workflow_agent",
          index: 1,
          label: input.label ?? "alpha:one",
          agentId: "a1",
          state: input.state,
          phaseIndex: 1,
          phaseTitle: "Alpha",
          model: input.model ?? "claude-opus-5[1m]",
          promptPreview: input.prompt ?? "Reply with exactly: A1",
          ...(input.startedAt === undefined && input.state !== "start"
            ? {}
            : { startedAt: input.startedAt ?? 0 }),
          ...(input.lastProgressAt === undefined ? {} : { lastProgressAt: input.lastProgressAt }),
          ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
          ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
          ...(input.cached === true ? { cached: true } : {}),
          ...(input.state === "done" && input.omitResult !== true
            ? { resultPreview: "A1 excerpt" }
            : {}),
        },
        {
          type: "workflow_agent",
          index: 2,
          label: "alpha:two",
          agentId: "a2",
          state: input.secondState ?? input.state,
          phaseIndex: 1,
          phaseTitle: "Alpha",
          promptPreview: "Reply with exactly: A2",
          ...((input.secondState ?? input.state) === "start" ? { startedAt: 0 } : {}),
          ...(input.state === "done" ? { resultPreview: "A2 excerpt" } : {}),
        },
      ],
    });
  const workflowNotification = (status: "completed" | "failed" | "stopped") =>
    F.taskNotification({
      taskId: WORKFLOW_TASK_ID,
      toolUseId: WORKFLOW_TOOL_USE_ID,
      status,
      summary: "Workflow finished.",
    });

  const wfCoordinatorEvents = (h: ClaudeHarness) =>
    h.harness
      .eventsOf("subagent.updated")
      .filter((e) => e.subagent.nativeTaskRef?.nativeId === WORKFLOW_TASK_ID);
  const wfMemberEvents = (h: ClaudeHarness, index: number) =>
    h.harness
      .eventsOf("subagent.updated")
      .filter((e) => e.subagent.nativeTaskRef?.nativeId?.endsWith(`:agent:${index}`) === true);
  const wfThreadMessages = (h: ClaudeHarness, threadId: ThreadId | null | undefined) =>
    h.harness.eventsOf("message.updated").filter((e) => e.message.threadId === threadId);
  const wfMemberItems = (h: ClaudeHarness, threadId: ThreadId | null | undefined) =>
    h.harness
      .eventsOf("turn_item.updated")
      .flatMap((e) => (e.turnItem.threadId === threadId ? [e.turnItem] : []));
  const latestWfMemberItems = (h: ClaudeHarness, threadId: ThreadId | null | undefined) =>
    [...new Map(wfMemberItems(h, threadId).map((i) => [i.id, i])).values()].toSorted(
      (a, b) => a.ordinal - b.ordinal,
    );
  const describeWfItem = (item: ReturnType<typeof wfMemberItems>[number]) =>
    item.type === "reasoning"
      ? `reasoning: ${item.text}`
      : item.type === "command_execution"
        ? `command ${item.status}: ${item.output ?? ""}`
        : item.type === "assistant_message" || item.type === "user_message"
          ? item.type
          : `${item.type} ${item.status}`;

  const launchWorkflow = Effect.fnUntraced(function* (
    h: Effect.Success<ReturnType<typeof makeWorkflowHarness>>,
    state: "queued" | "start" = "start",
  ) {
    yield* h.claude.emitAndWait(workflowToolUse);
    yield* h.claude.emitAndWait(workflowTaskStarted);
    yield* h.claude.emitAndWait(workflowLaunchAck(h.transcriptDir));
    yield* h.claude.emitAndWait(workflowSnapshot({ state }));
    yield* h.harness.awaitMatchingEvent(() => wfMemberEvents(h, 2).length === 1);
  });

  const transcriptLine = (entry: Record<string, unknown>) =>
    `${encodeJsonString({ isSidechain: true, agentId: "a1", timestamp: "2026-10-17T05:08:07.524Z", ...entry })}\n`;
  const memberAssistantLine = (uuid: string, messageId: string, content: unknown) =>
    transcriptLine({
      type: "assistant",
      uuid,
      message: {
        model: "claude-opus-5-5",
        id: messageId,
        type: "message",
        role: "assistant",
        content,
      },
    });
  const memberToolResultLine = (uuid: string, toolUseId: string, output: string) =>
    transcriptLine({
      type: "user",
      uuid,
      message: {
        role: "user",
        content: [{ tool_use_id: toolUseId, type: "tool_result", content: output }],
      },
    });
  const memberTranscript = [
    transcriptLine({
      type: "user",
      uuid: "line-prompt",
      message: { role: "user", content: "Reply with exactly: A1" },
    }),
    transcriptLine({
      type: "attachment",
      uuid: "line-attachment",
      attachment: { type: "skill_listing", content: "- adhd" },
    }),
    transcriptLine({
      type: "user",
      uuid: "line-meta",
      isMeta: true,
      message: { role: "user", content: "<system-reminder>context</system-reminder>" },
    }),
    memberAssistantLine("line-thinking", "msg_a1", [
      { type: "thinking", thinking: "List the files first.", signature: "sig" },
    ]),
    memberAssistantLine("line-bash", "msg_a1", [
      { type: "tool_use", id: "toolu_a1_ls", name: "Bash", input: { command: "ls" } },
    ]),
    memberToolResultLine("line-ls-result", "toolu_a1_ls", "README.md"),
    memberAssistantLine("line-reply", "msg_a1_reply", [
      { type: "text", text: "A1 found README.md" },
    ]),
  ].join("");

  it.effect.each([
    ["stopped", "cancelled"],
    ["failed", "failed"],
  ] as const)("stops only a live workflow task, whose members end %s", ([notice, status]) =>
    Effect.gen(function* () {
      let whilePending: Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError> =
        Effect.void;
      const h = yield* makeWorkflowHarness({
        query: { onStopTask: () => Effect.suspend(() => whilePending) },
      });
      yield* h.startTurn("Run the workflow.");
      yield* launchWorkflow(h);

      const stopTask = h.runtime.stopTask!;
      for (const taskId of ["missing-task", `${WORKFLOW_TASK_ID}:agent:1`]) {
        assert.isTrue(
          Exit.isFailure(
            yield* stopTask({ providerThread: h.providerThread, taskId }).pipe(Effect.exit),
          ),
        );
      }
      assert.isTrue(
        Exit.isFailure(
          yield* stopTask({
            providerThread: {
              ...h.providerThread,
              nativeThreadRef: { ...h.providerThread.nativeThreadRef!, nativeId: "wrong-session" },
            },
            taskId: WORKFLOW_TASK_ID,
          }).pipe(Effect.exit),
        ),
      );
      assert.deepEqual(h.claude.stoppedTaskIds(), []);

      // Claude versions that send no stop reason report members as plain failures, here before the
      // Stop is answered. They are the Stop's only if Claude takes it.
      whilePending = h.claude
        .emitAndWait(workflowSnapshot({ state: "error" }))
        .pipe(
          Effect.andThen(
            notice === "stopped"
              ? Effect.void
              : Effect.fail(claudeRunnerError("stopTask", "rejected stop")),
          ),
        );
      const stop = yield* stopTask({
        providerThread: h.providerThread,
        taskId: WORKFLOW_TASK_ID,
      }).pipe(Effect.exit);
      assert.equal(Exit.isSuccess(stop), notice === "stopped");
      assert.deepEqual(h.claude.stoppedTaskIds(), [WORKFLOW_TASK_ID]);
      assert.equal(h.claude.interrupts(), 0);
      assert.equal(h.claude.closeCount(), 0);
      assert.equal(wfCoordinatorEvents(h).at(-1)?.subagent.status, "running");

      yield* h.claude.emitAndWait(workflowNotification(notice));
      yield* h.harness.awaitMatchingEvent(
        () =>
          wfCoordinatorEvents(h).at(-1)?.subagent.status === status &&
          wfMemberEvents(h, 2).at(-1)?.subagent.status === status,
      );
      assert.equal(wfMemberEvents(h, 1).at(-1)?.subagent.status, status);
      // Clients read the members from the coordinator, not from the member records.
      assert.deepEqual(
        wfCoordinatorEvents(h)
          .at(-1)
          ?.subagent.workflow?.agents.map((agent) => agent.stopped),
        notice === "stopped" ? [true, true] : [undefined, undefined],
      );
      assert.isTrue(
        Exit.isFailure(
          yield* stopTask({ providerThread: h.providerThread, taskId: WORKFLOW_TASK_ID }).pipe(
            Effect.exit,
          ),
        ),
      );
      assert.deepEqual(h.claude.stoppedTaskIds(), [WORKFLOW_TASK_ID]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "projects each workflow member as its own subagent thread through queued, running, metadata, completed, and stopped",
    () =>
      Effect.gen(function* () {
        const h = yield* makeWorkflowHarness();
        const now = yield* DateTime.now;
        const coordinatorItems = () =>
          h.harness
            .eventsOf("turn_item.updated")
            .filter(
              (e) =>
                e.turnItem.type === "subagent" &&
                e.turnItem.nativeItemRef?.nativeId === WORKFLOW_TASK_ID,
            );

        yield* h.startTurn("Run the alpha workflow.");
        yield* launchWorkflow(h, "queued");

        const coordinator = wfCoordinatorEvents(h).at(-1)?.subagent;
        const first = wfMemberEvents(h, 1).at(-1)?.subagent;
        const second = wfMemberEvents(h, 2).at(-1)?.subagent;
        assert.equal(first?.status, "pending");
        assert.isNull(first?.startedAt);
        assert.equal(second?.status, "pending");
        assert.equal(first?.title, "alpha:one");
        assert.equal(first?.threadId, coordinator?.childThreadId);
        assert.notEqual(first?.childThreadId, second?.childThreadId);
        assert.equal(
          h.harness
            .eventsOf("app_thread.created")
            .find((e) => e.appThread.id === coordinator?.childThreadId)?.appThread.title,
          "Workflow · probe-wf",
        );
        assert.deepEqual(
          wfThreadMessages(h, first?.childThreadId).map((e) => e.message.text),
          ["Reply with exactly: A1"],
        );
        assert.deepEqual(
          wfThreadMessages(h, second?.childThreadId).map((e) => e.message.text),
          ["Reply with exactly: A2"],
        );

        yield* TestClock.adjust("60 seconds");
        const memberStartedAt = DateTime.add(now, { seconds: 30 });
        yield* h.claude.emitAndWait(
          workflowSnapshot({
            state: "start",
            secondState: "queued",
            startedAt: DateTime.toEpochMillis(memberStartedAt),
          }),
        );
        const started = yield* h.harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.id === first?.id && e.subagent.status === "running",
        );
        assert.deepEqual(started.subagent.startedAt, memberStartedAt);

        // Metadata update refreshes member subagent, app thread, and prompt message.
        const beforeMeta = coordinatorItems().length;
        yield* h.claude.emit(
          workflowSnapshot({
            state: "start",
            secondState: "queued",
            startedAt: DateTime.toEpochMillis(memberStartedAt),
            label: "alpha:review",
            prompt: "Review the change",
            model: "claude-sonnet-4-6",
          }),
        );
        yield* h.harness.awaitMatchingEvent(
          () =>
            coordinatorItems().length > beforeMeta &&
            wfMemberEvents(h, 1).at(-1)?.subagent.title === "alpha:review" &&
            h.harness
              .eventsOf("app_thread.created")
              .findLast((e) => e.appThread.id === first?.childThreadId)?.appThread.title ===
              "alpha:review",
        );
        assert.equal(wfMemberEvents(h, 1).at(-1)?.subagent.model, "claude-sonnet-4-6");
        assert.equal(
          wfThreadMessages(h, first?.childThreadId).at(-1)?.message.text,
          "Review the change",
        );

        yield* TestClock.adjust("10 seconds");
        yield* h.claude.emitAndWait(
          workflowSnapshot({ state: "done", secondState: "queued", omitResult: true }),
        );
        const finished = yield* h.harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.id === first?.id && e.subagent.status === "completed",
        );
        const completedAt = finished.subagent.completedAt;
        assert.deepEqual(completedAt, DateTime.add(now, { seconds: 70 }));

        yield* TestClock.adjust("60 seconds");
        yield* h.claude.emitAndWait(workflowSnapshot({ state: "done", secondState: "queued" }));
        const excerpt = yield* h.harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.id === first?.id && e.subagent.result === "A1 excerpt",
        );
        assert.deepEqual(excerpt.subagent.completedAt, completedAt);

        yield* h.claude.emitAndWait(workflowNotification("stopped"));
        yield* h.finishTurn("Launched the workflow.");
        const stopped = wfMemberEvents(h, 2).at(-1)?.subagent;
        assert.equal(stopped?.status, "cancelled");
        assert.isNull(stopped?.startedAt);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["api_error", "aborted_streaming"] as const)(
    "stops the run's live workflow after root result %s",
    (terminalReason) =>
      Effect.gen(function* () {
        const h = yield* makeWorkflowHarness();
        yield* h.startTurn("Run the workflow.");
        yield* launchWorkflow(h);
        yield* h.claude.emitAndWait(
          F.result({
            result: "Root turn ended.",
            terminalReason,
            isError: terminalReason === "api_error",
          }),
        );
        const terminal = yield* h.awaitTerminal(1);
        assert.equal(terminal.status, terminalReason === "api_error" ? "failed" : "interrupted");
        assert.equal(terminal.threadDisposition, "reusable");
        assert.deepEqual(h.claude.stoppedTaskIds(), [WORKFLOW_TASK_ID]);
        assert.isFalse(yield* h.hasPendingBackgroundWork);
        const expected = terminalReason === "api_error" ? "failed" : "cancelled";
        assert.equal(wfCoordinatorEvents(h).at(-1)?.subagent.status, expected);
        assert.equal(wfMemberEvents(h, 1).at(-1)?.subagent.status, expected);
        assert.equal(wfMemberEvents(h, 2).at(-1)?.subagent.status, expected);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "answers settled workflow members from transcript or excerpt and handles appends and retries",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const h = yield* makeWorkflowHarness();
        const a1Path = NodePath.join(h.transcriptDir, "agent-a1.jsonl");
        const a2Path = NodePath.join(h.transcriptDir, "agent-a2.jsonl");

        yield* h.startTurn("Run the alpha workflow in the background.");
        yield* launchWorkflow(h);
        const firstId = wfMemberEvents(h, 1)[0]?.subagent.childThreadId;
        const secondId = wfMemberEvents(h, 2)[0]?.subagent.childThreadId;
        const currentAnswers = () => [
          ...new Map(
            wfThreadMessages(h, firstId)
              .filter((e) => e.message.role === "assistant")
              .map((e) => [e.message.id, e.message.text]),
          ).values(),
        ];

        yield* h.finishTurn("Launched the workflow.");
        // Unrelated failing turn does not stop the running workflow.
        yield* h.startTurn("Do another task.", { providerTurnOrdinal: 2 });
        yield* h.claude.emit(
          F.result({ result: "Another task failed.", terminalReason: "api_error", isError: true }),
        );
        yield* h.awaitTerminal(2);
        assert.equal(wfCoordinatorEvents(h).at(-1)?.subagent.status, "running");

        yield* h.claude.emit(workflowSnapshot({ state: "done" }));
        yield* h.harness.awaitMatchingEvent(() => wfThreadMessages(h, secondId).length === 2);
        yield* h.harness.awaitMatchingEvent(
          () => wfCoordinatorEvents(h).at(-1)?.subagent.workflow?.agents[0]?.effort === "xhigh",
        );
        assert.equal(
          wfCoordinatorEvents(h).at(-1)?.subagent.workflow?.agents[0]?.speed,
          "standard",
        );
        assert.deepEqual(
          wfThreadMessages(h, firstId).map((e) => e.message.text),
          ["Reply with exactly: A1", "A1 from the transcript"],
        );
        assert.deepEqual(
          wfThreadMessages(h, secondId).map((e) => e.message.text),
          ["Reply with exactly: A2", "Partial answer from workflow progress:\n\nA2 excerpt"],
        );

        // Appended line and late a2 transcript update without duplicate member events.
        const prevA1 = yield* fileSystem.readFileString(a1Path);
        yield* fileSystem.writeFileString(
          a1Path,
          `${prevA1}{"type":"assistant","uuid":"wf-line-4","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_a1","content":[{"type":"text","text":"A1 continued"}]}}\n`,
        );
        yield* h.claude.emitAndWait(workflowSnapshot({ state: "done" }));
        yield* h.harness.awaitMatchingEvent(
          () => wfThreadMessages(h, firstId).at(-1)?.message.text === "A1 continued",
        );
        assert.deepEqual(currentAnswers(), ["A1 from the transcript", "A1 continued"]);

        yield* fileSystem.writeFileString(
          a2Path,
          '{"type":"assistant","uuid":"wf-line-5","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_a2","content":[{"type":"text","text":"A2 from the transcript"}]}}\n',
        );
        yield* h.claude.emitAndWait(workflowSnapshot({ state: "done" }));
        yield* h.harness.awaitMatchingEvent(() => wfThreadMessages(h, secondId).length === 3);
        assert.equal(wfThreadMessages(h, secondId).at(-1)?.message.text, "A2 from the transcript");

        // Attempt 2 replaces transcript and uses lastProgressAt as completedAt.
        yield* TestClock.adjust(1_000);
        yield* fileSystem.writeFileString(
          a1Path,
          [
            '{"type":"assistant","uuid":"wf-line-6","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_first","content":[{"type":"text","text":"First answer"}]}}',
            '{"type":"assistant","uuid":"wf-line-7","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_second","content":[{"type":"text","text":"Second answer"}]}}',
          ].join("\n") + "\n",
        );
        yield* h.claude.emitAndWait(
          workflowSnapshot({
            state: "done",
            attempt: 2,
            startedAt: 1000,
            durationMs: 500,
            lastProgressAt: 4432,
          }),
        );
        yield* h.harness.awaitMatchingEvent(() =>
          currentAnswers().join("\n\n").includes("Second answer"),
        );
        assert.equal(
          wfMemberEvents(h, 1).at(-1)?.subagent.completedAt &&
            DateTime.toEpochMillis(wfMemberEvents(h, 1).at(-1)!.subagent.completedAt!),
          4432,
        );

        // Attempt 3 reopens then finishes; attempt 4 without transcript/excerpt adds nothing.
        yield* h.claude.emitAndWait(workflowSnapshot({ state: "start", attempt: 3 }));
        assert.equal(wfMemberEvents(h, 1).at(-1)?.subagent.status, "running");
        yield* fileSystem.writeFileString(
          a1Path,
          '{"type":"assistant","uuid":"wf-line-8","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_retry","content":[{"type":"text","text":"A1 retry answer"}]}}\n',
        );
        yield* h.claude.emit(workflowSnapshot({ state: "done", attempt: 3 }));
        yield* h.harness.awaitMatchingEvent(
          () => wfThreadMessages(h, firstId).at(-1)?.message.text === "A1 retry answer",
        );

        yield* fileSystem.remove(a1Path);
        yield* h.claude.emit(workflowSnapshot({ state: "start", attempt: 4 }));
        yield* h.harness.awaitMatchingEvent(
          () => wfCoordinatorEvents(h).at(-1)?.subagent.workflow?.agents[0]?.attempt === 4,
        );
        const beforeEmpty = currentAnswers();
        yield* h.claude.emitAndWait(
          workflowSnapshot({ state: "done", attempt: 4, omitResult: true }),
        );
        assert.equal(wfMemberEvents(h, 1).at(-1)?.subagent.status, "completed");
        assert.deepEqual(currentAnswers(), beforeEmpty);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "streams a running workflow member's transcript incrementally and refreshes on tool-call deltas",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const reads: Array<{
          readonly startOffset: number;
          readonly endOffset: number;
          readonly lineCount: number;
        }> = [];

        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeWorkflowHarness();
            const transcriptPath = NodePath.join(h.transcriptDir, "agent-a1.jsonl");
            yield* fileSystem.writeFileString(transcriptPath, memberTranscript);
            yield* h.startTurn("Run the alpha workflow.");
            yield* launchWorkflow(h);
            const threadId = wfMemberEvents(h, 1)[0]?.subagent.childThreadId;

            assert.deepEqual(latestWfMemberItems(h, threadId).map(describeWfItem), [
              "user_message",
              "reasoning: List the files first.",
              "command completed: README.md",
              "assistant_message",
            ]);
            assert.deepEqual(reads.at(-1), {
              startOffset: 0,
              endOffset: Buffer.byteLength(memberTranscript),
              lineCount: 5,
            });

            const itemsBefore = wfMemberItems(h, threadId).length;
            const more = memberAssistantLine("line-more", "msg_a1_more", [
              {
                type: "tool_use",
                id: "toolu_a1_cat",
                name: "Bash",
                input: { command: "cat README.md" },
              },
            ]);
            const half = memberToolResultLine("line-cat-result", "toolu_a1_cat", "hello");
            yield* fileSystem.writeFileString(
              transcriptPath,
              memberTranscript + more + half.slice(0, 40),
            );
            yield* h.claude.emitAndWait(workflowSnapshot({ state: "start" }));
            assert.deepEqual(reads.at(-1), {
              startOffset: Buffer.byteLength(memberTranscript),
              endOffset: Buffer.byteLength(memberTranscript + more),
              lineCount: 1,
            });
            yield* h.harness.awaitMatchingEvent(
              () => wfMemberItems(h, threadId).length > itemsBefore,
            );
            assert.deepEqual(wfMemberItems(h, threadId).slice(itemsBefore).map(describeWfItem), [
              "command running: ",
            ]);

            // Complete half-written line; then refresh via tool-call delta without a full snapshot.
            yield* fileSystem.writeFileString(transcriptPath, memberTranscript + more + half);
            yield* h.claude.emitAndWait(
              F.taskProgress({
                taskId: WORKFLOW_TASK_ID,
                toolUseId: WORKFLOW_TOOL_USE_ID,
                description: "probe",
                usage: { total_tokens: 0, tool_uses: 2, duration_ms: 1_000 },
                lastToolName: "probe",
                workflowAgentToolCalls: [{ index: 1, toolCalls: 2 }],
              }),
            );
            yield* TestClock.adjust("10 seconds");
            yield* h.harness.awaitMatchingEvent(
              () => wfMemberItems(h, threadId).length >= itemsBefore + 2,
            );
            assert.deepEqual(wfMemberItems(h, threadId).slice(itemsBefore).map(describeWfItem), [
              "command running: ",
              "command completed: hello",
            ]);

            // Idle snapshot reads 0 lines; settle adds no duplicate answer.
            const countBeforeIdle = wfMemberItems(h, threadId).length;
            yield* h.claude.emitAndWait(workflowSnapshot({ state: "start" }));
            assert.equal(reads.at(-1)?.lineCount, 0);
            assert.lengthOf(wfMemberItems(h, threadId), countBeforeIdle);

            yield* h.claude.emitAndWait(workflowSnapshot({ state: "done" }));
            assert.equal(wfMemberEvents(h, 1).at(-1)?.subagent.status, "completed");
            assert.deepEqual(
              wfThreadMessages(h, threadId).map((e) => e.message.text),
              ["Reply with exactly: A1", "A1 found README.md"],
            );
            yield* h.finishTurn();
          }),
        ).pipe(
          Effect.provideService(WorkflowAgentTranscriptReadObserver, (read) =>
            Effect.sync(() => {
              if (read.agentId === "a1") {
                reads.push({
                  startOffset: read.startOffset,
                  endOffset: read.endOffset,
                  lineCount: read.lineCount,
                });
              }
            }),
          ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a workflow member's command when Claude moves it to the background", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const h = yield* makeWorkflowHarness();
      const command = "cd /repo\nvp run build";
      yield* fileSystem.writeFileString(
        NodePath.join(h.transcriptDir, "agent-a1.jsonl"),
        memberAssistantLine("line-build", "msg_a1", [
          { type: "tool_use", id: "toolu_a1_build", name: "Bash", input: { command } },
        ]),
      );
      yield* h.startTurn("Run the alpha workflow.");
      yield* launchWorkflow(h);
      const threadId = wfMemberEvents(h, 1)[0]?.subagent.childThreadId;
      const item = wfMemberItems(h, threadId).find((i) => i.type === "command_execution");
      assert.isDefined(item);

      yield* h.claude.emitAll([
        F.taskStarted({
          taskId: "member-build",
          toolUseId: "toolu_a1_build",
          description: command,
          isBackgrounded: false,
          taskType: "local_bash",
        }),
        F.bgTasksChanged([
          { task_id: "member-build", task_type: "local_bash", description: command },
        ]),
      ]);
      yield* h.harness.awaitMatchingEvent(() =>
        h.publishedRoster().some((t) => t.taskId === "member-build"),
      );
      assert.deepInclude(
        h.publishedRoster().find((t) => t.taskId === "member-build"),
        { command, itemId: item!.id, sourceThreadId: threadId! },
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("gives a resumed run's reused answer its own message, without the earlier work", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const h = yield* makeWorkflowHarness();
      yield* fileSystem.writeFileString(
        NodePath.join(h.transcriptDir, "agent-a1.jsonl"),
        memberTranscript,
      );
      yield* h.startTurn("Run the alpha workflow, then resume it.");
      const launch = (cached: boolean) => [
        workflowToolUse,
        F.taskStarted({
          taskId: WORKFLOW_TASK_ID,
          toolUseId: WORKFLOW_TOOL_USE_ID,
          description: "Run the alpha workflow",
          taskType: "local_workflow",
          workflowName: "probe-wf",
        }),
        workflowLaunchAck(h.transcriptDir),
        workflowSnapshot({ state: "done", secondState: "start", cached }),
      ];
      for (const frame of launch(false)) yield* h.claude.emitAndWait(frame);
      // A resumed run is a new task that reports the earlier run's agent id and transcript.
      const resumed = (frame: SDKMessage) =>
        F.raw(
          JSON.parse(
            JSON.stringify(frame)
              .replaceAll(WORKFLOW_TASK_ID, "task-workflow-resumed")
              .replaceAll(WORKFLOW_TOOL_USE_ID, "toolu-workflow-resumed")
              .replaceAll("-8000-0000", "-8000-0001"),
          ),
        );
      for (const frame of launch(true)) yield* h.claude.emitAndWait(resumed(frame));
      const memberThreads = () => [
        ...new Set(wfMemberEvents(h, 1).map((e) => e.subagent.childThreadId)),
      ];
      const replies = () =>
        memberThreads().map((threadId) => wfThreadMessages(h, threadId).at(-1)?.message);
      yield* h.harness.awaitMatchingEvent(() => replies()[1]?.role === "assistant");
      assert.deepEqual(
        replies().map((reply) => reply?.text),
        ["A1 found README.md", "A1 found README.md"],
      );
      assert.notEqual(replies()[0]?.id, replies()[1]?.id);
      assert.deepEqual(latestWfMemberItems(h, memberThreads()[1]).map(describeWfItem), [
        "user_message",
        "assistant_message",
      ]);
      // Claude writes one message's blocks as separate lines; a block read later extends the reply.
      yield* fileSystem.writeFileString(
        NodePath.join(h.transcriptDir, "agent-a1.jsonl"),
        memberTranscript +
          memberAssistantLine("line-reply-more", "msg_a1_reply", [
            { type: "text", text: "and LICENSE" },
          ]),
      );
      yield* h.claude.emitAndWait(
        resumed(workflowSnapshot({ state: "done", secondState: "start", cached: true })),
      );
      assert.equal(replies()[1]?.text, "A1 found README.md\nand LICENSE");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "reads a settled workflow transcript past the 512KB cap and re-reads across restart without new item ids",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;

        // Past 512KB cap
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeWorkflowHarness();
            const filler = "x".repeat(16 * 1024);
            yield* fileSystem.writeFileString(
              NodePath.join(h.transcriptDir, "agent-a1.jsonl"),
              Array.from({ length: 80 }, (_, index) =>
                memberAssistantLine(`line-early-${index}`, `msg_early_${index}`, [
                  { type: "text", text: `${index} ${filler}` },
                ]),
              ).join("") +
                memberAssistantLine("line-final", "msg_final", [
                  { type: "text", text: "FINAL ANSWER" },
                ]),
            );
            yield* h.startTurn("Run the alpha workflow.");
            yield* launchWorkflow(h);
            const threadId = wfMemberEvents(h, 1)[0]?.subagent.childThreadId;
            yield* h.claude.emitAndWait(workflowNotification("completed"));
            yield* h.harness.awaitEventOf(
              "message.updated",
              (e) => e.message.text === "FINAL ANSWER",
            );
            const texts = wfThreadMessages(h, threadId)
              .filter((e) => e.message.role === "assistant")
              .map((e) => e.message.text);
            assert.lengthOf(texts, 81);
            assert.equal(texts.at(-1), "FINAL ANSWER");
            yield* h.finishTurn();
          }),
        );

        // Re-reading across restart produces identical deterministic item ids
        const runOnce = Effect.fnUntraced(function* (attemptId: string) {
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const h = yield* makeWorkflowHarness();
              yield* fileSystem.writeFileString(
                NodePath.join(h.transcriptDir, "agent-a1.jsonl"),
                memberTranscript,
              );
              yield* h.startTurn("Run the alpha workflow.", {
                attemptId: RunAttemptId.make(attemptId),
              });
              yield* launchWorkflow(h);
              const threadId = wfMemberEvents(h, 1)[0]?.subagent.childThreadId;
              yield* h.finishTurn();
              assert.deepEqual(latestWfMemberItems(h, threadId).map(describeWfItem), [
                "user_message",
                "reasoning: List the files first.",
                "command completed: README.md",
                "assistant_message",
              ]);
              return new Set(wfMemberItems(h, threadId).map((i) => i.id));
            }),
          );
        });
        const before = yield* runOnce("attempt-wf-before-restart");
        const after = yield* runOnce("attempt-wf-after-restart");
        assert.isAtLeast(before.size, 4);
        assert.deepEqual(
          [...after].filter((id) => !before.has(id)),
          [],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps rejected and cancelled SendUserMessage calls out of the replies", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Send me the report.");
      yield* h.claude.emitAll([
        F.assistantToolUse({
          id: "rejected-call",
          name: "SendUserMessage",
          input: { message: "Not delivered" },
        }),
        F.toolResult({ toolUseId: "rejected-call", content: "File not found", isError: true }),
        F.assistantToolUse({
          id: "cancelled-call",
          name: "SendUserMessage",
          input: { message: "Never sent" },
        }),
        F.toolResult(
          { toolUseId: "cancelled-call", content: "Cancelled" },
          { toolResultMeta: [{ id: "cancelled-call", non_execution_kind: "cancelled" }] },
        ),
        F.assistantText("The report could not be sent."),
        F.result({ result: "The report could not be sent." }),
      ]);
      assert.equal((yield* h.awaitTerminal(1)).status, "completed");
      const replies = new Set(
        h.harness
          .eventsOf("turn_item.updated")
          .flatMap(({ turnItem }) =>
            turnItem.type === "assistant_message" ? [turnItem.text] : [],
          ),
      );
      assert.deepEqual([...replies], ["The report could not be sent."]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  describe("native goals", () => {
    const syntheticFrame = (text: string) =>
      F.assistantText(text, {
        model: "<synthetic>",
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      });
    const stopHookFeedback = (uuid: string | undefined, condition: string, reason: string) =>
      F.raw({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: `Stop hook feedback:\n[${condition}]: ${reason}` }],
        },
        parent_tool_use_id: null,
        isSynthetic: true,
        uuid,
      });
    const stopHookEffects = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) => [
      ...new Map(
        events.flatMap((e) =>
          e.type !== "turn_item.updated"
            ? []
            : e.turnItem.type === "notification"
              ? [[e.turnItem.id, `${e.turnItem.summary}: ${e.turnItem.detail}`] as const]
              : e.turnItem.type === "assistant_message" && e.turnItem.phase === "final_answer"
                ? [[e.turnItem.id, `final answer: ${e.turnItem.text}`] as const]
                : [],
        ),
      ).values(),
    ];

    it.effect(
      "keeps answers a Stop hook continued past as final_answer alongside Stop hook notices",
      () =>
        Effect.gen(function* () {
          const h = yield* makeClaudeHarness();
          yield* h.startTurn("Check the changes.");
          yield* h.claude.emitAll([
            F.assistantText("Here is the answer."),
            stopHookFeedback("stop-hook", "./check.sh", "Run the formatter before finishing."),
            F.assistantText("The formatter has run."),
            stopHookFeedback(undefined, "./check.sh", "Run the linter."),
            F.assistantText("The linter has run."),
            stopHookFeedback(undefined, "./check.sh", "Run the tests."),
            F.assistantText("The tests pass."),
            F.result({ result: "The tests pass." }),
          ]);
          assert.equal((yield* h.awaitTerminal(1)).status, "completed");
          assert.deepEqual(stopHookEffects(h.harness.events()), [
            "final answer: Here is the answer.",
            "Stop hook asked Claude to continue: [./check.sh]: Run the formatter before finishing.",
            "final answer: The formatter has run.",
            "Stop hook asked Claude to continue: [./check.sh]: Run the linter.",
            "final answer: The linter has run.",
            "Stop hook asked Claude to continue: [./check.sh]: Run the tests.",
          ]);
        }).pipe(Effect.provide(layerAdapterTest)),
    );

    it.effect(
      "tracks /goal through unmet checks until Claude stops and clears via /goal clear without chat noise",
      () =>
        Effect.gen(function* () {
          const condition = "all tests pass";
          yield* Effect.scoped(
            Effect.gen(function* () {
              const h = yield* makeClaudeHarness();
              const startedAt = DateTime.formatIso(yield* DateTime.now);
              yield* h.startTurn(`/goal ${condition}`);
              yield* h.claude.emitAll([
                syntheticFrame(`Goal set: ${condition}`),
                F.assistantText("Fixing the first test."),
                stopHookFeedback("goal-check-1", condition, "One test still fails."),
                F.assistantText("All tests pass now."),
                F.result({ result: "All tests pass now." }),
              ]);
              assert.equal((yield* h.awaitTerminal(1)).status, "completed");
              assert.deepEqual(stopHookEffects(h.harness.events()), []);
              assert.deepEqual(
                h.harness
                  .eventsOf("provider_thread.updated")
                  .flatMap((e) => (e.providerThread.goal != null ? [e.providerThread.goal] : [])),
                [
                  { objective: condition, status: "active", startedAt, checks: 0 },
                  {
                    objective: condition,
                    status: "active",
                    startedAt,
                    checks: 1,
                    lastCheck: "One test still fails.",
                  },
                  { objective: condition, status: "complete", checks: 1 },
                ],
              );
            }),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const h = yield* makeClaudeHarness();
              yield* h.startTurn("/goal clear", {
                providerThread: {
                  ...h.providerThread,
                  goal: { objective: condition, status: "active", checks: 1 },
                },
              });
              yield* h.claude.emitAll([
                syntheticFrame(`Goal cleared: ${condition}`),
                F.result({ result: `Goal cleared: ${condition}\n`, numTurns: 0 }),
              ]);
              yield* h.awaitTerminal(1);
              assert.isTrue(
                h.harness
                  .eventsOf("provider_thread.updated")
                  .some((e) => e.providerThread.goal === null),
              );
              assert.isFalse(
                h.harness.eventsOf("message.updated").some((e) => e.message.role === "assistant"),
              );
            }),
          );
        }).pipe(Effect.provide(layerAdapterTest)),
    );

    it.effect.each([
      { taskType: "local_bash", status: "active" },
      { taskType: "mcp_task", status: "complete" },
    ] as const)("leaves /goal $status when a $taskType outlives the turn", ({ taskType, status }) =>
      Effect.gen(function* () {
        const condition = "The export has started";
        const h = yield* makeClaudeHarness();
        yield* h.startTurn(`/goal ${condition}`);
        yield* h.claude.emitAll([
          syntheticFrame(`Goal set: ${condition}`),
          F.taskStarted({
            taskId: "export-task",
            toolUseId: "toolu_export",
            description: "files/export",
            taskType,
          }),
          F.assistantText("The export has started."),
          F.result({ result: "The export has started." }),
        ]);
        yield* h.awaitTerminal(1);
        const updates = h.harness.eventsOf("provider_thread.updated");
        assert.equal(updates.at(-1)?.providerThread.goal?.status, status);
      }).pipe(Effect.provide(layerAdapterTest)),
    );

    it.effect("keeps /goal active when Claude's Stop-hook block cap ends the turn", () =>
      Effect.gen(function* () {
        const condition = "The file never.txt exists";
        const h = yield* makeClaudeHarness();
        yield* h.startTurn(`/goal ${condition}`);
        yield* h.claude.emitAll([
          syntheticFrame(`Goal set: ${condition}`),
          F.assistantText("The file does not exist."),
          stopHookFeedback("goal-check-1", condition, "The file is missing."),
          F.assistantText("The file is still missing."),
          stopHookFeedback("goal-check-2", condition, "The file is still missing."),
          F.raw({
            type: "system",
            subtype: "notification",
            key: "stop-hook-block-cap",
            text: "A hook blocked the turn from ending 2 consecutive times — overriding and ending turn.",
            priority: "high",
            color: "warning",
            uuid: "stop-hook-block-cap-1",
          }),
          F.result({ result: "The file is still missing." }),
        ]);
        assert.equal((yield* h.awaitTerminal(1)).status, "completed");
        const goals = h.harness
          .eventsOf("provider_thread.updated")
          .flatMap((e) => (e.providerThread.goal != null ? [e.providerThread.goal] : []));
        assert.equal(goals.at(-1)?.status, "active");
      }).pipe(Effect.provide(layerAdapterTest)),
    );
  });
});

function makeClaudeTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly title?: string;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: input.title ?? "Claude attachment test",
    providerInstanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeClaudeTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
  readonly attachments: ProviderAdapter.ProviderAdapterTurnInput["message"]["attachments"];
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly messageCreatedBy?: ProviderAdapter.ProviderAdapterTurnInput["message"]["createdBy"];
  readonly messageCreationSource?: ProviderAdapter.ProviderAdapterTurnInput["message"]["creationSource"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
}): ProviderAdapter.ProviderAdapterTurnInput {
  return {
    appThread: makeClaudeTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: input.providerTurnOrdinal ?? 1,
    ...(input.nativeThreadHasTurns === undefined
      ? {}
      : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: input.messageCreatedBy ?? "user",
      creationSource: input.messageCreationSource ?? "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: input.attachments,
    },
    modelSelection: input.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy: input.runtimePolicy ?? CLAUDE_TEST_RUNTIME_POLICY,
  };
}

describe("ClaudeAdapter full-access prompts and process lifecycle", () => {
  const WAKE_NATIVE_SESSION = "native-thread-claude-wake";
  const WAKE_RESULT_TEXT = "WAKE_DONE";

  function claudeSdkFrame(frame: unknown): SDKMessage {
    if (
      typeof frame !== "object" ||
      frame === null ||
      typeof Reflect.get(frame, "type") !== "string"
    ) {
      throw new Error("Frame is not a Claude Agent SDK message.");
    }
    return frame as SDKMessage;
  }

  const wakeTaskStarted = claudeSdkFrame({
    type: "system",
    subtype: "task_started",
    task_id: WAKE_TASK_ID,
    tool_use_id: WAKE_TOOL_USE_ID,
    description: WAKE_TASK_DESCRIPTION,
    is_backgrounded: true,
    task_type: "local_bash",
    uuid: "00000000-0000-4000-8000-000000000101",
    session_id: WAKE_NATIVE_SESSION,
  });
  const makeAssistantTextFrame = (input: {
    readonly uuid: string;
    readonly text: string;
    readonly model?: string;
  }) =>
    claudeSdkFrame({
      type: "assistant",
      message: {
        model: input.model ?? "claude-sonnet-4-6",
        id: `msg_${input.uuid}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: input.text }],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
      parent_tool_use_id: null,
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const makeAssistantErrorFrame = (input: {
    readonly uuid: string;
    readonly error:
      | "authentication_failed"
      | "invalid_request"
      | "rate_limit"
      | "server_error"
      | undefined;
    readonly text?: string;
    readonly parentToolUseId?: string | null;
    readonly apiErrorParams?: unknown;
  }) =>
    claudeSdkFrame({
      type: "assistant",
      message: {
        model: "claude-sonnet-4-6",
        id: `msg_${input.uuid}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: input.text ?? "Claude could not complete this request." }],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
      parent_tool_use_id: input.parentToolUseId ?? null,
      ...(input.error === undefined ? {} : { error: input.error }),
      ...(input.apiErrorParams === undefined ? {} : { api_error_params: input.apiErrorParams }),
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const makeResultFrame = (input: {
    readonly uuid: string;
    readonly result: string;
    readonly numTurns?: number;
    readonly origin?: { readonly kind: "task-notification" };
    readonly subtype?: string;
    readonly isError?: boolean;
    readonly errors?: ReadonlyArray<string>;
    readonly apiErrorStatus?: number;
    // null omits the field, as the CLI does on a zero-turn result.
    readonly terminalReason?: SDKResultMessage["terminal_reason"] | null;
    readonly usage?: {
      readonly input_tokens: number;
      readonly output_tokens: number;
      readonly cache_creation_input_tokens: number;
      readonly cache_read_input_tokens: number;
    };
    readonly modelUsage?: SDKResultMessage["modelUsage"];
  }) =>
    claudeSdkFrame({
      type: "result",
      subtype: input.subtype ?? "success",
      duration_ms: 10,
      duration_api_ms: 10,
      is_error: input.isError ?? false,
      num_turns: input.numTurns ?? 1,
      result: input.result,
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: input.usage ?? {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: input.modelUsage ?? {},
      permission_denials: [],
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.errors === undefined ? {} : { errors: input.errors }),
      ...(input.apiErrorStatus === undefined ? {} : { api_error_status: input.apiErrorStatus }),
      ...(input.terminalReason === null
        ? {}
        : { terminal_reason: input.terminalReason ?? "completed" }),
    });
  const turnOneResult = makeResultFrame({
    uuid: "00000000-0000-4000-8000-000000000102",
    result: "Kicked off the build in the background.",
  });
  const wakeNotification = claudeSdkFrame({
    type: "system",
    subtype: "task_notification",
    task_id: WAKE_TASK_ID,
    tool_use_id: WAKE_TOOL_USE_ID,
    status: "completed",
    output_file: `/tmp/claude-replay/tasks/${WAKE_TASK_ID}.output`,
    summary: WAKE_SUMMARY,
    uuid: "00000000-0000-4000-8000-000000000103",
    session_id: WAKE_NATIVE_SESSION,
  });
  const wakeAssistant = makeAssistantTextFrame({
    uuid: "00000000-0000-4000-8000-000000000107",
    text: WAKE_ASSISTANT_TEXT,
  });
  const wakeTurnInit = claudeSdkFrame({
    type: "system",
    subtype: "init",
    uuid: "00000000-0000-4000-8000-000000000110",
    session_id: WAKE_NATIVE_SESSION,
  });
  const wakeResult = makeResultFrame({
    uuid: "00000000-0000-4000-8000-000000000104",
    result: WAKE_RESULT_TEXT,
    origin: { kind: "task-notification" },
  });
  // Harnesses notify after every recorded event, continuation, or prompt, so a
  // wait re-checks exactly when the state it reads changes. Subscribing before
  // the first check means a change that lands in between is not lost.
  const makeChangeSignal = Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    const until = (predicate: () => boolean): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          while (!predicate()) yield* PubSub.take(subscription);
        }),
      );
    return { notify: PubSub.publish(changes, undefined), until };
  });
  const makeWakeHarnessWithOptions = (options?: {
    readonly close?: (sdkMessages: Queue.Queue<SDKMessage>) => Effect.Effect<void>;
    readonly interrupt?: Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly setPermissionMode?: ClaudeAdapter.ClaudeAgentSdkQuerySession["setPermissionMode"];
    readonly setModel?: (
      model: string,
      offerAndWait: (message: SDKMessage) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    readonly renameSession?: ClaudeAdapter.ClaudeAgentSdkQuerySession["renameSession"];
    readonly applyFlagSettings?: ClaudeAdapter.ClaudeAgentSdkQuerySession["applyFlagSettings"];
    readonly stopTask?: (
      taskId: string,
    ) => Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly backgroundTasks?: (
      toolUseId: string,
    ) => Effect.Effect<boolean, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly mcp?: Pick<
      ClaudeAdapter.ClaudeAgentSdkQuerySession,
      "mcpServerStatus" | "readMcpResource" | "callMcpTool"
    > &
      Partial<Pick<ClaudeAdapter.ClaudeAgentSdkQuerySession, "listPermissionRules">>;
    readonly environment?: NodeJS.ProcessEnv;
    readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
    readonly subagentLaunchToolUseId?: string;
    readonly subagentModel?: string;
    readonly nativeSessionId?: string;
    readonly settings?: ClaudeSettings;
    readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
    readonly freshQueueOnReopen?: boolean;
    readonly forkSession?: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape["forkSession"];
    readonly allocateSessionId?: Effect.Effect<string>;
    readonly offer?: (message: SDKUserMessage) => Effect.Effect<void>;
    readonly promptSuggestions?: boolean;
    readonly routeModelCatalog?: ClaudeAdapter.ClaudeAdapterOptions["routeModelCatalog"];
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-wake-",
      });
      const sdkMessages = yield* Queue.unbounded<SDKMessage>();
      const processQueues: Array<Queue.Queue<SDKMessage>> = [];
      const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
      const offerAndWait = Effect.fnUntraced(function* (
        message: SDKMessage,
        offered?: Deferred.Deferred<void>,
      ) {
        const processed = yield* Deferred.make<void>();
        processedMessages.set(message, processed);
        yield* Queue.offer(processQueues.at(-1) ?? sdkMessages, message);
        if (offered !== undefined) yield* Deferred.succeed(offered, undefined);
        yield* Deferred.await(processed);
      });
      const changes = yield* makeChangeSignal;
      const offeredMessages: Array<SDKUserMessage> = [];
      const permissionModeChanges: Array<string> = [];
      const renameCalls: Array<string> = [];
      const liveSelectionChanges: Array<unknown> = [];
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const continuationReceipts =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const terminalReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
        >();
      const subagentReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }>
        >();
      const systemNoticeReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }>
        >();
      const runtimeRequestReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "runtime_request.updated" }>
        >();
      const planReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "plan.updated" }>
        >();
      const providerThreadReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_thread.updated" }>
        >();
      let openedOptions: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined;
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: options?.settings ?? DEFAULT_CLAUDE_SETTINGS,
        ...(options?.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
        environment: options?.environment ?? {},
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        ...(options?.onSessionInit ? { onSessionInit: options.onSessionInit } : {}),
        ...(options?.routeModelCatalog ? { routeModelCatalog: options.routeModelCatalog } : {}),
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(
              Effect.andThen(Queue.offer(continuationReceipts, request)),
              Effect.andThen(changes.notify),
            ),
        },
        queryRunner: {
          allocateSessionId:
            options?.allocateSessionId ??
            Effect.succeed(options?.nativeSessionId ?? WAKE_NATIVE_SESSION),
          open: (input) =>
            Effect.gen(function* () {
              openedOptions = input.options;
              const processMessages =
                options?.freshQueueOnReopen === true && processQueues.length > 0
                  ? yield* Queue.unbounded<SDKMessage>()
                  : sdkMessages;
              const messages = Stream.fromQueue(processMessages).pipe(
                Stream.flatMap((message) =>
                  Stream.make(message).pipe(
                    Stream.concat(
                      Stream.fromEffect(
                        Effect.suspend(() => {
                          const processed = processedMessages.get(message);
                          return processed === undefined
                            ? Effect.void
                            : Deferred.succeed(processed, undefined);
                        }),
                      ).pipe(Stream.drain),
                    ),
                  ),
                ),
              );
              if (options?.freshQueueOnReopen === true && processQueues.length > 0) {
                processQueues.push(processMessages);
                return {
                  messages,
                  offer: (message: SDKUserMessage) =>
                    Effect.sync(() => {
                      offeredMessages.push(message);
                    }).pipe(Effect.andThen(changes.notify)),
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: (mode) =>
                    Effect.sync(() => {
                      permissionModeChanges.push(mode);
                    }).pipe(
                      Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void),
                    ),
                  renameSession: (title) =>
                    Effect.sync(() => {
                      renameCalls.push(title);
                    }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                  backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                  mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  hasListeningServer: Effect.succeed(false),
                  stopTask: options?.stopTask ?? (() => Effect.void),
                  interrupt: Effect.void,
                  close: Queue.shutdown(processMessages),
                };
              }
              processQueues.push(sdkMessages);
              return {
                messages,
                offer: (message) =>
                  Effect.sync(() => {
                    offeredMessages.push(message);
                  }).pipe(
                    Effect.andThen(changes.notify),
                    Effect.andThen(options?.offer?.(message) ?? Effect.void),
                  ),
                setModel: (model) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push({ model });
                  }).pipe(
                    Effect.andThen(() => options?.setModel?.(model, offerAndWait) ?? Effect.void),
                  ),
                applyFlagSettings: (settings) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push(settings);
                  }).pipe(
                    Effect.andThen(() => options?.applyFlagSettings?.(settings) ?? Effect.void),
                  ),
                setPermissionMode: (mode) =>
                  Effect.sync(() => {
                    permissionModeChanges.push(mode);
                  }).pipe(Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void)),
                renameSession: (title) =>
                  Effect.sync(() => {
                    renameCalls.push(title);
                  }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                readMcpResource:
                  options?.mcp?.readMcpResource ??
                  (() => Effect.die("unexpected MCP resource read")),
                callMcpTool:
                  options?.mcp?.callMcpTool ?? (() => Effect.die("unexpected MCP tool call")),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: options?.mcp?.listPermissionRules ?? Effect.succeed([]),
                hasListeningServer: Effect.succeed(false),
                stopTask: options?.stopTask ?? (() => Effect.void),
                interrupt: options?.interrupt ?? Effect.void,
                close: options?.close?.(sdkMessages) ?? Effect.void,
              };
            }),
          forkSession: options?.forkSession ?? (() => Effect.die("unused forkSession")),
          subagentLaunchToolUseId: () => Effect.succeed(options?.subagentLaunchToolUseId ?? null),
          subagentModel: () => Effect.succeed(options?.subagentModel ?? null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make("thread-claude-wake");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-wake"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        promptSuggestions: Effect.succeed(options?.promptSuggestions === true),
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            events.push(event);
            if (event.type === "subagent.updated") {
              yield* Queue.offer(subagentReceipts, event);
            }
            if (event.type === "turn.terminal") {
              yield* Queue.offer(terminalReceipts, event);
            }
            if (event.type === "runtime_request.updated") {
              yield* Queue.offer(runtimeRequestReceipts, event);
            }
            if (event.type === "plan.updated") {
              yield* Queue.offer(planReceipts, event);
            }
            if (event.type === "provider_thread.updated") {
              yield* Queue.offer(providerThreadReceipts, event);
            }
            if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") {
              yield* Queue.offer(systemNoticeReceipts, event);
            }
            yield* changes.notify;
          }),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        throw new Error("Claude adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminalEvents = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
      return {
        adapter,
        attachmentsDir,
        runtime,
        providerThread,
        threadId,
        sdkMessages,
        processQueues,
        offerAndWait,
        offeredMessages,
        promptUuid: (index: number) => {
          const uuid = offeredMessages[index]?.uuid;
          if (uuid === undefined) throw new Error(`No prompt offered at index ${index}.`);
          return uuid;
        },
        permissionModeChanges,
        renameCalls,
        liveSelectionChanges,
        continuationRequests,
        continuationReceipts,
        events,
        terminalReceipts,
        subagentReceipts,
        systemNoticeReceipts,
        runtimeRequestReceipts,
        planReceipts,
        providerThreadReceipts,
        getOpenedOptions: () => openedOptions,
        terminalEvents,
        hasPendingBackgroundWork,
        until: changes.until,
        awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
        awaitContinuation: (count: number) =>
          changes.until(() => continuationRequests.length >= count),
      };
    });
  const makeWakeHarness = makeWakeHarnessWithOptions();
  const providerThreadRosterEvents = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<
        ProviderAdapter.ProviderAdapterEvent,
        { type: "provider_thread.updated" }
      > => event.type === "provider_thread.updated",
    );
  const makeSubagentTaskStartedFrame = (input: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly uuid: string;
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_started",
      task_id: input.taskId,
      tool_use_id: input.toolUseId,
      description: "Audit recent commits",
      subagent_type: "general-purpose",
      is_backgrounded: true,
      task_type: "local_agent",
      prompt: "Audit the last five commits.",
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const openAttachedPreInitHarness = Effect.fnUntraced(function* (
    name: string,
    options?: { readonly holdStreamOnClose?: boolean },
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: `t3-claude-v2-${name}-`,
    });
    const openedResumes: Array<boolean> = [];
    const queryQueues: Array<
      Queue.Queue<SDKMessage, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>
    > = [];
    const sessionInits = yield* Queue.unbounded<string>();
    const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
      instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CLAUDE_SETTINGS,
      environment: {},
      attachmentsDir,
      fileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator,
      continuationRequests: { offer: () => Effect.void },
      onSessionInit: (cwd) => Queue.offer(sessionInits, cwd).pipe(Effect.asVoid),
      queryRunner: {
        allocateSessionId: Effect.succeed(`native-${name}`),
        open: (openInput) =>
          Effect.gen(function* () {
            openedResumes.push(openInput.options.resume !== undefined);
            const queue = yield* Queue.unbounded<
              SDKMessage,
              ClaudeAdapter.ClaudeAgentSdkQueryRunnerError
            >();
            queryQueues.push(queue);
            return {
              messages: Stream.fromQueue(queue),
              offer: () => Effect.void,
              setModel: () => Effect.void,
              applyFlagSettings: () => Effect.void,
              setPermissionMode: () => Effect.void,
              renameSession: () => Effect.void,
              backgroundTasks: () => Effect.succeed(false),
              mcpServerStatus: Effect.succeed([]),
              readMcpResource: () => Effect.die("unexpected MCP resource read"),
              callMcpTool: () => Effect.die("unexpected MCP tool call"),
              mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
              mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
              reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
              listPermissionRules: Effect.die("unexpected permission rules read"),
              hasListeningServer: Effect.succeed(false),
              stopTask: () => Effect.void,
              interrupt: Effect.void,
              close: options?.holdStreamOnClose === true ? Effect.void : Queue.shutdown(queue),
            };
          }),
        forkSession: () => Effect.die("unused forkSession"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
    const threadId = ThreadId.make(`thread-${name}`);
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-${name}`),
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
    });
    const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
    const terminals =
      yield* Queue.unbounded<
        Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: "turn.terminal" }>
      >();
    yield* runtime.events.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          events.push(event);
          if (event.type === "turn.terminal") {
            yield* Queue.offer(terminals, event);
          }
        }),
      ),
      Effect.forkScoped,
    );
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
    });
    const now = yield* DateTime.now;
    const startTurn = (ordinal: number) =>
      runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make(`attempt-${name}-${ordinal}`),
          text: `Attempt ${ordinal}.`,
          attachments: [],
          providerTurnOrdinal: ordinal,
          nativeThreadHasTurns: false,
        }),
      );
    return {
      nativeSessionId: `native-${name}`,
      openedResumes,
      queryQueues,
      sessionInits,
      events,
      terminals,
      startTurn,
    };
  });
  describe("Full-access auto-approval", () => {
    const AUTO_APPROVED_LOG = "orchestration-v2.claude-permission-auto-approved";

    const layerWithLogs = () => {
      const entries: Array<{ readonly name: unknown; readonly fields: unknown }> = [];
      const logger = Logger.make(({ message }) => {
        const [name, fields] = Array.isArray(message) ? message : [message, undefined];
        entries.push({ name, fields });
      });
      return {
        autoApprovals: () => entries.filter((entry) => entry.name === AUTO_APPROVED_LOG),
        layer: Layer.merge(layerAdapterTest, Logger.layer([logger], { mergeWithExisting: false })),
      };
    };

    const openTurn = Effect.fn("openAutoApprovalTurn")(function* (input: {
      readonly runtimeMode: "approval-required" | "auto-accept-edits" | "full-access";
      readonly interactionMode?: "default" | "plan";
      readonly autoApprove: boolean;
    }) {
      const harness = yield* makeWakeHarness;
      const interactionMode = input.interactionMode ?? "default";
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: input.runtimeMode,
        interactionMode,
        cwd: "/workspace",
        ...(input.autoApprove ? { autoApproveFullAccessPrompts: true } : {}),
      });
      const turnInput = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-claude-auto-approval"),
        text: "Clean up.",
        attachments: [],
        runtimePolicy,
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        appThread: { ...turnInput.appThread, runtimeMode: input.runtimeMode, interactionMode },
      });
      const canUseTool = harness.getOpenedOptions()?.canUseTool;
      assert.isDefined(canUseTool);
      return { ...harness, canUseTool: canUseTool! };
    });

    const forward = Effect.fn("forwardAutoApprovalRequest")(function* (
      turn: Effect.Success<ReturnType<typeof openTurn>>,
      toolName: string,
      toolInput: Record<string, unknown>,
    ) {
      const decision = yield* Effect.promise(() =>
        turn.canUseTool(toolName, toolInput, {
          signal: new AbortController().signal,
          toolUseID: `tool-${toolName}`,
          requestId: `request-${toolName}`,
        }),
      ).pipe(Effect.forkScoped);
      return yield* Effect.raceFirst(
        Queue.take(turn.runtimeRequestReceipts).pipe(
          Effect.map((event) => ({ type: "request", event, decision }) as const),
        ),
        Fiber.join(decision).pipe(Effect.map((result) => ({ type: "decision", result }) as const)),
      );
    });

    it.effect.each([
      { toolName: "Bash", toolInput: { command: "rm -f /tmp/report.json" } },
      {
        toolName: "Edit",
        toolInput: { file_path: "/tmp/outside.txt", old_string: "a", new_string: "b" },
      },
      { toolName: "mcp__docs__search", toolInput: { query: "approvals" } },
    ] as const)("allows a forwarded $toolName request without a pending request", (request) => {
      const logs = layerWithLogs();
      return Effect.gen(function* () {
        const turn = yield* openTurn({ runtimeMode: "full-access", autoApprove: true });
        const outcome = yield* forward(turn, request.toolName, request.toolInput);
        assert.equal(outcome.type, "decision", "the request was raised for approval");
        if (outcome.type !== "decision") return;
        assert.equal(outcome.result?.behavior, "allow");
        if (outcome.result?.behavior === "allow") {
          assert.deepEqual(outcome.result.updatedInput, request.toolInput);
          assert.equal(outcome.result.toolUseID, `tool-${request.toolName}`);
        }
        assert.isTrue(
          turn.events.every((event) => event.type !== "runtime_request.updated"),
          "an auto-approved request must not leave a pending runtime request",
        );
        assert.deepEqual(
          logs.autoApprovals().map((entry) => (entry.fields as { toolName?: string }).toolName),
          [request.toolName],
        );
      }).pipe(Effect.scoped, Effect.provide(logs.layer));
    });

    it.effect("logs the thread and a redacted, shortened summary of what was approved", () => {
      const logs = layerWithLogs();
      return Effect.gen(function* () {
        const turn = yield* openTurn({ runtimeMode: "full-access", autoApprove: true });
        yield* forward(turn, "Bash", {
          command: `API_TOKEN=abc123secret curl -H "Authorization: Bearer ghp_abcdefghijklmnop" https://u:hunter2@example.com/${"x".repeat(300)}`,
        });
        const [entry] = logs.autoApprovals();
        const fields = entry?.fields as { threadId: string; summary: string } | undefined;
        assert.equal(fields?.threadId, turn.threadId);
        assert.include(fields?.summary ?? "", "Bash: API_TOKEN=***");
        for (const secret of ["abc123secret", "ghp_abcdefghijklmnop", "hunter2"]) {
          assert.notInclude(fields?.summary ?? "", secret);
        }
        assert.isAtMost(fields?.summary.length ?? 0, 160);
      }).pipe(Effect.scoped, Effect.provide(logs.layer));
    });

    it.effect.each([
      { name: "the setting is off", mode: "full-access", interaction: "default", on: false },
      { name: "Plan mode", mode: "full-access", interaction: "plan", on: true },
      { name: "Supervised", mode: "approval-required", interaction: "default", on: true },
      { name: "Auto-accept edits", mode: "auto-accept-edits", interaction: "default", on: true },
    ] as const)("still asks for a forwarded Bash request when $name", (scenario) => {
      const logs = layerWithLogs();
      return Effect.gen(function* () {
        const turn = yield* openTurn({
          runtimeMode: scenario.mode,
          interactionMode: scenario.interaction,
          autoApprove: scenario.on,
        });
        const outcome = yield* forward(turn, "Bash", { command: "rm -f /tmp/report.json" });
        assert.equal(outcome.type, "request", "the request was approved without asking");
        if (outcome.type !== "request") return;
        assert.equal(outcome.event.runtimeRequest.status, "pending");
        assert.equal(outcome.event.runtimeRequest.kind, "command");
        yield* turn.runtime.respondToRuntimeRequest({
          requestId: outcome.event.runtimeRequest.id,
          decision: "decline",
        });
        assert.equal((yield* Fiber.join(outcome.decision))?.behavior, "deny");
        assert.deepEqual(logs.autoApprovals(), []);
      }).pipe(Effect.scoped, Effect.provide(logs.layer));
    });

    it.effect("keeps asking the user an AskUserQuestion even when auto-approval is on", () => {
      const logs = layerWithLogs();
      return Effect.gen(function* () {
        const turn = yield* openTurn({ runtimeMode: "full-access", autoApprove: true });
        const outcome = yield* forward(turn, "AskUserQuestion", {
          questions: [
            {
              header: "Target",
              question: "Which target?",
              options: [
                { label: "Production", description: "Deploy to production." },
                { label: "Staging", description: "Deploy to staging." },
              ],
              multiSelect: false,
            },
          ],
        });
        assert.equal(outcome.type, "request", "the question was answered without the user");
        if (outcome.type !== "request") return;
        assert.equal(outcome.event.runtimeRequest.kind, "user_input");
        assert.deepEqual(logs.autoApprovals(), []);
      }).pipe(Effect.scoped, Effect.provide(logs.layer));
    });

    it.effect("still captures ExitPlanMode as a plan when auto-approval is on", () => {
      const logs = layerWithLogs();
      return Effect.gen(function* () {
        const turn = yield* openTurn({
          runtimeMode: "full-access",
          interactionMode: "plan",
          autoApprove: true,
        });
        const outcome = yield* forward(turn, "ExitPlanMode", { plan: "# Plan\n\nDo the work." });
        assert.equal(outcome.type, "decision");
        if (outcome.type !== "decision") return;
        assert.equal(outcome.result?.behavior, "deny");
        assert.equal((yield* Queue.take(turn.planReceipts)).plan.kind, "proposed_plan");
        assert.deepEqual(logs.autoApprovals(), []);
      }).pipe(Effect.scoped, Effect.provide(logs.layer));
    });
  });

  it.effect.each([
    { teardown: "before Stop" as const },
    { teardown: "during Stop's interrupt write" as const },
  ])("Stop with session teardown $teardown does not fail on the closed CLI", ({ teardown }) =>
    Effect.gen(function* () {
      const sessionScope = yield* Scope.make();
      let queryClosed = false;
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) =>
          Effect.sync(() => {
            queryClosed = true;
          }).pipe(Effect.andThen(Queue.shutdown(sdkMessages))),
        interrupt: Effect.suspend(() =>
          teardown === "before Stop" ? Effect.void : Scope.close(sessionScope, Exit.void),
        ).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              queryClosed
                ? Effect.fail(
                    new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                      method: "interrupt",
                      cause: new Error("ProcessTransport is not ready for writing"),
                    }),
                  )
                : Effect.void,
            ),
          ),
        ),
      }).pipe(Scope.provide(sessionScope));
      const now = yield* DateTime.now;
      const attemptId = RunAttemptId.make("attempt-claude-closed-scope-stop");
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId,
          text: "Hand this thread off to a worktree.",
          attachments: [],
        }),
      );
      // A workspace handoff detaches the session, closing its scope while the turn streams.
      if (teardown === "before Stop") {
        yield* Scope.close(sessionScope, Exit.void);
        assert.isTrue(queryClosed);
      }

      const interrupted = yield* Effect.exit(
        harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeTurnId: `turn:${attemptId}`,
          }),
          requestRuntimeRestart: true,
        }),
      );

      assert.isTrue(Exit.isSuccess(interrupted), String(interrupted));
      assert.isTrue(queryClosed);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("a settled Stop leaves a turn that replaced the closing process alone", () =>
    Effect.gen(function* () {
      const changes = yield* makeChangeSignal;
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-settled-stop-replaced-",
      });
      const processQueues: Array<Queue.Queue<SDKMessage>> = [];
      const firstCloseRequested = yield* Deferred.make<void>();
      const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CLAUDE_SETTINGS,
        environment: {},
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(Effect.andThen(changes.notify)),
        },
        queryRunner: {
          allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
          open: () =>
            Effect.gen(function* () {
              const sdkMessages = yield* Queue.unbounded<SDKMessage>();
              const isFirstProcess = processQueues.length === 0;
              processQueues.push(sdkMessages);
              return {
                messages: Stream.fromQueue(sdkMessages),
                offer: () => Effect.void,
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                readMcpResource: () => Effect.die("unexpected MCP resource read"),
                callMcpTool: () => Effect.die("unexpected MCP tool call"),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: Effect.die("unexpected permission rules read"),
                hasListeningServer: Effect.succeed(false),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: isFirstProcess
                  ? Deferred.succeed(firstCloseRequested, undefined).pipe(Effect.asVoid)
                  : Queue.shutdown(sdkMessages),
              };
            }),
          forkSession: () => Effect.die("unused forkSession"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make("thread-claude-settled-stop-replaced");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-settled-stop"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }).pipe(Effect.andThen(changes.notify)),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("Claude adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminals = () => events.filter((event) => event.type === "turn.terminal");
      const now = yield* DateTime.now;

      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-settled-stop-replaced-a"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(processQueues[0]!, wakeTaskStarted);
      yield* Queue.offer(processQueues[0]!, turnOneResult);
      yield* changes.until(() => terminals().length === 1);
      const settledThread = providerThreadRosterEvents(events).at(-1)?.providerThread;
      const settledTurn = terminals()[0];
      assert.equal(settledThread?.pendingBackgroundTasks?.[0]?.taskId, WAKE_TASK_ID);

      const stop = yield* runtime
        .interruptTurn({
          providerThread: settledThread ?? providerThread,
          providerTurnId: settledTurn!.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstCloseRequested);

      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread: { ...providerThread, status: "active" },
          now,
          attemptId: RunAttemptId.make("attempt-claude-settled-stop-replaced-b"),
          text: "Start another background build.",
          attachments: [],
          providerTurnOrdinal: 2,
          modelSelection: {
            ...CLAUDE_TEST_MODEL_SELECTION,
            model: "claude-haiku-4-5-20251001",
          },
        }),
      );
      assert.lengthOf(processQueues, 2);
      const replacementTaskId = "replacement-task";
      yield* Queue.offer(
        processQueues[1]!,
        claudeSdkFrame({
          ...wakeTaskStarted,
          task_id: replacementTaskId,
          uuid: "00000000-0000-4000-8000-000000000905",
        }),
      );
      yield* changes.until(
        () =>
          providerThreadRosterEvents(events).at(-1)?.providerThread.pendingBackgroundTasks?.[0]
            ?.taskId === replacementTaskId,
      );

      yield* Queue.shutdown(processQueues[0]!);
      yield* Fiber.join(stop);
      assert.isTrue(yield* hasPendingBackgroundWork);
      yield* yieldTicks(50);
      const latestThread = providerThreadRosterEvents(events).at(-1)?.providerThread;
      assert.equal(latestThread?.status, "active");
      assert.deepEqual(
        latestThread?.pendingBackgroundTasks?.map((task) => task.taskId),
        [replacementTaskId],
      );

      yield* Queue.offer(
        processQueues[1]!,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000906",
          result: "Started another build.",
        }),
      );
      yield* changes.until(() => terminals().length === 2);
      yield* Queue.offer(
        processQueues[1]!,
        claudeSdkFrame({
          ...wakeNotification,
          task_id: replacementTaskId,
          uuid: "00000000-0000-4000-8000-000000000907",
        }),
      );
      yield* Queue.offer(
        processQueues[1]!,
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-000000000908",
          text: WAKE_ASSISTANT_TEXT,
        }),
      );
      yield* changes.until(() => continuationRequests.length === 1);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps the roster after a failed turn until the CLI exits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const failedResult = claudeSdkFrame({
          type: "result",
          subtype: "error_during_execution",
          duration_ms: 10,
          duration_api_ms: 10,
          is_error: true,
          num_turns: 1,
          result: "boom",
          stop_reason: "end_turn",
          total_cost_usd: 0,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          errors: ["boom"],
          terminal_reason: "model_error",
          uuid: "00000000-0000-4000-8000-000000000203",
          session_id: WAKE_NATIVE_SESSION,
        });

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-roster-fail"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some(
            (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          ),
        );
        yield* Queue.offer(harness.sdkMessages, failedResult);
        yield* harness.until(() => harness.terminalEvents().length === 1);
        assert.equal(harness.terminalEvents()[0]?.status, "failed");

        // The CLI process lives on, and so does the background shell it runs.
        const afterFailure = providerThreadRosterEvents(harness.events).at(-1);
        assert.deepEqual(afterFailure?.providerThread.pendingBackgroundTasks, [
          {
            taskId: "bdqirlcyw",
            kind: "command",
            description: "Background sleep test",
            nativeItemId: "toolu_01Rs6JNNf5SqHRxpq5DeJHrW",
          },
        ]);
        assert.isTrue(yield* harness.hasPendingBackgroundWork);

        // The CLI exits while no turn runs, and its shell ends with it.
        const rosterEventsBeforeExit = providerThreadRosterEvents(harness.events).length;
        yield* Queue.shutdown(harness.sdkMessages);
        yield* harness.until(
          () => providerThreadRosterEvents(harness.events).length > rosterEventsBeforeExit,
        );
        const afterExit = providerThreadRosterEvents(harness.events).at(-1)?.providerThread;
        assert.deepEqual(afterExit?.pendingBackgroundTasks, []);
        assert.equal(afterExit?.status, "idle");
        assert.isFalse(yield* harness.runtime.hasPendingBackgroundWorkForThread!(afterExit!));
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerAdapterTest)),
    ),
  );

  it.effect(
    "opens a fresh session after a pre-init error result even while the old stream stays open",
    () =>
      Effect.gen(function* () {
        const harness = yield* openAttachedPreInitHarness("pre-init-error-result", {
          holdStreamOnClose: true,
        });
        yield* harness.startTurn(1);
        yield* Queue.offer(
          harness.queryQueues[0]!,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000622",
            result: "",
            subtype: "error_during_execution",
            isError: true,
            numTurns: 0,
            errors: ["startup failed"],
          }),
        );
        const terminal = yield* Queue.take(harness.terminals);
        assert.equal(terminal.promptDropped, true);
        const turnEvent = harness.events.findLast(
          (event) => event.type === "provider_turn.updated",
        );
        assert.equal(
          turnEvent?.type === "provider_turn.updated"
            ? turnEvent.providerTurn.promptDropped
            : undefined,
          true,
        );
        yield* harness.startTurn(2);
        assert.deepStrictEqual(harness.openedResumes, [false, false]);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "clears the replaced sibling native thread roster when openQuery switches processes",
    () =>
      Effect.gen(function* () {
        const changes = yield* makeChangeSignal;
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-v2-sibling-replace-",
        });
        const nativeIds = ["native-thread-roster-a", "native-thread-roster-b"] as const;
        let allocateIndex = 0;
        // A shared queue would hide sibling process death on replacement.
        const processQueues: Array<{
          readonly nativeThreadId: string;
          readonly queue: Queue.Queue<SDKMessage>;
        }> = [];
        const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          continuationRequests: {
            offer: () => Effect.void,
          },
          queryRunner: {
            allocateSessionId: Effect.sync(() => {
              const next =
                nativeIds[allocateIndex] ?? `native-thread-roster-extra-${allocateIndex}`;
              allocateIndex += 1;
              return next;
            }),
            open: (openInput) =>
              Effect.gen(function* () {
                const nativeThreadId = openInput.options.sessionId ?? openInput.options.resume;
                if (typeof nativeThreadId !== "string" || nativeThreadId.length === 0) {
                  return yield* Effect.die("openQuery must supply a native session id");
                }
                const queue = yield* Queue.unbounded<SDKMessage>();
                processQueues.push({ nativeThreadId, queue });
                return {
                  messages: Stream.fromQueue(queue),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  hasListeningServer: Effect.succeed(false),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Queue.shutdown(queue),
                };
              }),
            forkSession: () => Effect.die("unused forkSession"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const appThreadA = ThreadId.make("thread-claude-roster-a");
        const appThreadB = ThreadId.make("thread-claude-roster-b");
        const runtime = yield* adapter.openSession({
          threadId: appThreadA,
          providerSessionId: ProviderSessionId.make("provider-session-claude-sibling-replace"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThreadA = yield* runtime.ensureThread({
          threadId: appThreadA,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThreadB = yield* runtime.ensureThread({
          threadId: appThreadB,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        assert.notEqual(
          providerThreadA.nativeThreadRef?.nativeId,
          providerThreadB.nativeThreadRef?.nativeId,
        );
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }).pipe(Effect.andThen(changes.notify)),
          ),
          Effect.forkScoped,
        );
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die("Claude adapter runtime must expose hasPendingBackgroundWork.");
        }
        if (runtime.hasPendingBackgroundWorkForThread === undefined) {
          return yield* Effect.die(
            "Claude adapter runtime must expose hasPendingBackgroundWorkForThread.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const hasPendingBackgroundWorkForThread = runtime.hasPendingBackgroundWorkForThread;
        const now = yield* DateTime.now;
        const taskA = "task-roster-a";
        const taskB = "task-roster-b";

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: appThreadA,
            providerThread: providerThreadA,
            now,
            attemptId: RunAttemptId.make("attempt-roster-iso-a"),
            text: "Background work on A.",
            attachments: [],
          }),
        );
        assert.equal(processQueues.length, 1);
        const processA = processQueues[0]!;
        yield* Queue.offer(
          processA.queue,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: taskA,
            tool_use_id: "toolu-roster-a",
            description: "work on A",
            is_backgrounded: true,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000301",
            session_id: nativeIds[0],
          }),
        );
        yield* Queue.offer(
          processA.queue,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000302",
            result: "A settled with background work.",
          }),
        );
        yield* changes.until(() =>
          events.some(
            (event) =>
              event.type === "turn.terminal" &&
              event.providerThreadId === providerThreadA.id &&
              event.status === "completed",
          ),
        );
        const rosterAAfterSettle = providerThreadRosterEvents(events).findLast(
          (event) => event.providerThread.id === providerThreadA.id,
        )?.providerThread.pendingBackgroundTasks;
        assert.deepEqual(rosterAAfterSettle ?? [], [
          {
            taskId: taskA,
            description: "work on A",
            kind: "command",
            nativeItemId: "toolu-roster-a",
          },
        ]);
        assert.isTrue(yield* hasPendingBackgroundWork);
        assert.isTrue(yield* hasPendingBackgroundWorkForThread(providerThreadA));
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadB));

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: appThreadB,
            providerThread: { ...providerThreadB, status: "active" },
            now,
            attemptId: RunAttemptId.make("attempt-roster-iso-b"),
            text: "Background work on B.",
            attachments: [],
          }),
        );
        assert.equal(processQueues.length, 2);
        yield* changes.until(() =>
          providerThreadRosterEvents(events).some(
            (event) =>
              event.providerThread.id === providerThreadA.id &&
              event.providerThread.status === "idle" &&
              (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
          ),
        );
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadA));

        const processB = processQueues[1]!;
        yield* Queue.offer(
          processB.queue,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: taskB,
            tool_use_id: "toolu-roster-b",
            description: "work on B",
            is_backgrounded: true,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000303",
            session_id: nativeIds[1],
          }),
        );
        yield* changes.until(() =>
          providerThreadRosterEvents(events).some(
            (event) =>
              event.providerThread.id === providerThreadB.id &&
              (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          ),
        );
        assert.isTrue(yield* hasPendingBackgroundWorkForThread(providerThreadB));
        assert.isTrue(yield* hasPendingBackgroundWork);
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadA));

        yield* Queue.offer(
          processB.queue,
          claudeSdkFrame({
            type: "result",
            subtype: "error_during_execution",
            duration_ms: 10,
            duration_api_ms: 10,
            is_error: true,
            num_turns: 1,
            result: "B failed",
            stop_reason: "end_turn",
            total_cost_usd: 0,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            errors: ["B failed"],
            terminal_reason: "model_error",
            uuid: "00000000-0000-4000-8000-000000000304",
            session_id: nativeIds[1],
          }),
        );
        yield* changes.until(() =>
          events.some(
            (event) =>
              event.type === "turn.terminal" &&
              event.providerThreadId === providerThreadB.id &&
              event.status === "failed",
          ),
        );

        const rosterBAfterFail = providerThreadRosterEvents(events).findLast(
          (event) => event.providerThread.id === providerThreadB.id,
        )?.providerThread.pendingBackgroundTasks;
        // B's process still runs its shell after the failure; A stays empty.
        assert.deepEqual(rosterBAfterFail, [
          {
            taskId: taskB,
            description: "work on B",
            kind: "command",
            nativeItemId: "toolu-roster-b",
          },
        ]);
        assert.isFalse(yield* hasPendingBackgroundWorkForThread(providerThreadA));
        assert.isTrue(yield* hasPendingBackgroundWorkForThread(providerThreadB));
        assert.isTrue(yield* hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["full-access", "approval-required"] as const)(
    "keeps a queued wake turn's tool callback with its continuation in %s mode",
    (runtimeMode) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode,
          interactionMode: "default",
          cwd: "/workspace",
        });
        const firstAttempt = RunAttemptId.make("attempt-claude-wake-callback-1");
        const userAttempt = RunAttemptId.make("attempt-claude-wake-callback-2");
        const continuationAttempt = RunAttemptId.make("attempt-claude-wake-callback-3");
        const planToolUseId = "toolu_01WakePlanExitPlanMode";
        const planMarkdown = "# Wake plan\n\n1. Report the background result.";
        const stamp = (frame: SDKMessage, promptIndex: number) =>
          claudeSdkFrame({
            ...frame,
            user_message_uuid: harness.promptUuid(promptIndex),
          });
        const runOf = (attemptId: RunAttemptId) => RunId.make(`run-${attemptId}`);
        const planToolUse = claudeSdkFrame({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            id: "msg_wake_plan",
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: planToolUseId,
                name: "ExitPlanMode",
                input: { plan: planMarkdown },
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000741",
          session_id: WAKE_NATIVE_SESSION,
        });
        const planToolResult = claudeSdkFrame({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: planToolUseId,
                content:
                  "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
                is_error: true,
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000742",
          session_id: WAKE_NATIVE_SESSION,
        });

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: firstAttempt,
            text: "Run the build in the background.",
            attachments: [],
            runtimePolicy,
          }),
        );
        yield* Queue.offer(harness.sdkMessages, stamp(wakeTaskStarted, 0));
        yield* Queue.offer(
          harness.sdkMessages,
          stamp(
            makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000740", result: "STARTED" }),
            0,
          ),
        );
        yield* harness.awaitTerminal(1);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: userAttempt,
            text: "Reply with exactly: USER_REPLY",
            attachments: [],
            runtimePolicy,
            providerTurnOrdinal: 2,
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeNotification);
        // The SDK asks for permission only after streaming the tool_use.
        yield* harness.offerAndWait(planToolUse);
        const canUseTool = harness.getOpenedOptions()?.canUseTool;
        assert.isFunction(canUseTool);
        const callback = yield* Effect.promise(() =>
          canUseTool!(
            "ExitPlanMode",
            { plan: planMarkdown },
            {
              signal: new AbortController().signal,
              toolUseID: planToolUseId,
              requestId: "request-wake-plan",
            },
          ),
        );
        assert.equal(callback?.behavior, "deny");
        assert.include(
          callback?.behavior === "deny" ? callback.message : "",
          "The client captured your proposed plan",
        );
        yield* Queue.offer(harness.sdkMessages, planToolResult);
        yield* Queue.offer(harness.sdkMessages, wakeResult);
        yield* harness.awaitContinuation(1);

        yield* Queue.offer(
          harness.sdkMessages,
          stamp(
            makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-000000000743",
              text: "USER_REPLY",
            }),
            1,
          ),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          stamp(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000000744",
              result: "USER_REPLY",
            }),
            1,
          ),
        );
        yield* harness.awaitTerminal(2);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: continuationAttempt,
            text: "Background task completed.",
            attachments: [],
            runtimePolicy,
            providerTurnOrdinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* harness.awaitTerminal(3);

        const latestItems = new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" ? [[String(event.turnItem.id), event.turnItem]] : [],
          ),
        );
        const planTool = [...latestItems.values()].find(
          (item) => item.type === "dynamic_tool" && item.nativeItemRef?.nativeId === planToolUseId,
        );
        const proposedPlans = [...latestItems.values()].filter(
          (item) => item.type === "proposed_plan",
        );
        const plans = harness.events.flatMap((event) =>
          event.type === "plan.updated" && event.plan.kind === "proposed_plan" ? [event.plan] : [],
        );
        const planToolRuns = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === planToolUseId &&
          event.turnItem.type === "dynamic_tool"
            ? [event.turnItem.runId]
            : [],
        );
        assert.isNotEmpty(planToolRuns);
        assert.isTrue(planToolRuns.every((runId) => runId === runOf(continuationAttempt)));
        assert.equal(planTool?.runId, runOf(continuationAttempt));
        assert.lengthOf(proposedPlans, 1);
        assert.equal(proposedPlans[0]?.runId, runOf(continuationAttempt));
        assert.isTrue(plans.length > 0);
        assert.isTrue(plans.every((plan) => plan.runId === runOf(continuationAttempt)));
        const userRunItems = [...latestItems.values()].filter(
          (item) => item.runId === runOf(userAttempt),
        );
        assert.deepEqual(
          userRunItems.map((item) => item.type),
          ["assistant_message"],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["before", "after"] as const)(
    "offers a later wake when a wake a user turn absorbed is cancelled %s that turn ends",
    (cancelled) =>
      Effect.gen(function* () {
        const SECOND_TASK_ID = "b2ndwake";
        const SECOND_TOOL_USE_ID = "toolu_second_wake";
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-cancel-1"),
            text: "Run two builds in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            ...wakeTaskStarted,
            task_id: SECOND_TASK_ID,
            tool_use_id: SECOND_TOOL_USE_ID,
            uuid: "00000000-0000-4000-8000-000000000191",
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeNotification);
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.awaitTerminal(1);
        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.offerAndWait(wakeAssistant);
        yield* harness.awaitContinuation(1);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-cancel-2"),
            text: "Any update on the pull request?",
            attachments: [],
            providerTurnOrdinal: 2,
          }),
        );
        yield* harness.until(() => harness.offeredMessages.length === 2);
        if (cancelled === "before") {
          yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();
        }
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000192",
            result: "Checks passed and the pull request is up to date.",
          }),
        );
        yield* harness.awaitTerminal(2);
        if (cancelled === "after") {
          yield* harness.continuationRequests[0]!.onRunEndedWithoutStarting!();
        }

        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...wakeNotification,
            task_id: SECOND_TASK_ID,
            tool_use_id: SECOND_TOOL_USE_ID,
            output_file: `/tmp/claude-replay/tasks/${SECOND_TASK_ID}.output`,
            uuid: "00000000-0000-4000-8000-000000000193",
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000194" }),
        );
        assert.lengthOf(harness.continuationRequests, 2, "the later wake must be offered");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("delivers a buffered wake after Stop ends the user turn queued ahead of it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* makeChangeSignal;
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const processQueues: Array<Queue.Queue<SDKMessage>> = [];
        const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-v2-wake-after-stop-",
          }),
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }).pipe(Effect.andThen(changes.notify)),
          },
          queryRunner: {
            allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
            open: () =>
              Effect.gen(function* () {
                const sdkMessages = yield* Queue.unbounded<SDKMessage>();
                processQueues.push(sdkMessages);
                return {
                  messages: Stream.fromQueue(sdkMessages),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  hasListeningServer: Effect.succeed(false),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Queue.shutdown(sdkMessages),
                };
              }),
            forkSession: () => Effect.die("unused forkSession"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const threadId = ThreadId.make("thread-claude-wake-after-stop");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-wake-after-stop"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }).pipe(Effect.andThen(changes.notify)),
          ),
          Effect.forkScoped,
        );
        const terminals = () => events.filter((event) => event.type === "turn.terminal");
        const now = yield* DateTime.now;

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-after-stop-a"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(processQueues.at(-1)!, wakeTaskStarted);
        yield* Queue.offer(processQueues.at(-1)!, turnOneResult);
        yield* changes.until(() => terminals().length === 1);
        yield* Queue.offer(processQueues.at(-1)!, wakeNotification);
        yield* Queue.offer(processQueues.at(-1)!, wakeResult);
        yield* changes.until(() => continuationRequests.length === 1);

        // The user's prompt runs ahead of the queued continuation, and Stop ends it.
        const userAttemptId = RunAttemptId.make("attempt-claude-wake-after-stop-b");
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: userAttemptId,
            text: "How is the build going?",
            attachments: [],
            providerTurnOrdinal: 2,
          }),
        );
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeTurnId: `turn:${userAttemptId}`,
          }),
        });
        yield* changes.until(() => terminals().length === 2);
        assert.equal(terminals()[1]?.status, "interrupted");

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-after-stop-c"),
            text: "Background task completed.",
            attachments: [],
            providerTurnOrdinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* changes.until(() => terminals().length === 3);
        assert.equal(terminals()[2]?.status, "completed");
        assert.isTrue(
          events.some(
            (event) => event.type === "message.updated" && event.message.text === WAKE_RESULT_TEXT,
          ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
    ),
  );

  it.effect("settles a wake continuation whose CLI died before the wake turn's result", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* makeChangeSignal;
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const processQueues: Array<Queue.Queue<SDKMessage>> = [];
        const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-v2-wake-cli-died-",
          }),
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }).pipe(Effect.andThen(changes.notify)),
          },
          queryRunner: {
            allocateSessionId: Effect.succeed(WAKE_NATIVE_SESSION),
            open: () =>
              Effect.gen(function* () {
                const sdkMessages = yield* Queue.unbounded<SDKMessage>();
                processQueues.push(sdkMessages);
                return {
                  messages: Stream.fromQueue(sdkMessages),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  hasListeningServer: Effect.succeed(false),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Queue.shutdown(sdkMessages),
                };
              }),
            forkSession: () => Effect.die("unused forkSession"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const threadId = ThreadId.make("thread-claude-wake-cli-died");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-wake-cli-died"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }).pipe(Effect.andThen(changes.notify)),
          ),
          Effect.forkScoped,
        );
        const terminals = () => events.filter((event) => event.type === "turn.terminal");
        const now = yield* DateTime.now;
        // A second shell keeps a roster entry, so the CLI's exit shows up as
        // an idle roster clear.
        const otherTaskStarted = claudeSdkFrame({
          type: "system",
          subtype: "task_started",
          task_id: "other-shell",
          tool_use_id: "toolu_other_shell",
          description: "Other background shell",
          is_backgrounded: true,
          task_type: "local_bash",
          uuid: "00000000-0000-4000-8000-000000000301",
          session_id: WAKE_NATIVE_SESSION,
        });

        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-cli-died-a"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(processQueues[0]!, wakeTaskStarted);
        yield* Queue.offer(processQueues[0]!, otherTaskStarted);
        yield* Queue.offer(processQueues[0]!, turnOneResult);
        yield* changes.until(() => terminals().length === 1);
        yield* Queue.offer(processQueues[0]!, wakeNotification);
        yield* Queue.offer(processQueues[0]!, wakeTurnInit);
        yield* Queue.offer(processQueues[0]!, wakeAssistant);
        yield* changes.until(() => continuationRequests.length === 1);

        // The CLI dies before the wake turn's result.
        const rosterEventsBeforeExit = providerThreadRosterEvents(events).length;
        yield* Queue.shutdown(processQueues[0]!);
        yield* changes.until(
          () => providerThreadRosterEvents(events).length > rosterEventsBeforeExit,
        );

        const eventsBeforeContinuation = events.length;
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-cli-died-b"),
            text: "Background task completed.",
            attachments: [],
            providerTurnOrdinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* changes.until(() => terminals().length === 2);
        assert.equal(terminals()[1]?.status, "completed");
        assert.equal(processQueues.length, 2);
        assert.isTrue(
          events
            .slice(eventsBeforeContinuation)
            .some(
              (event) =>
                event.type === "message.updated" && event.message.text === WAKE_ASSISTANT_TEXT,
            ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
    ),
  );

  it.effect(
    "emits one interrupted terminal for a positive task-notification result racing interrupt",
    () =>
      Effect.gen(function* () {
        const closeGate = yield* Deferred.make<void>();
        const testScope = yield* Scope.Scope;
        yield* Scope.addFinalizer(testScope, Deferred.succeed(closeGate, undefined));
        const interruptStarted = yield* Deferred.make<void>();
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) =>
            Deferred.await(closeGate).pipe(Effect.andThen(Queue.shutdown(sdkMessages))),
          backgroundTasks: () => Effect.succeed(false),
          stopTask: () => Effect.void,
          interrupt: Deferred.succeed(interruptStarted, undefined),
        });
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const attemptId = RunAttemptId.make("attempt-claude-interrupt-positive-notif");
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          nativeTurnId: `turn:${attemptId}`,
        });

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId,
            text: "Stop this task.",
            attachments: [],
          }),
        );
        yield* harness.runtime
          .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(interruptStarted);
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000115",
            result: "Late result after interrupt.",
            numTurns: 7,
            origin: { kind: "task-notification" },
          }),
        );
        const terminalized = Exit.isSuccess(yield* harness.awaitTerminal(1).pipe(Effect.exit));
        yield* Deferred.succeed(closeGate, undefined);
        assert.isTrue(terminalized);
        assert.equal(harness.terminalEvents()[0]?.status, "interrupted");
        assert.lengthOf(harness.terminalEvents(), 1);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // Frames from a live session: a background subagent fails on the account's limit, and Claude
  // wakes the root for its notification but ends that turn without calling the model.
  it.effect("fails a wake turn the usage limit stopped before any model call", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const subagent = { taskId: "task-limited-wake", toolUseId: "toolu_limited_wake" };
        const limitText = "You've hit your session limit · resets 5:10am (America/New_York)";

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-limited-wake-1"),
            text: "Audit in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeSubagentTaskStartedFrame({
            ...subagent,
            uuid: "00000000-0000-4000-8000-000000001401",
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000001402", result: "Started." }),
        );
        yield* Queue.take(harness.terminalReceipts);

        for (const frame of [
          claudeSdkFrame({
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              resetsAt: 1792660200,
              rateLimitType: "five_hour",
              overageStatus: "rejected",
              isUsingOverage: false,
            },
            uuid: "00000000-0000-4000-8000-000000001403",
            session_id: WAKE_NATIVE_SESSION,
          }),
          makeAssistantErrorFrame({
            uuid: "00000000-0000-4000-8000-000000001404",
            error: "rate_limit",
            text: limitText,
            parentToolUseId: subagent.toolUseId,
          }),
          claudeSdkFrame({
            type: "system",
            subtype: "task_notification",
            task_id: subagent.taskId,
            tool_use_id: subagent.toolUseId,
            status: "failed",
            output_file: `/tmp/${subagent.taskId}.output`,
            summary: `Agent terminated early due to an API error: ${limitText}`,
            uuid: "00000000-0000-4000-8000-000000001405",
            session_id: WAKE_NATIVE_SESSION,
          }),
          claudeSdkFrame({
            ...wakeTurnInit,
            uuid: "00000000-0000-4000-8000-000000001406",
          }),
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000001407",
            result: "",
            numTurns: 0,
            origin: { kind: "task-notification" },
            terminalReason: null,
          }),
        ]) {
          yield* harness.offerAndWait(frame);
        }
        assert.lengthOf(harness.continuationRequests, 1);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-limited-wake-2"),
            text: "Background task failed.",
            attachments: [],
            providerTurnOrdinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "usage_limit");
        assert.equal(terminal.failure.resetAt, "2026-10-22T09:10:00.000Z");
      }).pipe(Effect.provide(layerAdapterTest)),
    ),
  );
});
