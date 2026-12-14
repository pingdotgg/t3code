import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type ChatAttachment, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import {
  OrchestrationV2Command,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTask, ScheduledTaskError } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";
import * as DateTime from "effect/DateTime";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { McpAttachmentInput } from "./attachment/input.ts";
import { McpSchema, McpServer, Tool } from "effect/ai";
import { FetchHttpClient } from "effect/http";

import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
} from "../../orchestration-v2/Orchestrator.ts";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as UpdateDrain from "../../cloud/updateDrain.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { originalDemandId } from "../../orchestration-v2/demandId.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as CommandRunner from "../../commandRunner/CommandRunner.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as RepoConcurrencyAdmission from "../../peer/RepoConcurrencyAdmission.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as MemoryAdmission from "../../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { advertisedJsonSchema } from "../advertisedJsonSchema.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import { dispatchFailure } from "../threadAccess.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";
import * as AttachmentReferences from "./attachment/references.ts";
import { ThreadToolkit } from "./thread/tools.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkBack from "../../peer/PeerLinkBack.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import { SettlementRequests } from "../../peer/SettlementRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as SharedSettings from "../../sharedSettings/SharedSettings.ts";
import { MCP_TOOLKITS } from "../toolkits.testkit.ts";

const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provide(NodeServices.layer),
);

const layerOrchestratorMcpServer = ({
  threads = Layer.mock(ThreadManagement.ThreadManagementService)({}),
  scheduledTasks = Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  projects = Layer.mock(ProjectService.ProjectService)({}),
}: {
  readonly threads?: Layer.Layer<ThreadManagement.ThreadManagementService>;
  readonly scheduledTasks?: Layer.Layer<ScheduledTaskService.ScheduledTaskService>;
  readonly projects?: Layer.Layer<ProjectService.ProjectService>;
} = {}) =>
  layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(threads),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(MemoryAdmission.layerTest()),
    Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
    Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
    Layer.provide(scheduledTasks),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(SettlementRequests)({}),
        Layer.mock(PeerLinkBack.PeerLinkBack)({}),
        Layer.mock(SharedSettings.SharedSettings)({}),
      ),
    ),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(projects),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(
      Layer.merge(
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
      ),
    ),
  );

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";

const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);
const decodeThreadSearchResult = Schema.decodeUnknownEffect(
  ThreadToolkit.tools.t3_thread_search.successSchema,
);

const codexWithEffort: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-28T00:00:00.000Z",
  models: [
    {
      slug: "gpt-5",
      name: "gpt-5",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
};

const layerThreadToolkit = McpHttpServer.layerThreadToolkit.pipe(
  Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([codexWithEffort]),
    }),
  ),
  Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
  Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
      Layer.mock(SettlementRequests)({}),
      Layer.mock(PeerLinkBack.PeerLinkBack)({}),
      Layer.mock(SharedSettings.SharedSettings)({}),
    ),
  ),
  Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
  // Tool analytics read the registry whenever one is present.
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  ),
  Layer.provide(NodeServices.layer),
);

const threadId = ThreadId.make("mcp-core-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("mcp-core-environment"),
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

it.effect("checks capability through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      ),
    ),
  ),
);

it.effect(
  "an answered question reports already answered, and an agent's answer is marked its own",
  () => {
    const shell = McpToolAccessTestkit.liveThreadShell(threadId);
    const requestId = RuntimeRequestId.make("answered-question");
    const pendingId = RuntimeRequestId.make("pending-question");
    const projection = McpToolAccessTestkit.idleThreadProjection(shell);
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const question = (id: RuntimeRequestId, status: "pending" | "resolved") => ({
      request: {
        id,
        nodeId: NodeId.make("root"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status,
        responseCapability: { type: "message" as const },
        createdAt: shell.createdAt,
        resolvedAt: status === "resolved" ? shell.updatedAt : null,
        ...(status === "resolved" ? { answers: { size: "large" } } : {}),
      },
      item: {
        id: TurnItemId.make(`${id}-item`),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: status === "resolved" ? ("completed" as const) : ("running" as const),
        title: null,
        startedAt: shell.createdAt,
        completedAt: status === "resolved" ? shell.updatedAt : null,
        updatedAt: shell.updatedAt,
        type: "user_input_request" as const,
        requestId: id,
        questions: [],
      },
    });
    const questions = [question(requestId, "resolved"), question(pendingId, "pending")];
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const respond = (id: string) =>
        server
          .callTool({
            name: "t3_pending_request",
            arguments: { action: "respond", requestId: id, answers: { size: "large" } },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      expect(declaredFailure(yield* respond(requestId))).toMatchObject({
        code: "invalid_request",
        message: "The user-input request was already answered.",
      });
      expect(declaredFailure(yield* respond("missing-question"))).toMatchObject({
        code: "invalid_request",
        message: "The pending user-input request was not found.",
      });
      expect(dispatched).toEqual([]);
      expect((yield* respond(pendingId)).isError).toBe(false);
      expect(dispatched).toMatchObject([
        { type: "runtime-request.respond", requestId: pendingId, answeredByAgent: true },
      ]);
    }).pipe(
      Effect.provide(
        layerThreadToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(shell),
              getProjectThreadRecords: () =>
                Effect.succeed({
                  ...projection,
                  runtimeRequests: questions.map((entry) => entry.request),
                  turnItems: questions.map((entry) => entry.item),
                }),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  return { sequence: 3, storedEvents: [] };
                }),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect("t3_queue shows a held queue and sends every queue command the composer can", () => {
  const heldThreadId = ThreadId.make("held-queue-thread");
  const shell = McpToolAccessTestkit.liveThreadShell(heldThreadId, { activeRunId: null });
  const heldRunId = RunId.make("held-run");
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const queueCommandTypes = new Set(
    OrchestrationV2Command.members
      .map((member) => member.fields.type.literal)
      .filter((type) => /^queued?[.-]/.test(type)),
  );
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const queue = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_queue", arguments: { threadId: heldThreadId, ...args } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    expect((yield* queue({ action: "list" })).structuredContent).toMatchObject({
      items: [{ queuedRunId: heldRunId }],
      held: true,
    });
    for (const args of [
      { action: "resume" },
      { action: "resume", queuedRunId: heldRunId },
      { action: "edit", queuedRunId: heldRunId, text: "Edited" },
      { action: "reorder", queuedRunId: heldRunId, beforeRunId: null },
      { action: "promote_to_steer", queuedRunId: heldRunId, targetRunId: RunId.make("active") },
      { action: "cancel", queuedRunId: heldRunId },
    ]) {
      expect((yield* queue(args)).isError).toBe(false);
    }
    expect(dispatched.slice(0, 2)).toEqual([
      {
        type: "queue.resume",
        threadId: heldThreadId,
        commandId: expect.any(String),
        respectRepoCapHold: true,
      },
      {
        type: "queued-run.start",
        threadId: heldThreadId,
        runId: heldRunId,
        commandId: expect.any(String),
        respectRepoCapHold: true,
      },
    ]);
    // A queue command added to the contract fails here until agents can send it too.
    expect(new Set(dispatched.map((command) => command.type))).toEqual(queueCommandTypes);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            ...McpToolAccessTestkit.threadRecordsFromShell((id) =>
              Effect.succeed(
                id === heldThreadId ? shell : McpToolAccessTestkit.liveThreadShell(id),
              ),
            ),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...McpToolAccessTestkit.idleThreadProjection(shell),
                runs: [
                  {
                    id: heldRunId,
                    ordinal: 2,
                    status: "queued",
                    queueHeld: true,
                    userMessageId: "held-message",
                  } as never,
                ],
                messages: [{ id: "held-message", text: "Background command finished." } as never],
              }),
            getMessagesById: () =>
              Effect.succeed(
                new Map([
                  [
                    MessageId.make("held-message"),
                    { id: "held-message", text: "Background command finished." } as never,
                  ],
                ]),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 3, storedEvents: [] };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "t3_queue refuses resume under the orchestrator lock when a repo-cap-held send commits between the MCP read and dispatch",
  () => {
    const raceThreadId = ThreadId.make("repo-cap-resume-race-thread");
    const raceStartThreadId = ThreadId.make("repo-cap-start-race-thread");
    const raceProjectId = ProjectId.make("project:repo-cap-resume-race");
    const codexInstanceId = ProviderInstanceId.make("codex");
    const raceAdapter = {
      instanceId: codexInstanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die("No provider process needed for repo-cap resume race test"),
    } as ProviderAdapter.ProviderAdapterV2["Service"];
    const layerDb = SqlitePersistence.layerMemory;
    const layerProj = ProjectionStore.layer.pipe(Layer.provide(layerDb));
    const layerReplay = ProviderReplayHarness.layerWithRegistry(
      { name: "mcp-queue-resume-race" },
      ProviderAdapterRegistry.layerFromAdapters([raceAdapter]),
      { databaseLayer: layerDb, runEffectWorker: false },
    );
    const layerCore = Layer.mergeAll(layerDb, layerProj, layerReplay).pipe(
      Layer.provideMerge(UpdateDrain.layer),
    );
    let injectHeldSendForThread: ThreadId | null = null;
    let injectedCount = 0;

    const liveRaceShell = (id: ThreadId): OrchestrationV2ThreadShell => ({
      ...McpToolAccessTestkit.liveThreadShell(id),
      projectId: raceProjectId,
    });
    const layerThreads = Layer.unwrap(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        return Layer.mock(ThreadManagement.ThreadManagementService)({
          ...McpToolAccessTestkit.threadRecordsFromShell((id) => Effect.succeed(liveRaceShell(id))),
          getThreadShell: (id) =>
            id === raceThreadId || id === raceStartThreadId
              ? projections.getThreadShell(id).pipe(Effect.orDie)
              : Effect.succeed(liveRaceShell(id)),
          getProjectThreadRecords: (locator, fields, filter) =>
            Effect.gen(function* () {
              const snapshot = yield* projections.getThreadRecords(
                locator.threadId,
                fields,
                filter,
              );
              // Simulate a concurrent held send committing after the MCP pre-dispatch read and before dispatch.
              if (
                injectHeldSendForThread !== null &&
                locator.threadId === injectHeldSendForThread
              ) {
                const targetThread = injectHeldSendForThread;
                injectHeldSendForThread = null;
                injectedCount += 1;
                yield* orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`command:race-held-send:${injectedCount}`),
                  threadId: targetThread,
                  messageId: MessageId.make(`message:race-held-send:${injectedCount}`),
                  text: `Concurrent held handoff ${injectedCount}`,
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "agent",
                  creationSource: "mcp",
                  holdForRepoCap: true,
                  modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                });
              }
              return snapshot;
            }).pipe(Effect.orDie),
          dispatch: (command) => orchestrator.dispatch(command),
        });
      }),
    );

    const layerRace = layerThreadToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(layerThreads),
      Layer.provideMerge(layerCore),
    );

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:race:create-thread"),
        threadId: raceThreadId,
        projectId: raceProjectId,
        title: "Repo cap resume race",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const queue = (targetThreadId: ThreadId, args: Record<string, unknown>) =>
        server
          .callTool({ name: "t3_queue", arguments: { threadId: targetThreadId, ...args } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      // 1. Race during queue.resume: held send arrives after MCP readThread and before dispatch.
      injectHeldSendForThread = raceThreadId;
      const resumeResult = yield* queue(raceThreadId, { action: "resume" });
      expect(injectedCount).toBe(1);
      expect(declaredFailure(resumeResult)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("starts by itself"),
      });
      const runsAfterResume = (yield* projections.getThreadRecords(raceThreadId, ["runs"])).runs;
      expect(runsAfterResume).toHaveLength(1);
      expect(runsAfterResume[0]).toMatchObject({
        status: "queued",
        queueHeld: true,
        queueHeldByRepoCap: true,
      });

      // 2. Race during queued-run.start on a fresh thread with an ordinary queued user message:
      // pre-dispatch read sees no repo-cap hold, then a held send commits before MCP dispatches queued-run.start.
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:race:create-start-thread"),
        threadId: raceStartThreadId,
        projectId: raceProjectId,
        title: "Repo cap queued-run.start race",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:race-start:active"),
        threadId: raceStartThreadId,
        messageId: MessageId.make("message:race-start:active"),
        text: "Initial active turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:race-start:queued-user"),
        threadId: raceStartThreadId,
        messageId: MessageId.make("message:race-start:queued-user"),
        text: "Ordinary queued user follow-up",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:race-start:stop"),
        threadId: raceStartThreadId,
      });
      const beforeStartRace = (yield* projections.getThreadRecords(raceStartThreadId, ["runs"]))
        .runs;
      const ordinaryQueued = beforeStartRace.find((run) => run.status === "queued");
      expect(ordinaryQueued).toBeDefined();
      expect(ordinaryQueued?.queueHeldByRepoCap).toBeUndefined();

      injectHeldSendForThread = raceStartThreadId;
      const startRaceResult = yield* queue(raceStartThreadId, {
        action: "resume",
        queuedRunId: ordinaryQueued!.id,
      });
      expect(injectedCount).toBe(2);
      expect(declaredFailure(startRaceResult)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("starts by itself"),
      });
      const runsAfterStart = (yield* projections.getThreadRecords(raceStartThreadId, ["runs"]))
        .runs;
      const queuedAfterStart = runsAfterStart.filter((run) => run.status === "queued");
      expect(queuedAfterStart).toHaveLength(2);
      const ordinaryAfterStart = queuedAfterStart.find((run) => run.id === ordinaryQueued!.id);
      expect(ordinaryAfterStart).toMatchObject({
        status: "queued",
        queueHeld: true,
      });
      expect(ordinaryAfterStart?.queueHeldByRepoCap).toBeUndefined();
      const injectedHeldRun = queuedAfterStart.find((run) => run.id !== ordinaryQueued!.id);
      expect(injectedHeldRun).toMatchObject({
        status: "queued",
        queueHeld: true,
        queueHeldByRepoCap: true,
      });
    }).pipe(Effect.provide(layerRace));
  },
);

it.effect(
  "t3_queue(action='cancel') atomically settles and unbinds never-started launched threads while preserving post-Run-1 and human threads (AB#11445)",
  () => {
    const parentThreadId = ThreadId.make("ab11445-parent-thread");
    const unstartedLaunchedId = ThreadId.make("ab11445-unstarted-launched");
    const optOutLaunchedId = ThreadId.make("ab11445-opt-out-launched");
    const postRun1LaunchedId = ThreadId.make("ab11445-post-run1-launched");
    const humanThreadId = ThreadId.make("ab11445-human-thread");
    const testProjectId = ProjectId.make("project:ab11445-cancel-unbind");
    const sharedWorktree = "/tmp/ab11445-shared-worktree";
    const codexInstanceId = ProviderInstanceId.make("codex");
    const noopAdapter = {
      instanceId: codexInstanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die("No provider process needed for AB#11445 cancel test"),
    } as ProviderAdapter.ProviderAdapterV2["Service"];
    const layerDb = SqlitePersistence.layerMemory;
    const layerProj = ProjectionStore.layer.pipe(Layer.provide(layerDb));
    const layerReplay = ProviderReplayHarness.layerWithRegistry(
      { name: "mcp-queue-cancel-ab11445" },
      ProviderAdapterRegistry.layerFromAdapters([noopAdapter]),
      { databaseLayer: layerDb, runEffectWorker: false },
    );
    const layerCore = Layer.mergeAll(layerDb, layerProj, layerReplay).pipe(
      Layer.provideMerge(UpdateDrain.layer),
    );
    const managedIds = new Set<ThreadId>([
      parentThreadId,
      unstartedLaunchedId,
      optOutLaunchedId,
      postRun1LaunchedId,
      humanThreadId,
    ]);
    const liveShell = (id: ThreadId): OrchestrationV2ThreadShell => ({
      ...McpToolAccessTestkit.liveThreadShell(id),
      projectId: testProjectId,
    });
    const layerThreads = Layer.unwrap(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        return Layer.mock(ThreadManagement.ThreadManagementService)({
          ...McpToolAccessTestkit.threadRecordsFromShell((id) => Effect.succeed(liveShell(id))),
          getThreadShell: (id) =>
            managedIds.has(id)
              ? projections.getThreadShell(id).pipe(Effect.orDie)
              : Effect.succeed(liveShell(id)),
          getProjectThreadRecords: (locator, fields, filter) =>
            projections.getThreadRecords(locator.threadId, fields, filter).pipe(Effect.orDie),
          dispatch: (command) => orchestrator.dispatch(command),
        });
      }),
    );
    const layerCancel = layerThreadToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(layerThreads),
      Layer.provideMerge(layerCore),
    );

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const queue = (targetThreadId: ThreadId, args: Record<string, unknown>) =>
        server
          .callTool({ name: "t3_queue", arguments: { threadId: targetThreadId, ...args } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      // Parent owns the shared existing_worktree.
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd:ab11445:create-parent"),
        threadId: parentThreadId,
        projectId: testProjectId,
        title: "Parent worktree owner",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/ab11445",
        worktreePath: sharedWorktree,
      });

      // 1. Launched thread on existing_worktree with queued Run 1 cancelled via t3_queue(action="cancel").
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        launchedFrom: { threadId: parentThreadId },
        commandId: CommandId.make("cmd:ab11445:create-unstarted"),
        threadId: unstartedLaunchedId,
        projectId: testProjectId,
        title: "Unstarted launched worker",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/ab11445",
        worktreePath: sharedWorktree,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ab11445:queue-unstarted"),
        threadId: unstartedLaunchedId,
        messageId: MessageId.make("msg:ab11445:unstarted"),
        text: "Queued Run 1 held for repo cap",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
        holdForRepoCap: true,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      });
      const unstartedRun = (yield* projections.getThreadRecords(unstartedLaunchedId, ["runs"]))
        .runs[0]!;
      expect(unstartedRun.status).toBe("queued");

      const cancelUnstarted = yield* queue(unstartedLaunchedId, {
        action: "cancel",
        queuedRunId: unstartedRun.id,
      });
      expect(cancelUnstarted.isError).toBe(false);
      expect(cancelUnstarted.structuredContent).toMatchObject({
        cancelled: true,
        settled: true,
      });
      const settledThread = yield* projections.getThread(unstartedLaunchedId);
      expect(settledThread.settledOverride).toBe("settled");
      expect(settledThread.settledReason).toBe("cancelled_before_start");
      // Worktree path stays recorded so a later resend targets the worktree, not main checkout,
      // while settling drops it from live worktree ownership immediately.
      expect(settledThread.worktreePath).toBe(sharedWorktree);
      expect(settledThread.branch).toBe("feature/ab11445");
      expect(
        yield* projections.hasOtherLiveWorktreeOwner({
          threadId: parentThreadId,
          worktreePath: sharedWorktree,
        }),
      ).toBe(false);

      // 2. Explicit settleIfUnstarted: false cancels without settling or unbinding.
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        launchedFrom: { threadId: parentThreadId },
        commandId: CommandId.make("cmd:ab11445:create-opt-out"),
        threadId: optOutLaunchedId,
        projectId: testProjectId,
        title: "Opt-out launched worker",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/ab11445",
        worktreePath: sharedWorktree,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ab11445:queue-opt-out"),
        threadId: optOutLaunchedId,
        messageId: MessageId.make("msg:ab11445:opt-out"),
        text: "Queued Run 1",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
        holdForRepoCap: true,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      });
      const optOutRun = (yield* projections.getThreadRecords(optOutLaunchedId, ["runs"])).runs[0]!;
      const cancelOptOut = yield* queue(optOutLaunchedId, {
        action: "cancel",
        queuedRunId: optOutRun.id,
        settleIfUnstarted: false,
      });
      expect(cancelOptOut.isError).toBe(false);
      expect(cancelOptOut.structuredContent).toMatchObject({
        cancelled: true,
        settled: false,
      });
      const optOutThread = yield* projections.getThread(optOutLaunchedId);
      expect(optOutThread.settledOverride).toBeNull();
      expect(optOutThread.worktreePath).toBe(sharedWorktree);

      // 3. Post-Run-1 cancellation: Run 1 executed, Run 2 queued & cancelled -> stays unsettled & bound.
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        launchedFrom: { threadId: parentThreadId },
        commandId: CommandId.make("cmd:ab11445:create-post-run1"),
        threadId: postRun1LaunchedId,
        projectId: testProjectId,
        title: "Post-Run-1 worker",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/ab11445",
        worktreePath: sharedWorktree,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ab11445:run1-active"),
        threadId: postRun1LaunchedId,
        messageId: MessageId.make("msg:ab11445:run1"),
        text: "Run 1",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ab11445:run2-queued"),
        threadId: postRun1LaunchedId,
        messageId: MessageId.make("msg:ab11445:run2"),
        text: "Run 2 queued",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("cmd:ab11445:stop-run1"),
        threadId: postRun1LaunchedId,
      });
      const postRun1Queued = (yield* projections.getThreadRecords(postRun1LaunchedId, [
        "runs",
      ])).runs.find((run) => run.status === "queued")!;
      const cancelPostRun1 = yield* queue(postRun1LaunchedId, {
        action: "cancel",
        queuedRunId: postRun1Queued.id,
      });
      expect(cancelPostRun1.isError).toBe(false);
      expect(cancelPostRun1.structuredContent).toMatchObject({
        cancelled: true,
        settled: false,
      });
      const postRun1Thread = yield* projections.getThread(postRun1LaunchedId);
      expect(postRun1Thread.settledOverride).toBeNull();
      expect(postRun1Thread.worktreePath).toBe(sharedWorktree);

      // 4. Human-started empty thread stays untouched even when cancelled via t3_queue.
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd:ab11445:create-human"),
        threadId: humanThreadId,
        projectId: testProjectId,
        title: "Human draft",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/ab11445",
        worktreePath: sharedWorktree,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ab11445:queue-human"),
        threadId: humanThreadId,
        messageId: MessageId.make("msg:ab11445:human"),
        text: "Queued draft on human thread",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
        holdForRepoCap: true,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      });
      const humanRun = (yield* projections.getThreadRecords(humanThreadId, ["runs"])).runs[0]!;
      expect(humanRun.status).toBe("queued");
      const cancelHuman = yield* queue(humanThreadId, {
        action: "cancel",
        queuedRunId: humanRun.id,
      });
      expect(cancelHuman.isError).toBe(false);
      expect(cancelHuman.structuredContent).toMatchObject({
        cancelled: true,
        settled: false,
      });
      const humanThread = yield* projections.getThread(humanThreadId);
      expect(humanThread.settledOverride).toBeNull();
      expect(humanThread.worktreePath).toBe(sharedWorktree);
    }).pipe(Effect.provide(layerCancel));
  },
);

it.effect("a pending question read keeps option previews", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const requestId = RuntimeRequestId.make("previewed-question");
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  const questions = [
    {
      id: "post",
      header: "Review",
      question: "Post it?",
      options: [{ label: "Post", description: "Publish the draft", preview: "Full proposed text" }],
    },
  ];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_pending_request", arguments: { action: "read", requestId } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.structuredContent).toEqual({ requestId, questions });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            ...McpToolAccessTestkit.threadRecordsFromShell(() => Effect.succeed(shell)),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...projection,
                runtimeRequests: [
                  {
                    id: requestId,
                    nodeId: NodeId.make("root"),
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "user_input",
                    status: "pending",
                    responseCapability: { type: "message" },
                    createdAt: shell.createdAt,
                    resolvedAt: null,
                  },
                ],
                turnItems: [
                  {
                    id: TurnItemId.make("previewed-question-item"),
                    threadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 0,
                    status: "running",
                    title: null,
                    startedAt: shell.createdAt,
                    completedAt: null,
                    updatedAt: shell.updatedAt,
                    type: "user_input_request",
                    requestId,
                    questions,
                  },
                ],
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("t3_queue refuses to resume a message waiting for a repository slot", () => {
  const heldThreadId = ThreadId.make("repo-cap-queue-thread");
  const shell = McpToolAccessTestkit.liveThreadShell(heldThreadId, { activeRunId: null });
  const waitingRunId = RunId.make("waiting-run");
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const queue = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_queue", arguments: { threadId: heldThreadId, ...args } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    for (const args of [{ action: "resume" }, { action: "resume", queuedRunId: waitingRunId }]) {
      expect(declaredFailure(yield* queue(args))).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("starts by itself"),
      });
    }
    expect(dispatched).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            ...McpToolAccessTestkit.threadRecordsFromShell((id) =>
              Effect.succeed(
                id === heldThreadId ? shell : McpToolAccessTestkit.liveThreadShell(id),
              ),
            ),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...McpToolAccessTestkit.idleThreadProjection(shell),
                runs: [
                  {
                    id: waitingRunId,
                    ordinal: 2,
                    status: "queued",
                    queueHeld: true,
                    queueHeldByRepoCap: true,
                    userMessageId: "waiting-message",
                  } as never,
                ],
                messages: [{ id: "waiting-message", text: "Handoff." } as never],
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 3, storedEvents: [] };
              }),
          }),
        ),
      ),
    ),
  );
});

it("bounds public command rejections and redacts internal dispatch causes", () => {
  const command = { commandId: CommandId.make("mcp-core-command"), commandType: "thread.settle" };
  expect(
    dispatchFailure(new OrchestratorDispatchError({ ...command, cause: "🙂".repeat(1001) }))
      .message,
  ).toBe("🙂".repeat(1000));
  expect(
    dispatchFailure(
      new OrchestratorCommandRejectedError({ ...command, cause: "Run is not queued." }),
    ).message,
  ).toBe("Run is not queued.");
  const busy = new OrchestratorProviderSelectionBusyError({
    commandId: command.commandId,
    threadId,
  });
  expect(dispatchFailure(busy)).toMatchObject({ code: "invalid_request", message: busy.message });
  for (const cause of [
    undefined,
    "",
    new Error("private-storage-path"),
    { message: "private-storage-path" },
  ]) {
    expect(dispatchFailure(new OrchestratorDispatchError({ ...command, cause }))).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
    expect(
      dispatchFailure(new OrchestratorCommandRejectedError({ ...command, cause })),
    ).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }
  expect(
    dispatchFailure(new OrchestratorProjectionError({ threadId, cause: "private-storage-path" })),
  ).toMatchObject({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });
});

const fullAccessThreadId = ThreadId.make("mcp-core-full-access-thread");

it.effect("returns an HTML render reference that Codex and Claude tool rows both carry", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "html_render",
        arguments: { html: "<p>Revenue</p>", title: "Revenue", height: 240 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const reference = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: result.structuredContent,
    });
    expect(reference).toMatchObject({ title: "Revenue", height: 240 });
    expect(
      htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output: result.content }),
    ).toEqual(reference);
    // Only a full-access thread may have the server read a file for it.
    const byPath = (name: string, caller: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name,
          arguments: {
            path: "/t3-missing-dir/revenue.html",
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          // html_preview reports failures as plain text, html_render as a declared failure.
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const fullAccess = { ...scope, thread: { ...scope.thread!, threadId: fullAccessThreadId } };
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* byPath(name, scope), name).toContain("only full-access threads");
      expect(yield* byPath(name, fullAccess), name).toContain("not a readable HTML document");
    }
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-html-render-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)(
            McpToolAccessTestkit.threadRecordsFromShell((id) =>
              Effect.succeed({
                id,
                deletedAt: null,
                archivedAt: null,
                activeRunId: RunId.make("mcp-core-run"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                runtimeMode: id === fullAccessThreadId ? "full-access" : "approval-required",
                interactionMode: "default",
              } as OrchestrationV2ThreadShell),
            ),
          ),
        ),
      ),
    ),
  ),
);

it.effect("captures send_to_user results for providers that drop MCP outputs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const draft = "### Status\n\nAll checks passed.";
    const result = yield* server
      .callTool({ name: "send_to_user", arguments: { message: draft } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).not.toBe(true);
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toEqual(
      { sentMessage: draft },
    );
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toBe(
      undefined,
    );

    const invalid = yield* server
      .callTool({ name: "send_to_user", arguments: { message: "" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flip,
      );
    expect(invalid).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: "" })).toEqual({
      isError: true,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerMessageToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      ),
    ),
  ),
);

it.effect("records only failed calls of tools that hand off no work", () => {
  // Recording runs detached from the tool response, so the first event is awaited.
  const recorded = Deferred.makeUnsafe<{ event: string; properties: object }>();
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const organize = (capabilities: McpInvocationContext.McpInvocationScope["capabilities"]) =>
      server.callTool({ name: "t3_thread_organize", arguments: { action: "pin" } }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities,
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect((yield* organize(scope.capabilities)).isError).not.toBe(true);
    expect(declaredFailure(yield* organize(new Set<never>()))).toMatchObject({
      code: "capability_denied",
    });
    // The successful call ran first, so it would be the first event if it were recorded.
    expect(yield* Deferred.await(recorded)).toMatchObject({
      event: "mcp.tool.invoked",
      properties: { tool: "t3_thread_organize", outcome: "error" },
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
            listActiveShellIndex: () => Effect.succeed([]),
            dispatch: () => Effect.succeed({ sequence: 1 } as never),
          }),
        ),
        Layer.provide(
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            AnalyticsService.AnalyticsService.of({
              record: (event, properties) =>
                Deferred.succeed(recorded, { event, properties: properties ?? {} }),
              flush: Effect.void,
              recordOwners: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("records arguments the tool schema refuses as invalid_params, not exception", () => {
  const recorded = Deferred.makeUnsafe<{ event: string; properties: object }>();
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const refused = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: 42 } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flip,
      );
    expect(refused).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* Deferred.await(recorded)).toMatchObject({
      event: "mcp.tool.invoked",
      properties: { tool: "t3_thread_organize", outcome: "error", errorCode: "invalid_params" },
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            listActiveShellIndex: () => Effect.succeed([]),
          }),
        ),
        Layer.provide(
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            AnalyticsService.AnalyticsService.of({
              record: (event, properties) =>
                Deferred.succeed(recorded, { event, properties: properties ?? {} }),
              flush: Effect.void,
              recordOwners: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect(
  "organize moves a thread into a folder, takes it out, and refuses a move without one",
  () => {
    const dispatched: Array<unknown> = [];
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const organize = (args: Record<string, unknown>) =>
        server
          .callTool({ name: "t3_thread_organize", arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      yield* organize({ action: "move_to_folder", folder: "Autopilot" });
      yield* organize({ action: "remove_from_folder" });
      const refused = yield* organize({ action: "move_to_folder" });
      expect(dispatched).toMatchObject([
        { type: "thread.folder.set", folder: "Autopilot" },
        { type: "thread.folder.set", folder: null },
      ]);
      expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });
    }).pipe(
      Effect.provide(
        layerThreadToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
              getProjectThreadRecords: ({ threadId: id }) =>
                Effect.succeed(
                  McpToolAccessTestkit.idleThreadProjection(
                    McpToolAccessTestkit.liveThreadShell(id),
                  ),
                ),
              dispatch: (command) => {
                dispatched.push(command);
                return Effect.succeed({ sequence: 1 } as never);
              },
            }),
          ),
        ),
      ),
    );
  },
);
// A thread read whose runs or messages are bounded by nothing but the thread.
const historyReads = (
  reads: Array<string>,
  queued?: { readonly attachments: ReadonlyArray<unknown>; readonly dispatched: Array<unknown> },
) => {
  const record = (
    fields: ReadonlyArray<string>,
    filter: ProjectionStore.ProjectionRecordFilter | undefined,
  ) => {
    if (
      fields.includes("runs") &&
      filter?.runIds === undefined &&
      filter?.runStatuses === undefined
    )
      reads.push("every run");
    if (
      fields.includes("messages") &&
      filter?.messageIds === undefined &&
      filter?.messageRunIds === undefined
    )
      reads.push("every message");
  };
  const projection = McpToolAccessTestkit.idleThreadProjection(
    McpToolAccessTestkit.liveThreadShell(threadId),
  );
  return Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
    getProjectThreadRecords: (_target, fields, filter) =>
      Effect.sync(() => record(fields, filter)).pipe(Effect.as(projection as never)),
    getThreadRecords: (_id, fields, filter) =>
      Effect.sync(() => record(fields, filter)).pipe(
        Effect.as({
          ...projection,
          runs:
            queued === undefined
              ? projection.runs
              : [{ id: "run:queued", status: "queued", userMessageId: "message:queued" }],
        } as never),
      ),
    getMessagesById: () =>
      Effect.succeed(new Map(queued === undefined ? [] : [["message:queued", queued]]) as never),
    hasReceipt: () => Effect.succeed(false),
    dispatch: (command) =>
      Effect.sync(() => queued?.dispatched.push(command)).pipe(Effect.as({ sequence: 1 } as never)),
  });
};

it.effect("t3_queue list and read load only the queued runs and their messages", () => {
  const reads: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_queue", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    yield* call({ action: "list" });
    yield* call({ action: "read", queuedRunId: "run:queued" });
    expect(reads).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(historyReads(reads)),
      ),
    ),
  );
});

it.effect("handoff analytics read only the caller's active run and its message", () => {
  const reads: Array<string> = [];
  const attachments = [{ type: "image", id: "shot", name: "shot.png" }];
  const dispatched: Array<unknown> = [];
  const recorded = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* server
      .callTool({
        name: "t3_queue",
        arguments: { action: "edit", queuedRunId: "run:queued", text: "Edited" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    yield* Deferred.await(recorded);
    expect(reads).toEqual([]);
    // The edit keeps the queued image, so `/logout` stays an ordinary prompt and is not refused.
    const attached = yield* server
      .callTool({
        name: "t3_queue",
        arguments: { action: "edit", queuedRunId: "run:queued", text: " /LOGOUT " },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(attached.isError).not.toBe(true);
    expect(dispatched).toMatchObject([{ text: "Edited" }, { text: " /LOGOUT ", attachments }]);
    expect(dispatched[0]).not.toHaveProperty("attachments");
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(historyReads(reads, { attachments, dispatched })),
        Layer.provide(
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            AnalyticsService.AnalyticsService.of({
              record: () => Deferred.succeed(recorded, undefined).pipe(Effect.as(true)),
              flush: Effect.void,
              recordOwners: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("rejects an unknown organize target instead of archiving the calling thread", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outcome = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "archive", threadIds: ["other-thread"] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
    expect(dispatched).toEqual([]);
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining('Unknown argument "threadIds"') },
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
            dispatch: (command) => {
              dispatched.push(command);
              return Effect.succeed({ sequence: 1 } as never);
            },
          }),
        ),
      ),
    ),
  );
});

const settleThreadLayer = (dispatched: Array<unknown>) =>
  layerThreadToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
        getProjectThreadRecords: ({ threadId: id }) =>
          Effect.succeed(
            McpToolAccessTestkit.idleThreadProjection({
              ...McpToolAccessTestkit.liveThreadShell(id),
              worktreePath: "/work/tree",
            }),
          ),
        listActiveShellIndex: () => Effect.succeed([]),
        getShellSnapshot: () => Effect.succeed({ threads: [] } as never),
        organizeThread: () => Effect.succeed({ sequence: 1 }),
        dispatch: (command) => {
          dispatched.push(command);
          return Effect.succeed({ sequence: 1 } as never);
        },
      }),
    ),
  );

const settleFacts = (facts: {
  readonly unmerged: number;
  readonly receipts: ReadonlyArray<{ command: string; exitCode: number }>;
}) =>
  Layer.mergeAll(
    Layer.mock(GitWorkflowService.GitWorkflowService)({
      unmergedWork: () =>
        Effect.succeed({
          refName: null,
          changedFileCount: 0,
          unmergedCommitCount: facts.unmerged,
        } as never),
    }),
    Layer.mock(CommandRunner.CommandRunner)({
      receipts: () =>
        Effect.succeed(
          facts.receipts.map((receipt) => ({ ...receipt, status: "exited" as const })) as never,
        ),
    }),
  );

const settleCall = (threadArgs: { readonly threadId?: ThreadId } = {}) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "settle", ...threadArgs } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

it.effect("refuses to settle when the server cannot verify the thread's work", () =>
  Effect.gen(function* () {
    const dispatched: Array<unknown> = [];
    const result = yield* settleCall().pipe(Effect.provide(settleThreadLayer(dispatched)));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Not settled");
    expect(dispatched).toEqual([]);
  }),
);

it.effect.each([
  [
    "unmerged work",
    { unmerged: 2, receipts: [{ command: "vp run check:changed", exitCode: 0 }] },
    false,
  ],
  [
    "a failed newest check",
    { unmerged: 0, receipts: [{ command: "vp run check:changed", exitCode: 1 }] },
    false,
  ],
  ["no check receipt", { unmerged: 0, receipts: [] }, false],
  [
    "a passing receipt that is not a check, in a worktree that changed",
    { unmerged: 0, receipts: [{ command: "node tools/context-budget.mjs", exitCode: 0 }] },
    false,
  ],
  [
    "landed work with a passing check",
    { unmerged: 0, receipts: [{ command: "vp run check:changed", exitCode: 0 }] },
    true,
  ],
] as const)("settle gate: %s", ([, facts, allowed]) =>
  Effect.gen(function* () {
    const dispatched: Array<unknown> = [];
    const result = yield* settleCall().pipe(
      Effect.provide(Layer.merge(settleFacts(facts), settleThreadLayer(dispatched))),
    );
    expect(result.isError === true).toBe(!allowed);
  }),
);

/** The thread's start snapshot, and whether its clean worktree still holds exactly those files. */
const startSnapshot = (unchanged: boolean) =>
  Layer.mergeAll(
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getCheckpointContext: () =>
        Effect.succeed({
          checkpointScopes: [
            { id: "root-scope", runId: "run-1", kind: "root_run", cwd: "/work/tree" },
          ],
          checkpoints: [
            {
              scopeId: "root-scope",
              runId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              status: "ready",
              ref: "refs/t3/checkpoints/root/0",
            },
          ],
        } as never),
    }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      cleanWorktreeMatchesCheckpoint: ({ cwd, checkpointRef }) =>
        Effect.succeed(
          unchanged && cwd === "/work/tree" && checkpointRef === "refs/t3/checkpoints/root/0",
        ),
    }),
  );

it.effect.each([
  ["settles a chat whose worktree is unchanged since it started", true, false],
  ["refuses a chat whose worktree changed, naming the receipt it saw", false, true],
] as const)("settle gate: %s", ([, unchanged, refused]) =>
  Effect.gen(function* () {
    const dispatched: Array<unknown> = [];
    const result = yield* settleCall().pipe(
      Effect.provide(
        Layer.mergeAll(
          settleFacts({
            unmerged: 0,
            receipts: [{ command: "node tools/delivery-dispatch.mjs plan", exitCode: 0 }],
          }),
          startSnapshot(unchanged),
          settleThreadLayer(dispatched),
        ),
      ),
    );
    expect({
      refused: result.isError === true,
      namesReceipt: JSON.stringify(result.content).includes(
        "node tools/delivery-dispatch.mjs plan` (exited, exit 0)",
      ),
    }).toEqual({ refused, namesReceipt: refused });
  }),
);

it.effect(
  "settles another thread without its own receipts, as a parent settles a finished helper",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<unknown> = [];
      const result = yield* settleCall({ threadId: ThreadId.make("mcp-core-helper-thread") }).pipe(
        Effect.provide(settleThreadLayer(dispatched)),
      );
      expect(result.isError === true, JSON.stringify(result.content)).toBe(false);
    }),
);

it.effect("keeps unexpected handler defects private through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "Tool execution failed due to an internal server error." },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.die(new Error("private-storage-path")),
          }),
        ),
      ),
    ),
  ),
);

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const visible = ChatImageAttachment.make({ ...stored, id: "caller-image" });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const reference = yield* decodeMcpAttachmentInput({ id: visible.id });
    const result = yield* AttachmentReferences.resolveAttachmentReferences(
      [forged, reference],
      [stored],
      [visible],
    );
    expect(result).toEqual([
      { attachment: stored, forward: false },
      { attachment: visible, forward: true },
    ]);
    for (const [requested, message] of [
      [[{ ...forged, id: "other-image" }], "be on a message in your thread"],
      [[{ id: "pending-00000000-0000-4000-8000-000000000000" }], "pending upload with its type"],
      [[reference, reference], "Duplicate attachment ids"],
    ] as const) {
      const failure = yield* AttachmentReferences.resolveAttachmentReferences(
        requested,
        [stored],
        [visible],
      ).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: "invalid_request" });
      expect(failure.message).toContain(message);
    }
  }),
);

it.effect("sending attachments copies one from the caller's thread into the target thread", () => {
  const target = ThreadId.make("thread-target");
  const owned = ChatImageAttachment.make({
    type: "image",
    id: "thread-target-00000000-0000-4000-8000-000000000001",
    name: "owned.png",
    mimeType: "image/png",
    sizeBytes: 5,
  });
  const callers = ChatImageAttachment.make({
    ...owned,
    id: "mcp-core-thread-00000000-0000-4000-8000-000000000002",
    name: "screenshot.png",
    sizeBytes: 3,
  });
  const sent: Array<ReadonlyArray<ChatAttachment>> = [];
  const slotChecks: Array<RepoConcurrencyAdmission.RepoConcurrencyCheckInput> = [];
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const pathOf = (attachment: ChatAttachment) =>
      resolveAttachmentPath({ attachmentsDir, attachment }) ?? "";
    yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
    yield* fileSystem.writeFileString(pathOf(owned), "owned");
    yield* fileSystem.writeFileString(pathOf(callers), "png");
    const server = yield* McpServer.McpServer;

    const result = yield* server
      .callTool({
        name: "t3_thread_send_attachments",
        arguments: { threadId: target, attachments: [{ id: callers.id }, { id: owned.id }] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );

    expect(result.isError).toBe(false);
    // The target is idle, so an agent's send takes a repository slot like a launch.
    expect(slotChecks.map((check) => check.wakeThreadId)).toEqual([target]);
    const [copy, reused] = sent[0] ?? [];
    expect(copy?.id).toMatch(/^thread-target-/);
    expect(copy?.name).toBe("screenshot.png");
    expect(reused).toEqual(owned);
    expect(yield* fileSystem.readFileString(pathOf(copy!))).toBe("png");
    expect((yield* fileSystem.readDirectory(attachmentsDir)).toSorted()).toEqual(
      [owned, callers, copy!]
        .map((attachment) => pathOf(attachment).slice(attachmentsDir.length + 1))
        .toSorted(),
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(
          RepoConcurrencyAdmission.layerTest((input) =>
            Effect.sync(() => {
              slotChecks.push(input);
              return {
                allowed: true,
                activeCount: 0,
                requestedCount: 1,
                limit: 4,
                repoKey: null,
                breakdown: [],
              };
            }),
          ),
        ),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getThreadRecords: (id) =>
              Effect.succeed({
                messages: [{ attachments: id === threadId ? [callers] : [] }],
              } as never),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: { ...McpToolAccessTestkit.liveThreadShell(target), archivedAt: null },
                messages: [{ attachments: [owned] }],
              } as never),
            sendToThread: (input) =>
              Effect.sync(() => {
                sent.push(input.attachments);
                return {
                  message: { attachments: input.attachments },
                  run: { id: RunId.make("run:sent"), status: "queued" },
                  delivery: "started",
                } as never;
              }),
          }),
        ),
        Layer.provideMerge(DocumentText.layer),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-forward-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
});

it.effect("sending attachments to an idle thread at the repository cap queues them held", () => {
  const target = ThreadId.make("thread-target");
  const owned = ChatImageAttachment.make({
    type: "image",
    id: "thread-target-00000000-0000-4000-8000-000000000004",
    name: "owned.png",
    mimeType: "image/png",
    sizeBytes: 5,
  });
  const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "t3_thread_send_attachments",
        arguments: { threadId: target, attachments: [{ id: owned.id }] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    // A full repository no longer refuses the handoff: it waits on the thread and says why.
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ delivery: "queued" });
    expect((result.structuredContent as { readonly queuedReason?: string }).queuedReason).toContain(
      "starts by itself",
    );
    expect(sent.map((input) => input.holdForRepoCap)).toEqual([true]);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(
          RepoConcurrencyAdmission.layerTest(() =>
            Effect.succeed({
              allowed: false,
              activeCount: 4,
              requestedCount: 1,
              limit: 4,
              repoKey: null,
              breakdown: [],
            }),
          ),
        ),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getThreadRecords: () => Effect.succeed({ messages: [] } as never),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: { ...McpToolAccessTestkit.liveThreadShell(target), archivedAt: null },
                messages: [{ attachments: [owned] }],
              } as never),
            sendToThread: (input) =>
              Effect.sync(() => {
                sent.push(input);
                return {
                  message: { attachments: input.attachments },
                  run: {
                    id: RunId.make("run:sent"),
                    status: "queued",
                    ...(input.holdForRepoCap === true ? { queueHeldByRepoCap: true } : {}),
                  },
                  delivery: input.holdForRepoCap === true ? "queued" : "started",
                } as never;
              }),
          }),
        ),
        Layer.provideMerge(DocumentText.layer),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-forward-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
});

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("mcp-core-environment"),
  requestNamespace: "client:session-1",
  thread: undefined,
  client: { sessionId: "session-1", label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
});

it.effect("attachments a client outside any thread sends serve a demand", () => {
  const target = ThreadId.make("thread-target");
  const owned = ChatImageAttachment.make({
    type: "image",
    id: "thread-target-00000000-0000-4000-8000-000000000003",
    name: "owned.png",
    mimeType: "image/png",
    sizeBytes: 5,
  });
  const forwardedDemand = originalDemandId("message", "thread:laptop", "message:laptop");
  const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const send = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_thread_send_attachments",
          arguments: { threadId: target, attachments: [{ id: owned.id }] },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const own = clientScope("full-access");
    expect((yield* send(own)).isError).toBe(false);
    expect(
      (yield* send({ ...own, client: { ...own.client!, linked: true, demandId: forwardedDemand } }))
        .isError,
    ).toBe(false);
    expect(sent.map((input) => input.demandId)).toEqual([
      originalDemandId("thread-send-attachments", target, sent[0]!.messageId),
      forwardedDemand,
    ]);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: { ...McpToolAccessTestkit.liveThreadShell(target), archivedAt: null },
                messages: [{ attachments: [owned] }],
              } as never),
            sendToThread: (input) =>
              Effect.sync(() => {
                sent.push(input);
                return {
                  message: { attachments: input.attachments },
                  run: { id: RunId.make("run:sent"), status: "queued" },
                  delivery: "started",
                } as never;
              }),
          }),
        ),
        Layer.provideMerge(DocumentText.layer),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-demand-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
});

it.effect("a client caller targets any thread within its ceiling and cannot act as a thread", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const untargeted = yield* call("t3_thread_organize", { action: "pin" }, clientScope("auto"));
    expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

    const pinned = yield* call(
      "t3_thread_organize",
      { action: "pin", threadId: "other-project-thread" },
      clientScope("auto"),
    );
    expect(pinned.isError).toBe(false);
    expect(pinned.structuredContent).toMatchObject({ sequence: 7 });

    const aboveCeiling = yield* call(
      "t3_thread_organize",
      { action: "pin", threadId: "other-project-thread" },
      clientScope("approval-required"),
    );
    expect(declaredFailure(aboveCeiling)).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });

    const forked = yield* call(
      "t3_thread_transfer",
      { action: "fork", sourcePoint: { type: "latest_stable" } },
      clientScope("auto"),
    );
    expect(declaredFailure(forked)).toMatchObject({ code: "target_required" });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" })),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("other-project-thread"),
                  projectId: "other-project",
                  runtimeMode: "auto",
                  interactionMode: "default",
                  deletedAt: null,
                },
              } as never),
            listActiveShellIndex: () => Effect.succeed([]),
            dispatch: () => Effect.succeed({ sequence: 7, storedEvents: [] }),
          }),
        ),
      ),
    ),
  ),
);

it.effect("an MCP pin lands above every existing pin, as a client pin does", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  let targetPinnedAt: DateTime.Utc | null = null;
  const pinnedAt = DateTime.makeUnsafe("2026-11-10T00:00:00.000Z");
  const indexEntry = (id: string, pinned: boolean, pinOrderKey: string | null) => ({
    ...McpToolAccessTestkit.liveThreadShell(ThreadId.make(id)),
    pinnedAt: pinned ? pinnedAt : null,
    pinOrderKey,
    mayBeLive: false,
    hasRemoteTasks: false,
    localParentThreadId: null,
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const pin = server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "pin", threadId: "pin-target" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
        Effect.provideService(McpSchema.McpServerClient, client),
      );

    const first = yield* pin;
    expect(first.isError).toBe(false);
    const orderKey = (dispatched[0] as { readonly orderKey?: string }).orderKey;
    expect(dispatched[0]).toMatchObject({ type: "thread.pin", threadId: "pin-target" });
    // The smallest key among pinned threads is "g"; the unpinned "b" and keyless pin are ignored.
    expect(orderKey).toBe(pinOrderKeyBetween(null, "g"));

    // A thread the handler last saw pinned still gets a key: an unpin can commit
    // before this command, and the reducer ignores the key if the pin holds.
    targetPinnedAt = pinnedAt;
    const again = yield* pin;
    expect(again.isError).toBe(false);
    expect(dispatched[1]).toMatchObject({ type: "thread.pin", orderKey });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" })),
            getProjectThreadRecords: ({ threadId: id }) => {
              const projection = McpToolAccessTestkit.idleThreadProjection(
                McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" }),
              );
              return Effect.succeed({
                ...projection,
                thread: { ...projection.thread, pinnedAt: targetPinnedAt },
              });
            },
            listActiveShellIndex: () =>
              Effect.succeed([
                indexEntry("pinned-late", true, "t"),
                indexEntry("pinned-top", true, "g"),
                indexEntry("pinned-keyless", true, null),
                indexEntry("unpinned-stale-key", false, "b"),
              ]),
            dispatch: (command) => {
              dispatched.push(command);
              return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
            },
          }),
        ),
      ),
    ),
  );
});

it.effect("search names the calling thread, so an agent can tell its own match apart", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const search = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({ name: "t3_thread_search", arguments: { query: "release notes" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const fromThread = yield* search(scope);
    expect(fromThread.structuredContent).toMatchObject({
      currentThreadId: threadId,
      matches: [{ threadId }, { threadId: "earlier-thread" }],
    });

    const fromClient = yield* search(clientScope("auto"));
    expect(fromClient.structuredContent).toMatchObject({ currentThreadId: null });

    // A linked environment on an older version answers without the field.
    const fromOlderPeer = yield* decodeThreadSearchResult({ matches: [] });
    expect(fromOlderPeer).toEqual({ matches: [] });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(ThreadSearch.ThreadSearch)({
            searchThreads: () =>
              Effect.succeed({
                matches: [threadId, ThreadId.make("earlier-thread")].map((id) => ({
                  threadId: id,
                  projectId: ProjectId.make("project:mcp-test"),
                  title: "Release notes",
                  source: "title" as const,
                  snippet: "",
                  messageCreatedAt: null,
                })),
              }),
          }),
        ),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(SettlementRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
      ),
    ),
  ),
);

it.effect("a read-only client reads threads and is refused every write before it runs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("read-only"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const configuration = yield* call("t3_thread_configure", {
      threadId: "other-project-thread",
    });
    expect(configuration.isError).toBe(false);
    expect(configuration.structuredContent).toMatchObject({ runtimeMode: "auto" });

    const pinned = yield* call("t3_thread_organize", {
      action: "pin",
      threadId: "other-project-thread",
    });
    expect(declaredFailure(pinned)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const configure = yield* call("t3_thread_configure", {
      threadId: "other-project-thread",
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(declaredFailure(configure)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: ThreadId.make("other-project-thread"),
                projectId: "other-project",
                deletedAt: null,
              } as never),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("other-project-thread"),
                  projectId: "other-project",
                  modelSelection: { instanceId: "codex", model: "gpt-5" },
                  runtimeMode: "auto",
                  interactionMode: "default",
                  deletedAt: null,
                },
              } as never),
            dispatch: () =>
              Effect.sync(() => {
                dispatched.push("dispatch");
                return { sequence: 7 } as never;
              }),
          }),
        ),
      ),
    ),
  ),
);
const dispatched: Array<string> = [];

// Each checks the options of a model selection it is given, before using or saving it, as
// requireModelSelection does, and has a test that it refuses one the model lacks. A tool that
// starts taking a model selection checks it too, and is then added here.
const TOOLS_CHECKING_MODEL_OPTIONS = [
  "schedule_task",
  "t3_environment_preferences_update",
  "t3_project_create",
  "t3_project_update",
  "t3_thread_configure",
  "t3_thread_launch",
];

it("every tool that takes a model selection is one that checks its options", () => {
  const takesModelSelection = (node: unknown): boolean =>
    Predicate.isObject(node) &&
    ((Predicate.isObject(node.properties) &&
      "model" in node.properties &&
      "quotaAwareAuto" in node.properties) ||
      Object.values(node).some((child) =>
        Array.isArray(child) ? child.some(takesModelSelection) : takesModelSelection(child),
      ));
  const tools = MCP_TOOLKITS.flatMap((toolkit): ReadonlyArray<Tool.Any> =>
    Object.values(toolkit.tools),
  ).filter((tool) => takesModelSelection(advertisedJsonSchema(tool)));
  expect(tools.map((tool) => tool.name).toSorted()).toEqual(TOOLS_CHECKING_MODEL_OPTIONS);
});

it.effect(
  "t3_thread_configure refuses an option the model does not offer and sends nothing",
  () => {
    const commands: Array<unknown> = [];
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const configure = (options: ReadonlyArray<{ id: string; value: string }>) =>
        server
          .callTool({
            name: "t3_thread_configure",
            arguments: {
              threadId: "other-project-thread",
              modelSelection: { instanceId: "codex", model: "gpt-5", options },
            },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const refused = yield* configure([{ id: "serviceTier", value: "fast" }]);
      expect(declaredFailure(refused)).toMatchObject({
        code: "invalid_request",
        message:
          "Model gpt-5 on provider codex rejected options: Unknown option serviceTier; supported options: reasoningEffort.",
      });
      expect(commands).toEqual([]);

      const accepted = yield* configure([{ id: "reasoningEffort", value: "high" }]);
      expect(accepted.isError).toBe(false);
      expect(commands).toMatchObject([
        {
          type: "thread.model-selection.set",
          modelSelection: {
            instanceId: "codex",
            model: "gpt-5",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        },
      ]);
    }).pipe(
      Effect.provide(
        layerThreadToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" })),
              getProjectThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: ThreadId.make("other-project-thread"),
                    projectId: "other-project",
                    providerInstanceId: "codex",
                    modelSelection: { instanceId: "codex", model: "gpt-5" },
                    runtimeMode: "auto",
                    interactionMode: "default",
                    deletedAt: null,
                  },
                } as never),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return { sequence: 7, storedEvents: [] };
                }),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect("only a full-access client may change a thread's own agent mode", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const picks: Array<unknown> = [];
    const configure = (access: "approval-required" | "full-access", mode: string) =>
      server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId: "agent-thread",
            modelSelection: {
              instanceId: "acp-agent",
              model: "default",
              options: [{ id: "_t3/session-mode", value: mode }],
            },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            ThreadManagement.ThreadManagementService,
            ThreadManagement.ThreadManagementService.of({
              getThreadShell: () =>
                Effect.succeed({
                  id: ThreadId.make("agent-thread"),
                  projectId: "project",
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  deletedAt: null,
                } as never),
              getProjectThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: ThreadId.make("agent-thread"),
                    projectId: "project",
                    providerInstanceId: "acp-agent",
                    modelSelection: {
                      instanceId: "acp-agent",
                      model: "default",
                      options: [{ id: "_t3/session-mode", value: "ask" }],
                    },
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    deletedAt: null,
                  },
                } as never),
              dispatch: (command: { readonly modelSelection?: unknown }) =>
                Effect.sync(() => {
                  picks.push(command.modelSelection);
                  return { sequence: 7 } as never;
                }),
            } as never),
          ),
        );

    expect(declaredFailure(yield* configure("approval-required", "yolo"))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(picks).toEqual([]);

    // The mode the thread already runs in can be sent again.
    expect((yield* configure("approval-required", "ask")).isError).toBe(false);
    expect((yield* configure("full-access", "yolo")).isError).toBe(false);
    expect(picks).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
      ),
    ),
  ),
);

it.effect(
  "t3_thread_configure switches intent by tag, and leaving a passive intent takes a repository slot",
  () => {
    const commands: Array<unknown> = [];
    const admitted: Array<{
      wakeThreadId: ThreadId | undefined;
      checkoutPath: string | null | undefined;
    }> = [];
    let full = true;
    const threadRecord = (id: string, extra: Record<string, unknown>) => ({
      thread: {
        id: ThreadId.make(id),
        projectId: "other-project",
        providerInstanceId: "codex",
        modelSelection: { instanceId: "codex", model: "gpt-5" },
        runtimeMode: "auto",
        interactionMode: "default",
        deletedAt: null,
        ...extra,
      },
    });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const configure = (threadId: string, intent?: string) =>
        server
          .callTool({
            name: "t3_thread_configure",
            arguments: { threadId, ...(intent === undefined ? {} : { intent }) },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const read = yield* configure("brainstorm-thread");
      expect(read.structuredContent).toMatchObject({ intent: "brainstorm" });

      const research = yield* configure("brainstorm-thread", "research");
      expect(research.isError).toBe(false);
      expect(commands).toMatchObject([
        { type: "thread.tag.set", tag: "research", tagged: true },
        { type: "thread.tag.set", tag: "Brainstorm", tagged: false },
      ]);
      commands.length = 0;

      const refused = yield* configure("brainstorm-thread", "implementation");
      expect(declaredFailure(refused)).toMatchObject({ code: "repo_capacity_full" });
      expect(commands).toEqual([]);

      const reviewRead = yield* configure("review-thread");
      expect(reviewRead.structuredContent).toMatchObject({ intent: "review" });
      for (const intent of ["implementation", "research"]) {
        const review = yield* configure("review-thread", intent);
        expect(declaredFailure(review)).toMatchObject({ code: "invalid_request" });
        expect(commands).toEqual([]);
      }

      full = false;
      const implementation = yield* configure("brainstorm-thread", "implementation");
      expect(implementation.isError).toBe(false);
      expect(commands).toMatchObject([
        { type: "thread.tag.set", tag: "Brainstorm", tagged: false },
      ]);
      commands.length = 0;

      // A general delegate holds no slot until it implements, and then where it is counted as woken.
      expect(yield* configure("general-thread")).toMatchObject({
        structuredContent: { intent: "implementation" },
      });
      full = true;
      const generalRefused = yield* configure("general-thread", "implementation");
      expect(declaredFailure(generalRefused)).toMatchObject({ code: "repo_capacity_full" });
      expect(commands).toEqual([]);
      full = false;
      const generalImplements = yield* configure("general-thread", "implementation");
      expect(generalImplements.isError).toBe(false);
      expect(commands).toMatchObject([
        { type: "thread.tag.set", tag: "Delegate:General", tagged: false },
      ]);
      expect(admitted.slice(-2)).toEqual([
        { wakeThreadId: "general-thread", checkoutPath: undefined },
        { wakeThreadId: "general-thread", checkoutPath: undefined },
      ]);
    }).pipe(
      Effect.provide(
        layerThreadToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            RepoConcurrencyAdmission.layerTest(({ requestedCount, wakeThreadId, checkoutPath }) =>
              Effect.sync(() => {
                admitted.push({ wakeThreadId, checkoutPath });
                return {
                  allowed: !full,
                  activeCount: full ? 4 : 0,
                  requestedCount: requestedCount ?? 1,
                  limit: 4,
                  repoKey: "github.com/pingdotgg/t3code",
                  breakdown: [],
                };
              }),
            ),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" })),
              getProjectThreadRecords: ({ threadId }) =>
                Effect.succeed(
                  (threadId === "review-thread"
                    ? threadRecord(threadId, {
                        tags: ["review"],
                        reviewAssignment: { handle: "review-handle" },
                      })
                    : threadId === "general-thread"
                      ? threadRecord(threadId, {
                          tags: ["Delegate:General", "keep"],
                          worktreePath: "/worktrees/general",
                        })
                      : threadRecord(threadId, { tags: ["Brainstorm", "keep"] })) as never,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return { sequence: 7, storedEvents: [] };
                }),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect("hides act-as-caller tools from a client caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "delegate_task",
        arguments: { task: "Review", mode: "async" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 'delegate_task' not found");
  }).pipe(Effect.provide(layerOrchestratorMcpServer())),
);

it.effect("a caller cannot rewrite a scheduled task that runs above its own modes", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const update = yield* call("schedule_task", {
      scheduledTaskId: "task-full-access",
      prompt: "Run something else",
    });
    expect(declaredFailure(update)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const remove = yield* call("delete_scheduled_task", { scheduledTaskId: "task-full-access" });
    expect(declaredFailure(remove)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const allowed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      enabled: false,
      maxLiveRuns: 3,
    });
    expect(allowed.structuredContent).toMatchObject({ enabled: false, maxLiveRuns: 3 });
    expect(allowed.isError).toBe(false);
    const fresh = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      freshSession: true,
    });
    expect(fresh.structuredContent).toMatchObject({ freshSession: true });
    const incomplete = yield* call("schedule_task", { prompt: "Run nightly" });
    expect(declaredFailure(incomplete)).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      layerOrchestratorMcpServer({
        scheduledTasks: Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          liveRuns: () => Effect.succeed(0),
          recentRunCounts: () => Effect.succeed(new Map()),
          memoryStarvation: Effect.succeed(null),
          list: () =>
            Effect.succeed({
              tasks: [
                scheduledTask("task-full-access", "full-access"),
                scheduledTask("task-auto", "auto"),
              ],
            }),
          upsert: (input) =>
            Effect.succeed({
              task: { ...(scheduledTask(input.id ?? "task-auto", "auto") as object), ...input },
            } as never),
        }),
      }),
    ),
  ),
);

it.effect.each([
  {
    scenario: "explains why a webhook task cannot run manually",
    tasks: [
      {
        ...Schema.decodeSync(ScheduledTask)(scheduledTask("task-webhook", "full-access")),
        schedule: { type: "webhook" as const, signature: null },
      },
    ],
    error: new ScheduledTaskError({
      message: "Webhook tasks run when their URL receives a request.",
      cause: new Error("private-webhook-cause"),
    }),
    code: "orchestration_error",
    message: "Webhook tasks run when their URL receives a request.",
  },
  {
    scenario: "reports a missing task before trying to run it",
    tasks: [],
    error: new ScheduledTaskError({ message: "must not run a missing task" }),
    code: "invalid_request",
    message: "The scheduled task was not found.",
  },
])("run_scheduled_task_now $scenario", ({ tasks, error, code, message }) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "run_scheduled_task_now", arguments: { taskId: "task-webhook" } })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(declaredFailure(result)).toEqual({ _tag: "OrchestratorMcpFailure", code, message });
    expect(JSON.stringify(result)).not.toContain("private-");
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
            Layer.mock(SettlementRequests)({}),
            Layer.mock(PeerLinkBack.PeerLinkBack)({}),
            Layer.mock(SharedSettings.SharedSettings)({}),
          ),
        ),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () => Effect.succeed({ tasks }),
            runNow: () => Effect.fail(error),
          }),
        ),
      ),
    ),
  ),
);

it.effect("run_scheduled_task_now reports why a started run failed to dispatch", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "run_scheduled_task_now", arguments: { taskId: "task-full-access" } })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      threadId: null,
      lastRunStatus: "failed",
      lastRunError: "the provider is disabled",
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(SettlementRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () =>
              Effect.succeed({ tasks: [scheduledTask("task-full-access", "full-access")] }),
            runNow: () =>
              Effect.succeed({
                threadId: null,
                task: {
                  ...(scheduledTask("task-full-access", "full-access") as object),
                  lastRunStatus: "failed" as const,
                  lastRunError: "the provider is disabled",
                },
              } as never),
          }),
        ),
      ),
    ),
  ),
);

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): never {
  return {
    id,
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: "project-a",
    threadId: null,
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunThreadId: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  } as never;
}

it.effect.each(["t3_thread_interrupt", "t3_workflow_stop"])(
  "a caller cannot use %s on a thread that runs above its own modes",
  (toolName) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: toolName,
          arguments: {
            threadId: "full-access-thread",
            ...(toolName === "t3_workflow_stop" ? { subagentId: "workflow-coordinator" } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(result)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        layerOrchestratorMcpServer({
          threads: Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                projectId: "project-a",
                deletedAt: null,
                runtimeMode: "full-access",
                interactionMode: "default",
              } as never),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("full-access-thread"),
                  projectId: "project-a",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  deletedAt: null,
                },
                runs: [],
              } as never),
            stopWorkflow: () => Effect.die("workflow stop must not dispatch above the ceiling"),
            interruptThread: () => Effect.die("interrupt must not dispatch above the ceiling"),
          }),
        }),
      ),
    ),
);

it.effect("discovers workflow stop targets and requires orchestration capability", () => {
  const threadId = ThreadId.make("workflow-parent");
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const subagentId = NodeId.make("workflow-coordinator");
  const itemId = TurnItemId.make("workflow-coordinator-activity");
  const row: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: itemId,
    item: {
      id: itemId,
      threadId,
      runId: shell.activeRunId,
      nodeId: subagentId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running",
      title: "Workflow: checkout review",
      startedAt: shell.createdAt,
      completedAt: null,
      updatedAt: shell.updatedAt,
      type: "subagent",
      subagentId,
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("workflow-child"),
      prompt: "Review checkout",
      result: null,
    },
  };
  const stopped: Array<{ readonly threadId: ThreadId; readonly subagentId: string }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const scope = clientScope("full-access");
    const read = yield* server
      .callTool({ name: "t3_thread_read", arguments: { threadId, view: "activity" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(read.isError).toBe(false);
    const result = yield* decodeThreadReadResult(read.structuredContent);
    expect(result.items[0]?.subagentId).toBe(subagentId);
    expect(result.recentRuns).toBeDefined();
    const nextPage = yield* server
      .callTool({
        name: "t3_thread_read",
        arguments: { threadId, view: "activity", afterPosition: 0 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect((yield* decodeThreadReadResult(nextPage.structuredContent)).recentRuns).toBeUndefined();
    const withRunLimit = yield* server
      .callTool({
        name: "t3_thread_read",
        arguments: { threadId, view: "activity", afterPosition: 0, runLimit: 1 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(
      (yield* decodeThreadReadResult(withRunLimit.structuredContent)).recentRuns,
    ).toBeDefined();
    const call = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_workflow_stop",
          arguments: { threadId, subagentId: result.items[0]?.subagentId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const denied = yield* call({ ...scope, capabilities: new Set(["worktree"]) });
    expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    expect(stopped).toEqual([]);
    const allowed = yield* call(scope);
    expect(allowed.isError).toBe(false);
    expect(stopped).toEqual([{ threadId: "workflow-parent", subagentId: "workflow-coordinator" }]);
  }).pipe(
    Effect.provide(
      layerOrchestratorMcpServer({
        threads: Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
          getProjectThreadRecords: () =>
            Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell)),
          getRunCount: () => Effect.succeed(1),
          getTimelinePage: () =>
            Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
          stopWorkflow: (input) =>
            Effect.sync(() => {
              stopped.push(input);
            }),
        }),
      }),
    ),
  );
});

it.effect("only the caller that prepared a pending upload can discard it", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const prepared = yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    const otherThread = {
      ...scope,
      requestNamespace: "other-session",
      thread: { ...scope.thread!, threadId: ThreadId.make("other-thread") },
    };

    const refused = yield* call("t3_attachment_discard", { attachmentId }, otherThread);
    expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });

    yield* TestClock.adjust(24 * 60 * 60 * 1000 + 5 * 60_000);
    yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "later.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );

    const discarded = yield* call(
      "t3_attachment_discard",
      { attachmentId },
      { ...scope, requestNamespace: "mcp-core-session-2" },
    );
    expect(discarded.isError).toBe(false);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-attachment-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  ),
);

const sendTargetId = ThreadId.make("send-target-thread");
const sendCommand = {
  commandId: CommandId.make("mcp-core-send"),
  commandType: "message.dispatch",
};

it.effect.each([
  {
    outcome: "says that the missing workspace could not be recreated",
    refusal: new ThreadManagement.ThreadManagementWorktreeRestoreError({
      threadId: sendTargetId,
      cause: new Error("The branch no longer exists."),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "thread_not_sendable",
      message:
        "Couldn't recreate the missing workspace of thread send-target-thread, so the message was not sent. The branch no longer exists.",
    },
  },
  {
    outcome: "passes on the text reason of an orchestrator rejection",
    refusal: new OrchestratorCommandRejectedError({
      ...sendCommand,
      cause: "Thread send-target-thread is deleted.",
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "Thread send-target-thread is deleted.",
    },
  },
  {
    outcome: "keeps an internal dispatch cause private",
    refusal: new OrchestratorDispatchError({
      ...sendCommand,
      cause: new Error("private-storage-path"),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "The operation could not be completed.",
    },
  },
])("t3_thread_send_attachments $outcome", ({ refusal, reply }) => {
  const stored = ChatImageAttachment.make({
    type: "image",
    id: "owned-image",
    name: "original.png",
    mimeType: "image/png",
    sizeBytes: 12,
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "t3_thread_send_attachments",
        arguments: { threadId: sendTargetId, message: "See the file.", attachments: [stored] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toEqual(reply);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...McpToolAccessTestkit.idleThreadProjection(
                  McpToolAccessTestkit.liveThreadShell(sendTargetId),
                ),
                messages: [{ attachments: [stored] }],
              } as never),
            sendToThread: () => Effect.fail(refusal),
          }),
        ),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-attachment-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  );
});

it.effect(
  "t3_thread_list settled:false with an empty statuses list lists the unsettled threads",
  () => {
    const unsettled = McpToolAccessTestkit.liveThreadShell(ThreadId.make("unsettled-thread"));
    const settled = {
      ...McpToolAccessTestkit.liveThreadShell(ThreadId.make("settled-thread")),
      settledOverride: "settled",
    } as const;
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: "t3_thread_list",
          arguments: {
            projectId: unsettled.projectId,
            settled: false,
            statuses: [],
            fields: "full",
          },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("full-access"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        threads: [{ threadId: unsettled.id, settled: false }],
        total: 1,
      });
    }).pipe(
      Effect.provide(
        layerOrchestratorMcpServer({
          threads: Layer.mock(ThreadManagement.ThreadManagementService)({
            listProjectThreads: () => Effect.succeed([unsettled, settled]),
            getShellSnapshot: () => Effect.succeed({ threads: [unsettled, settled] } as never),
          }),
          projects: Layer.mock(ProjectService.ProjectService)({
            getById: (projectId) =>
              Effect.succeedSome({
                id: projectId,
                title: "MCP test",
                workspaceRoot: "/repo",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              } as never),
          }),
        }),
      ),
    );
  },
);
