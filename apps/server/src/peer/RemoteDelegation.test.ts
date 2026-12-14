import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpThreadReadInput,
} from "@t3tools/contracts/orchestratorMcp";
import {
  ENVIRONMENT_DESCRIPTOR_PATH,
  type RepositoryIdentity,
} from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import packageJson from "../../package.json" with { type: "json" };
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Toolkit } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { resultFingerprint } from "../orchestration-v2/taskResultReadEvidence.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as ProjectHandlers from "../mcp/toolkits/project/handlers.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { originalDemandId } from "../orchestration-v2/demandId.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as SharedSettings from "../sharedSettings/SharedSettings.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  retryProbesAtOnce,
  servePeer,
} from "./PeerLinks.testkit.ts";
import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import { reviewVerdictSchema } from "../orchestration-v2/reviewRecord.ts";
import * as PeerLinkBack from "./PeerLinkBack.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import { SettlementRequests } from "./SettlementRequests.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { quotaAwareAuto: true });
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "proposed_plan" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly launchCalls: Ref.Ref<number>;
  readonly launched: Ref.Ref<ThreadLaunch.ThreadLaunchInput | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  readonly laterError: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of a run queued there behind the later one; once set, the thread settles on it. */
  readonly queuedReply: Ref.Ref<string | null>;
  /** A run there restarted, which its continuation finished with this reply. */
  readonly restart: Ref.Ref<{ readonly of: RunId; readonly reply: string } | null>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  /** While set, reading the thread there waits: completed once a read starts, released by `releaseRead`. */
  readonly holdRead: Ref.Ref<boolean>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  readonly holdFirstStop: Ref.Ref<boolean>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Runs once, as the next wait there is answered, before the laptop hears back. */
  readonly afterWait: Ref.Ref<Effect.Effect<void>>;
  /** Runs each time a stop there is answered, before the laptop hears back. */
  readonly afterStop: Ref.Ref<Effect.Effect<void>>;
  /** The threads settled there, in order. */
  readonly settles: Ref.Ref<ReadonlyArray<ThreadId>>;
  /** What the thread there recorded, its stops and settles, in order. */
  readonly order: Ref.Ref<
    ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks" | "settle">
  >;
  /** Runs once, as the next settle there arrives, before it is recorded. */
  readonly beforeSettle: Ref.Ref<Effect.Effect<void>>;
  /** Completed on the first settle recorded there. */
  readonly settledOnce: Deferred.Deferred<void>;
  /** Settles there fail this many times first, as on a machine too busy to record them. */
  readonly dropSettles: Ref.Ref<number>;
  /** The thread there waits on a question its run asked. */
  readonly question: Ref.Ref<boolean>;
  /** A run after the task's own on the thread there, with this status. */
  readonly laterRun: Ref.Ref<OrchestrationV2Run["status"] | null>;
  /** What the task's run gave `t3_submit_output`, when its launch asked for a result. */
  readonly output: Ref.Ref<OrchestrationV2Run["output"]>;
  /** A message someone else added to the thread there, beside the task's own. */
  readonly addedMessage: Ref.Ref<string | null>;
  /** The task's own message there, as someone edited it while its run was queued. */
  readonly editedInstruction: Ref.Ref<string | null>;
  /** Another run the box reports as the thread's answer, looking like the task's own one turn. */
  readonly answeredAs: Ref.Ref<RunId | null>;
  /** The launch reply names no run, as a task whose attach-run was lost recorded it. */
  readonly launchReplyRunless: Ref.Ref<boolean>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launchCalls: yield* Ref.make(0),
    launched: yield* Ref.make<ThreadLaunch.ThreadLaunchInput | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterError: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    queuedReply: yield* Ref.make<string | null>(null),
    restart: yield* Ref.make<{ readonly of: RunId; readonly reply: string } | null>(null),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    holdRead: yield* Ref.make(false),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    holdFirstStop: yield* Ref.make(false),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    afterWait: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    afterStop: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    settles: yield* Ref.make<ReadonlyArray<ThreadId>>([]),
    order: yield* Ref.make<
      ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks" | "settle">
    >([]),
    beforeSettle: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    settledOnce: yield* Deferred.make<void>(),
    dropSettles: yield* Ref.make(0),
    question: yield* Ref.make(false),
    laterRun: yield* Ref.make<OrchestrationV2Run["status"] | null>(null),
    output: yield* Ref.make<OrchestrationV2Run["output"]>(undefined),
    addedMessage: yield* Ref.make<string | null>(null),
    editedInstruction: yield* Ref.make<string | null>(null),
    answeredAs: yield* Ref.make<RunId | null>(null),
    launchReplyRunless: yield* Ref.make(false),
  } satisfies BoxThread;
});

const boxScratchProject = ProjectId.make("project:box-scratch");

/** The box's projects: its No project, more than a page of others, and this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  {
    id: boxScratchProject,
    title: "No project",
    workspaceRoot: "/srv/scratch",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

/** The box's own accounts: its codex instance is not named like the laptop's. */
const boxCodex = ProviderInstanceId.make("codex_box");
const boxClaude = ProviderInstanceId.make("claudeAgent_box");
const readyProvider = {
  enabled: true,
  installed: true,
  availability: "available",
  status: "ready",
  auth: { status: "authenticated" },
  models: [],
};
const boxProviders = [
  { ...readyProvider, instanceId: boxCodex, driver },
  { ...readyProvider, instanceId: boxClaude, driver: ProviderDriverKind.make("claudeAgent") },
] as unknown as ReadonlyArray<ServerProvider>;
const boxModelsWithOptions = ["gpt-5.4", "gpt-6"].map((slug) => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select" as const,
        options: ["low", "high", "max"].map((id) => ({ id, label: id })),
      },
      {
        id: "serviceTier",
        label: "Service tier",
        type: "select" as const,
        options: ["priority", "fast"].map((id) => ({ id, label: id })),
      },
      {
        id: "cyberAccessProgram",
        label: "Cyber access program",
        type: "select" as const,
        options: ["standard", "daybreak"].map((id) => ({ id, label: id })),
      },
    ],
  },
}));
/** The laptop's own account, which names its model by an alias and has Ultracode as an option. */
const laptopProviders = [
  {
    ...readyProvider,
    instanceId,
    driver,
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        aliases: ["gpt"],
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra high" },
              ],
            },
            { id: "ultracode", label: "Ultracode", type: "boolean" },
          ],
        },
      },
    ],
  },
] as unknown as ReadonlyArray<ServerProvider>;

/** What the box offers: its providers, its project tools and its settings. */
interface BoxSetup {
  readonly previewQuotaRoute?: NonNullable<
    ThreadManagement.ThreadManagementService["Service"]["previewQuotaRoute"]
  >;
  readonly beforeLaunch?: (
    input: ThreadLaunch.ThreadLaunchInput,
  ) => Effect.Effect<void, ThreadLaunch.ThreadLaunchError>;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly projectRegistration?: typeof McpHttpServer.layerProjectRegistration;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  /** How the box answers whether a new worktree can start from its base. */
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  /** Why Git gave the box no repository for its projects, when it gave none. */
  readonly repositoryLookupFailure?: RepositoryIdentityResolver.RepositoryIdentityLookupError;
  /** Host resource snapshot reported in the box's capabilities().capacity. */
  readonly hostMetrics?: HostResourcesSnapshot;
}

interface BoxLaunch {
  input: ThreadLaunch.ThreadLaunchInput;
  state: BoxThread;
  runId: RunId;
  laterRunId: RunId;
}

const serveBox = (
  thread: BoxThread,
  projects = boxProjects,
  setup: BoxSetup = {},
  descriptor = box,
) => {
  const launches = new Map<ThreadId, BoxLaunch>();
  const { tools, threads } = boxToolkitLayer(thread, projects, launches, setup);
  return servePeer(descriptor, tools, Layer.empty, { threads, settings: setup.settings }).pipe(
    Effect.map((peer) => ({ ...peer, launches })),
  );
};

/** The model a delegated task was launched with on the box. */
const launchedSelection = (
  b: { readonly launches: Map<ThreadId, BoxLaunch> },
  result: { readonly structuredContent?: unknown },
) => {
  const { remoteChild } = result.structuredContent as { remoteChild: { threadId: ThreadId } };
  return b.launches.get(remoteChild.threadId)?.input.modelSelection;
};

const launchFields = ProjectToolkit.tools.t3_thread_launch.parametersSchema.fields;

/** The box's tools, with a `t3_thread_launch` that takes these arguments, as another version's. */
const launchRegistration = (fields: Schema.Struct.Fields) =>
  McpHttpServer.toolkitRegistration(
    Toolkit.make(
      ...Object.values({
        ...ProjectToolkit.tools,
        t3_thread_launch: ProjectToolkit.tools.t3_thread_launch.setParameters(
          Schema.Struct(fields),
        ),
      }),
    ) as unknown as typeof ProjectToolkit,
    ProjectHandlers.layer,
  );

/** A box that cannot match remotes, distinguish inherited options or pick a role's model. */
const {
  inheritedOptionIds: _inheritedOptionIds,
  matchedRemote: _matchedRemote,
  delegatedTaskRole: _delegatedTaskRole,
  ...olderLaunchFields
} = launchFields;
const layerOlderProjectRegistration = launchRegistration(olderLaunchFields);

const boxRunId = RunId.make("run:box");
const boxProviderThread = "provider-thread:box";
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (
  thread: BoxThread,
  projects: ReadonlyArray<Project>,
  launches: Map<ThreadId, BoxLaunch>,
  {
    providers = boxProviders,
    previewQuotaRoute,
    beforeLaunch,
    projectRegistration = McpHttpServer.layerProjectRegistration,
    settings = {},
    checkWorktreeBase = () => Effect.void,
    repositoryLookupFailure,
    hostMetrics,
  }: BoxSetup = {},
) => {
  const interrupts = new Set<string>();
  const projectById = (projectId: ProjectId) =>
    Effect.succeed(Option.fromNullishOr(projects.find(({ id }) => id === projectId)));
  const shellOf = (threadId: ThreadId) => {
    const input = launches.get(threadId)?.input;
    return Effect.succeed(
      input
        ? {
            ...liveThreadShell(threadId, input),
            projectId: input.projectId,
            title: input.title,
            modelSelection: input.modelSelection,
            providerInstanceId: input.modelSelection.instanceId,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
            ...(input.linkOrigin && { linkOrigin: input.linkOrigin }),
            ...(input.delegatedFrom && { delegatedFrom: input.delegatedFrom }),
          }
        : null,
    );
  };
  const runOf = (threadId: ThreadId, status: OrchestrationV2Run["status"]) =>
    ({
      id: launches.get(threadId)!.runId,
      threadId,
      ordinal: 1,
      status,
      modelSelection: launches.get(threadId)!.input.modelSelection,
      providerInstanceId: launches.get(threadId)!.input.modelSelection.instanceId,
      providerThreadId: boxProviderThread,
      activeAttemptId: "attempt:box",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: DateTime.makeUnsafe(0),
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      const launch = launches.get(threadId);
      if (!launch || !shell) return null as never;
      const { state, input, runId, laterRunId } = launch;
      const status = yield* Ref.get(state.status);
      const runless = yield* Ref.get(state.runless);
      const laterRun = yield* Ref.get(state.laterRun);
      const question = yield* Ref.get(state.question);
      const model = yield* Ref.get(state.executedModel);
      const output = yield* Ref.get(state.output);
      const added = yield* Ref.get(state.addedMessage);
      const edited = yield* Ref.get(state.editedInstruction);
      const instruction = input.initialMessage;
      return {
        ...idleThreadProjection(shell),
        messages: [
          ...(instruction?.messageId === undefined
            ? []
            : [{ id: instruction.messageId, text: edited ?? instruction.text, attachments: [] }]),
          ...(added === null
            ? []
            : [{ id: MessageId.make("message:box-added"), text: added, attachments: [] }]),
        ] as never,
        attempts: [{ id: "attempt:box" }] as never,
        providerThreads: [{ id: boxProviderThread, driver }] as never,
        runs:
          runless || !input.initialMessage?.messageId
            ? []
            : [
                {
                  ...runOf(threadId, status),
                  userMessageId: input.initialMessage.messageId,
                  ...(input.initialMessage.outputSchema === undefined
                    ? {}
                    : { outputSchema: input.initialMessage.outputSchema }),
                  ...(output === undefined ? {} : { output }),
                },
                ...(laterRun === null
                  ? []
                  : [{ ...runOf(threadId, laterRun), id: laterRunId, ordinal: 2 }]),
              ],
        runtimeRequests: question
          ? [
              {
                id: "request:box-question",
                runId,
                kind: "user_input",
                status: "pending",
              } as never,
            ]
          : [],
        providerTurns: (model === null
          ? []
          : [{ runAttemptId: "attempt:box", ordinal: 1, model }]) as never,
      };
    });
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (
    threadId: ThreadId,
    commandId: string,
    kind: "interrupt" | "thread.stop" | "delegated-tasks",
  ) =>
    Effect.gen(function* () {
      const thread = launches.get(threadId)!.state;
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      yield* Ref.update(thread.order, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  const layerBoxThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    ...(previewQuotaRoute ? { previewQuotaRoute } : {}),
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId) => projectionOf(threadId),
    getRunCount: (threadId) =>
      projectionOf(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    hasReceipt: () => Effect.succeed(false),
    getMessagesById: (threadId, messageIds) => {
      const message = launches.get(threadId)?.input.initialMessage;
      return Effect.succeed(
        new Map(
          message?.messageId !== undefined && messageIds.includes(message.messageId)
            ? [[message.messageId, message] as const]
            : [],
        ) as never,
      );
    },
    waitForThread: (input) =>
      Effect.gen(function* () {
        const { state: thread, runId, laterRunId } = launches.get(input.threadId)!;
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) return yield* Effect.never;
        if (input.runId === laterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // Settled, the thread's answer is the run queued behind it, once there is one.
          const queued =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.queuedReply)) !== null;
          // A restarted run is reported as its continuation, as the box follows the chain.
          const restarted = (yield* Ref.get(thread.restart))?.of;
          const latest = (runId: RunId) => (runId === restarted ? continuationOf(runId) : runId);
          return {
            threadId: input.threadId,
            run: {
              id: latest(laterRunId),
              status: Option.isSome(laterDone) ? "completed" : "running",
            } as OrchestrationV2Run,
            timedOut: Option.isNone(laterDone),
            ...(queued
              ? {
                  resultRun: {
                    id: latest(boxQueuedRunId),
                    status: "completed",
                  } as OrchestrationV2Run,
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: { id: runId, status: yield* Ref.get(thread.status) } as OrchestrationV2Run,
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled)
              ? { resultRun: { id: laterRunId, status: "completed" } as OrchestrationV2Run }
              : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        yield* Ref.getAndSet(thread.afterWait, Effect.void).pipe(Effect.flatten);
        const own = (yield* projectionOf(input.threadId)).runs.find(({ id }) => id === runId);
        const status = yield* Ref.get(thread.status);
        const answeredAs = yield* Ref.get(thread.answeredAs);
        return {
          threadId: input.threadId,
          run: (later
            ? { id: laterRunId, status: "completed" }
            : { ...own, id: runId, status }) as OrchestrationV2Run,
          timedOut: Option.isNone(done),
          ...(answeredAs === null
            ? {}
            : { resultRun: { ...own, id: answeredAs, status } as OrchestrationV2Run }),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        const { state: thread, runId, laterRunId } = launches.get(threadId)!;
        if (options.afterPosition === 299 && options.itemId === undefined) {
          yield* Ref.getAndSet(thread.beforeTail, Effect.void).pipe(Effect.flatten);
        }
        if (
          (yield* Ref.get(thread.holdRead)) ||
          (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill)))
        ) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const queued = yield* Ref.get(thread.queuedReply);
        const error = yield* Ref.get(thread.error);
        const laterError = yield* Ref.get(thread.laterError);
        const restart = yield* Ref.get(thread.restart);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: laterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(laterError === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-error"),
                    runId: laterRunId,
                    text: laterError,
                    type: "error",
                  },
                ]),
            ...(queued === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:queued-reply"),
                    runId: boxQueuedRunId,
                    text: queued,
                    type: "assistant_message",
                  },
                ]),
            ...(restart === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:restarted-reply"),
                    runId: continuationOf(restart.of),
                    text: restart.reply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter((entry) => options.view === "activity" || entry.type !== "error")
            : replies.filter((entry) => entry.id === options.itemId);
        const matching = visible
          .filter((entry) => entry.position > (options.afterPosition ?? -1))
          .slice(0, yield* Ref.get(thread.pageSize));
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: threadId,
            sourceItemId: id,
            item: {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
              ...(type === "error"
                ? { type, failure: { message: text } }
                : type === "proposed_plan"
                  ? { type, planId: PlanId.make(`plan:${id}`), markdown: text, streaming: false }
                  : {
                      type: "assistant_message" as const,
                      messageId: MessageId.make(`message:${id}`),
                      text,
                      streaming: false,
                    }),
            } as never,
          })),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier: false,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.threadId, input.commandId, "interrupt").pipe(
        Effect.as({ type: "interrupt_requested", run: runOf(input.threadId, "running") } as never),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.threadId, command.commandId, "thread.stop").pipe(
            Effect.tap(() =>
              Ref.get(launches.get(command.threadId)!.state.afterStop).pipe(Effect.flatten),
            ),
            Effect.tap(() =>
              Effect.gen(function* () {
                const thread = launches.get(command.threadId)!.state;
                if (!(yield* Ref.getAndSet(thread.holdFirstStop, false))) return;
                yield* Deferred.succeed(thread.stopStarted, undefined);
                yield* Deferred.await(thread.releaseStop);
              }),
            ),
            Effect.as({ sequence: 0, storedEvents: [] } as never),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.threadId, input.commandId, "delegated-tasks"),
    organizeThread: (input) => {
      const thread = launches.get(input.threadId)!.state;
      return input.action === "settle"
        ? Ref.getAndSet(thread.beforeSettle, Effect.void).pipe(
            Effect.flatten,
            Effect.andThen(Ref.modify(thread.dropSettles, (left) => [left, Math.max(0, left - 1)])),
            Effect.flatMap((left) =>
              left > 0
                ? Effect.fail(
                    new Orchestrator.OrchestratorDispatchError({
                      commandId: input.commandId,
                      commandType: "thread.settle",
                    }),
                  )
                : Ref.update(thread.settles, (seen) => [...seen, input.threadId]).pipe(
                    Effect.andThen(
                      Ref.update(thread.order, (seen) => [...seen, "settle" as const]),
                    ),
                    Effect.andThen(Deferred.succeed(thread.settledOnce, undefined)),
                    Effect.as({ sequence: 0 }),
                  ),
            ),
          )
        : Effect.die(`The box does not expect ${input.action}`);
    },
    sendToThread: (input) => {
      const { state: thread, laterRunId } = launches.get(input.threadId)!;
      return Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as(
          (input.mode === "queue"
            ? { run: { id: boxQueuedRunId, status: "queued" }, delivery: "queued" }
            : { run: { id: laterRunId, status: "running" }, delivery: "started" }) as never,
        ),
      );
    },
  });
  const layerBoxLaunches = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    checkWorktreeBase,
    launch: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.launchCalls, (count) => count + 1);
        const threadId = input.threadId!;
        const accepted = launches.get(threadId);
        if (accepted) {
          if (accepted.input.commandId !== input.commandId)
            return yield* Effect.die("A different command already launched this box thread");
          return { threadId, projection: yield* projectionOf(threadId), resumed: true };
        }
        if (beforeLaunch) yield* beforeLaunch(input);
        const state = launches.size === 0 ? thread : yield* makeBoxThread;
        launches.set(threadId, {
          state,
          input,
          runId: state === thread ? boxRunId : RunId.make(`run:${threadId}`),
          laterRunId: state === thread ? boxLaterRunId : RunId.make(`later:${threadId}`),
        });
        yield* Ref.set(state.launched, input);
        yield* Effect.flatten(Ref.get(thread.afterLaunch));
        const projection = yield* projectionOf(threadId);
        return {
          threadId,
          projection: (yield* Ref.get(state.launchReplyRunless))
            ? { ...projection, runs: [] }
            : projection,
          resumed: false,
        };
      }),
  });
  const tools = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    projectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({ receipts: () => Effect.succeed([]) }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
      ),
    ),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(SettlementRequests)({}),
        Layer.mock(PeerLinkBack.PeerLinkBack)({}),
        Layer.mock(SharedSettings.SharedSettings)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
      ),
    ),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/p",
        ensureScratchProject: Effect.succeed({ projectId: boxScratchProject }),
      }),
    ),
    // A worktree that names no base starts from the box's default branch.
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        resolvePrimaryRemoteName: () => Effect.succeed("origin"),
        resolveDefaultBranchName: () => Effect.succeed("main"),
        resolveCommit: () => Effect.succeed({ commitSha: "f".repeat(40) } as never),
      }),
    ),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-box-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed(providers.map((provider) => provider.instanceId)),
      }),
    ),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: projectById,
        getWithRepositoryIdentity: (projectId) =>
          repositoryLookupFailure === undefined
            ? projectById(projectId)
            : Effect.fail(repositoryLookupFailure),
        // More than a page, so finding the project with this repository pages.
        listPage: ({ cursor, limit }) =>
          repositoryLookupFailure === undefined
            ? Effect.succeed({
                projects: projects.slice(cursor, cursor + limit),
                nextCursor: cursor + limit < projects.length ? cursor + limit : null,
              })
            : Effect.fail(repositoryLookupFailure),
      }),
    ),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(settings),
        MemoryAdmission.layerTest(),
        hostMetrics === undefined
          ? Layer.empty
          : Layer.succeed(HostResources.HostResources, { read: Effect.succeed(hostMetrics) }),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
  return { tools, threads: layerBoxThreads };
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const isProjectOperationError = Schema.is(ProjectService.ProjectOperationError);
const decodeDelegation = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const isRepositoryLookupError = Schema.is(RepositoryIdentityResolver.RepositoryIdentityLookupError);

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  {
    /** Runs as each follow attempt here starts, on its follower's fiber. */
    beforeFollow = Effect.void,
    identity = { canonicalKey: "github.com/acme/app" } as RepositoryIdentity,
    remotes = ["origin"],
    hostMetrics,
    headPushed,
    providers = laptopProviders,
  }: {
    readonly beforeFollow?: Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
    readonly identity?: RepositoryIdentity | ProjectService.ProjectRepositoryReadError | null;
    readonly remotes?: ReadonlyArray<string>;
    readonly hostMetrics?: HostResourcesSnapshot;
    readonly headPushed?: boolean;
    readonly providers?: ReadonlyArray<ServerProvider>;
  } = {},
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const adapterRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
    const layerLaptopProject = Layer.mock(ProjectService.ProjectService)({
      getById: () =>
        Effect.succeedSome({
          workspaceRoot: "/home/me/app",
          repositoryIdentity: null,
        } as never),
      getWithRepositoryIdentity: () =>
        isProjectOperationError(identity) || isRepositoryLookupError(identity)
          ? Effect.fail(identity)
          : Effect.succeedSome({
              workspaceRoot: "/home/me/app",
              repositoryIdentity: identity,
            } as never),
    });
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        adapterRegistry,
        { databaseLayer: layerDatabase, runEffectWorker: false, inMemoryCheckpoints: true },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
          take: Effect.never,
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(
        Layer.mergeAll(layerOrchestrator, ServerSettings.layerTest(), MemoryAdmission.layerTest()),
      ),
    );
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(Layer.mock(CommandRunner.CommandRunner)({})),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  // Read at each call, so a test's spy on the service's dispatch sees these too.
                  dispatch: (...args: Parameters<typeof threads.dispatch>) =>
                    threads.dispatch(...args),
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(layerLaptopProject),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/p",
              isScratchProject: (projectId) => Effect.succeed(projectId === laptopScratchProject),
            }),
          ),
        ),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
          Layer.mock(SettlementRequests)({}),
          Layer.mock(PeerLinkBack.PeerLinkBack)({}),
          Layer.mock(SharedSettings.SharedSettings)({}),
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers),
        }),
      ),
      Layer.provide(adapterRegistry),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(layerLaptopProject),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
      Layer.provide(
        hostMetrics === undefined
          ? Layer.empty
          : Layer.succeed(HostResources.HostResources, {
              read: Effect.succeed(hostMetrics),
            }),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveCommit: () => Effect.succeed({ commitSha: parentCommit } as never),
          execute: ({ args }) =>
            args.join(" ") === "remote"
              ? Effect.succeed({ stdout: remotes.map((name) => `${name}\n`).join("") } as never)
              : args.join(" ") === "branch -r --contains HEAD" && headPushed !== undefined
                ? Effect.succeed({ stdout: headPushed ? "  origin/main\n" : "" } as never)
                : Effect.die(`The laptop does not expect git ${args.join(" ")}`),
        }),
      ),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

const laptopScratchProject = ProjectId.make("project:laptop-scratch");
const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentDemand = originalDemandId("message", parentThreadId, "message:seed-user:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  projectId = ProjectId.make("project:laptop"),
  parentModelSelection: ModelSelection = modelSelection,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId,
      title: "Laptop parent",
      workKey: "AB#9452",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        parentRunEvent(now, parentModelSelection),
      ],
    });
  });

/** The parent's run as `run.updated`: the one its agent delegates from, or a later one. */
const parentRunEvent = (
  now: DateTime.Utc,
  parentSelection: ModelSelection,
  run: {
    readonly id: RunId;
    readonly ordinal: number;
    readonly userMessageId: MessageId;
    readonly demandId: string;
    readonly status: "running" | "completed";
  } = {
    id: parentRunId,
    ordinal: 1,
    userMessageId: MessageId.make("message:seed-user:laptop-parent"),
    demandId: parentDemand,
    status: "running",
  },
) =>
  ({
    id: EventId.make(`event:${run.id}:${run.status}`),
    type: "run.updated",
    threadId: parentThreadId,
    runId: run.id,
    nodeId: parentRootNode,
    providerInstanceId: instanceId,
    occurredAt: now,
    payload: {
      demandId: run.demandId,
      id: run.id,
      threadId: parentThreadId,
      ordinal: run.ordinal,
      providerInstanceId: instanceId,
      modelSelection: parentSelection,
      providerThreadId: ProviderThreadId.make("provider-thread:laptop-parent"),
      userMessageId: run.userMessageId,
      rootNodeId: parentRootNode,
      activeAttemptId: null,
      status: run.status,
      requestedAt: now,
      startedAt: now,
      completedAt: run.status === "completed" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  }) as const;

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("the box replays a keyed launch with its original run's current status", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
      yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b, "full-access");
      const client = Context.get(linking, PeerMcpClient.PeerMcpClient);
      const hooks = yield* Ref.make(0);
      yield* Ref.set(
        thread.afterLaunch,
        Ref.update(hooks, (count) => count + 1),
      );
      const launch = (clientRequestId: string, message: string) =>
        client.call({
          environmentId: box.environmentId,
          tool: "t3_thread_launch",
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          arguments: {
            projectId: boxProject,
            modelSelection: { instanceId: boxCodex, model: "gpt-5.4" },
            title: "Remote suite",
            clientRequestId,
            message,
          },
          success: ProjectToolkit.tools.t3_thread_launch.successSchema,
        });
      const first = yield* launch("suite-a", "Original suite");
      expect(first).toMatchObject({ runId: boxRunId, status: "running" });
      yield* Ref.set(thread.status, "completed");
      const second = yield* launch("suite-b", "Another suite");
      expect(second.status).toBe("running");
      expect(yield* launch("suite-a", "Original suite")).toEqual({ ...first, status: "completed" });
      expect(yield* Ref.get(hooks)).toBe(2);
      expect(second.runId).not.toBe(first.runId);
      expect((yield* Ref.get(thread.launched))?.initialMessage?.text).toBe("Original suite");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the box accepts an explicit settle for a completed thread without a worktree", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
      yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b, "full-access");
      const client = Context.get(linking, PeerMcpClient.PeerMcpClient);
      const limits = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const { threadId } = yield* client.call({
        environmentId: box.environmentId,
        tool: "t3_thread_launch",
        limits,
        arguments: {
          projectId: boxProject,
          modelSelection: { instanceId: boxCodex, model: "gpt-5.4" },
          title: "Remote suite",
          message: "Run the suite.",
        },
        success: ProjectToolkit.tools.t3_thread_launch.successSchema,
      });
      yield* Ref.set(thread.status, "completed");
      yield* client.call({
        environmentId: box.environmentId,
        tool: "t3_thread_organize",
        limits,
        arguments: { threadId, action: "settle" },
        success: ThreadToolkit.tools.t3_thread_organize.successSchema,
      });
      expect(yield* Ref.get(thread.settles)).toEqual([threadId]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect((yield* Ref.get(thread.launched))?.threadId).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect((yield* Ref.get(thread.launched))?.delegatedFrom).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // ...and serving the demand the parent's run serves here.
      expect((yield* Ref.get(thread.launched))?.initialMessage?.demandId).toBe(parentDemand);
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
        observedAt: expect.any(String),
        resultFingerprint: resultFingerprint("All 412 tests pass on the box."),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["no active parent run", "a newer run owned by another provider"] as const)(
  "preserves remote observation guards with %s",
  (observer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const observingRun: OrchestrationV2Run =
          observer === "no active parent run"
            ? { ...parentRun, status: "completed", completedAt: now }
            : {
                id: RunId.make("run:laptop-other-provider"),
                threadId: parentThreadId,
                ordinal: parentRun.ordinal + 1,
                providerInstanceId: otherInstanceId,
                modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                providerThreadId: null,
                userMessageId: MessageId.make("message:laptop-other-provider"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "preparing",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: observingRun.id,
              providerInstanceId: observingRun.providerInstanceId,
              occurredAt: now,
              payload: observingRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        if (observer === "no active parent run") {
          expect(status.isError).toBe(true);
          expect(status.content).toEqual([
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              }),
            },
          ]);
          const unacknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentIds: [delegated.taskId] },
          );
          expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
          expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          return;
        }
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Remote result remains available.",
        });
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        // A superseded provider run must not acknowledge or consume the result for a newer run owned by another provider.
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "claimed",
          observedByRunId: null,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "with the beta off here, a task already running there still ends, and no new one starts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const refused = yield* a.call("delegate_task", {
          task: "Run the linter on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "lint-on-box",
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain(
          PeerForwarding.linkedEnvironmentsOff.message,
        );
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All 412 tests pass on the box.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, boxProjects, {
        providers: [
          ...boxProviders,
          {
            ...readyProvider,
            instanceId,
            driver,
            models: boxModelsWithOptions.map((model) =>
              model.slug === "gpt-5.4" ? { ...model, aliases: ["gpt"] } : model,
            ),
          } as unknown as ServerProvider,
        ],
      });
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      // The parent runs with full access; the link allows less.
      yield* linkTo(a.links, b, "auto-accept-edits");
      const effort = { id: "reasoningEffort", value: "high" };
      const tier = { id: "serviceTier", value: "priority" };
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const standard = { id: "cyberAccessProgram", value: "standard" };
      // The parent names its model by the laptop's alias, which the box may map elsewhere.
      yield* seedParent(a, undefined, {
        ...modelSelection,
        model: "gpt",
        options: [effort, tier, standard],
      });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        kind: "run",
        round: 2,
        target: { environmentId: box.environmentId, options: { reasoningEffort: "max" } },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model by its slug and options, the given option over its own, and the
      // link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launched)).toMatchObject({
        workKey: "AB#9452",
        kind: "run",
        round: 2,
        modelSelection: {
          ...modelSelection,
          options: [{ ...effort, value: "max" }, tier, standard],
        },
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
      });

      // An alias is the box's to resolve, so it takes only the given options.
      for (const [name, inheritedOptions] of [
        ["gpt", []],
        ["gpt-5.4", [tier, standard]],
      ] as const) {
        const named = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: {
            environmentId: box.environmentId,
            model: name,
            options: { reasoningEffort: "max" },
          },
          clientRequestId: `named:${name}`,
        });
        expect(named.isError, JSON.stringify(named.content)).toBe(false);
        expect(launchedSelection(b, named)).toEqual({
          ...modelSelection,
          model: name,
          options: [{ ...effort, value: "max" }, ...inheritedOptions],
        });
      }

      // An option given twice is refused, not settled by the merge.
      const repeated = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "reasoningEffort", value: "max" },
          ],
        },
        clientRequestId: "repeated",
      });
      expect(repeated.isError).toBe(true);
      expect(JSON.stringify(repeated.content)).toContain(
        "Option reasoningEffort was specified more than once.",
      );

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a task there is refused an option the box's model lacks, and drops an inherited one",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        // The box's account offers reasoning effort for the parent's model but no service tier.
        const b = yield* serveBox(thread, boxProjects, {
          providers: [
            {
              ...readyProvider,
              instanceId,
              driver,
              models: [
                {
                  slug: "gpt-5.4",
                  name: "gpt-5.4",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "reasoningEffort",
                        label: "Reasoning",
                        type: "select",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "high", label: "High", isDefault: true },
                        ],
                      },
                      {
                        id: "effort",
                        label: "Effort",
                        type: "select",
                        options: [
                          { id: "high", label: "High" },
                          { id: "xhigh", label: "Extra high" },
                        ],
                      },
                      { id: "ultracode", label: "Ultracode", type: "boolean" },
                    ],
                  },
                },
              ],
            } as unknown as ServerProvider,
          ],
        });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a, ProjectId.make("project:laptop"), {
          ...modelSelection,
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "fast" },
            // A legacy effort: xhigh with Ultracode on.
            { id: "effort", value: "ultracode" },
          ],
        });

        // Given options are the box's to refuse, also when they replace every inherited one.
        for (const [key, options] of [
          ["given", [{ id: "serviceTier", value: "fast" }]],
          [
            "given-all",
            [
              { id: "reasoningEffort", value: "low" },
              { id: "serviceTier", value: "fast" },
              { id: "effort", value: "high" },
              { id: "ultracode", value: false },
            ],
          ],
        ] as const) {
          const given = yield* a.call("delegate_task", {
            task: "Run the suite on the box.",
            target: { environmentId: box.environmentId, options },
            clientRequestId: key,
          });
          expect(given.isError, key).toBe(true);
          expect(JSON.stringify(given.content)).toContain(
            "rejected options: Unknown option serviceTier; supported options: reasoningEffort, effort, ultracode.",
          );
        }
        expect(yield* Ref.get(thread.launched)).toBeNull();

        const inherited = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "inherited",
        });
        expect(inherited.isError, JSON.stringify(inherited.content)).toBe(false);
        expect(launchedSelection(b, inherited)).toEqual({
          ...modelSelection,
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "effort", value: "xhigh" },
            { id: "ultracode", value: true },
          ],
        });

        // A given effort replaces the legacy one's level and keeps its Ultracode, as here.
        const effort = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId, options: [{ id: "effort", value: "high" }] },
          clientRequestId: "effort",
        });
        expect(effort.isError, JSON.stringify(effort.content)).toBe(false);
        expect(launchedSelection(b, effort)).toEqual({
          ...modelSelection,
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "effort", value: "high" },
            { id: "ultracode", value: true },
          ],
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "remote delegation normalizes thinking_level on laptop overrides, box inherited drops, and linked Auto previews",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thoughtProviders = [
          {
            instanceId,
            driver,
            models: [
              {
                slug: modelSelection.model,
                name: modelSelection.model,
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "thought_level",
                      label: "Thinking Level",
                      type: "select",
                      options: [
                        { id: "low", label: "Low" },
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High" },
                      ],
                    },
                  ],
                },
              },
            ],
          } as unknown as ServerProvider,
        ];
        const bothThinkingOptionsProviders = [
          {
            instanceId,
            driver,
            models: [
              {
                slug: modelSelection.model,
                name: modelSelection.model,
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "thought_level",
                      label: "Thinking Level",
                      type: "select",
                      options: [
                        { id: "low", label: "Low" },
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High" },
                      ],
                    },
                    {
                      id: "thinking_level",
                      label: "Legacy Thinking Level",
                      type: "select",
                      options: [
                        { id: "low", label: "Low" },
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High" },
                      ],
                    },
                  ],
                },
              },
            ],
          } as unknown as ServerProvider,
        ];

        // 1. Laptop-side `given` normalization: overriding thought_level=high with
        //    legacy thinking_level=low replaces cleanly before overrideOptions instead of sending a colliding pair.
        const thread1 = yield* makeBoxThread;
        const b1 = yield* serveBox(thread1, boxProjects, { providers: thoughtProviders });
        const offers1 = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db1 = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a1 = yield* makeLaptop(db1, offers1, undefined, { providers: thoughtProviders });
        yield* linkTo(a1.links, b1, "full-access");
        yield* seedParent(a1, ProjectId.make("project:laptop"), {
          ...modelSelection,
          options: [{ id: "thought_level", value: "high" }],
        });
        const overrideLegacyGiven = yield* a1.call("delegate_task", {
          task: "Override thought_level with legacy thinking_level.",
          target: {
            environmentId: box.environmentId,
            options: [{ id: "thinking_level", value: "low" }],
          },
          clientRequestId: "ag-laptop-given",
        });
        expect(overrideLegacyGiven.isError, JSON.stringify(overrideLegacyGiven.content)).toBe(
          false,
        );
        expect(launchedSelection(b1, overrideLegacyGiven)).toEqual({
          ...modelSelection,
          options: [{ id: "thought_level", value: "low" }],
        });

        // 2. Laptop-side `inherited` normalization: overriding inherited legacy
        //    thinking_level=high with thought_level=low replaces cleanly before overrideOptions even when the box
        //    accepts both option IDs.
        const thread2 = yield* makeBoxThread;
        const b2 = yield* serveBox(thread2, boxProjects, {
          providers: bothThinkingOptionsProviders,
        });
        const offers2 = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db2 = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a2 = yield* makeLaptop(db2, offers2, undefined, { providers: thoughtProviders });
        yield* linkTo(a2.links, b2, "full-access");
        yield* seedParent(a2, ProjectId.make("project:laptop"), {
          ...modelSelection,
          options: [{ id: "thinking_level", value: "high" }],
        });
        const overrideLegacyInherited = yield* a2.call("delegate_task", {
          task: "Override inherited thinking_level with thought_level.",
          target: {
            environmentId: box.environmentId,
            options: [{ id: "thought_level", value: "low" }],
          },
          clientRequestId: "ag-laptop-inherited",
        });
        expect(
          overrideLegacyInherited.isError,
          JSON.stringify(overrideLegacyInherited.content),
        ).toBe(false);
        expect(launchedSelection(b2, overrideLegacyInherited)).toEqual({
          ...modelSelection,
          options: [{ id: "thought_level", value: "low" }],
        });

        // 3. Box-side unrunnable inherited drop: inherited thinking_level=xhigh drops cleanly on a box offering low..high.
        const thread3 = yield* makeBoxThread;
        const b3 = yield* serveBox(thread3, boxProjects, { providers: thoughtProviders });
        const offers3 = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db3 = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a3 = yield* makeLaptop(db3, offers3);
        yield* linkTo(a3.links, b3, "full-access");
        yield* seedParent(a3, ProjectId.make("project:laptop"), {
          ...modelSelection,
          options: [{ id: "thinking_level", value: "xhigh" }],
        });
        const dropped = yield* a3.call("delegate_task", {
          task: "Run on box with unrunnable inherited thinking_level.",
          target: { environmentId: box.environmentId },
          clientRequestId: "ag-legacy-drop",
        });
        expect(dropped.isError, JSON.stringify(dropped.content)).toBe(false);
        expect(launchedSelection(b3, dropped)).toEqual({
          ...modelSelection,
          options: [],
        });

        // 4. Linked Auto preview verification accepts normalized thought_level matching legacy thinking_level
        //    target.options, and rejects mismatched values with provider_unavailable.
        const agDriver = ProviderDriverKind.make("antigravity");
        const agBox = ProviderInstanceId.make("antigravity-box");
        let previewValue = "high";
        const thread4 = yield* makeBoxThread;
        const b4 = yield* serveBox(thread4, boxProjects, {
          providers: thoughtProviders,
          previewQuotaRoute: () =>
            Effect.succeed({
              kind: "ready" as const,
              selection: {
                instanceId: agBox,
                model: "gemini-4-neon",
                options: [{ id: "thought_level", value: previewValue }],
              },
              driver: agDriver,
              entitlement: "verified-ag-entitlement",
              onCredits: false,
            }),
        });
        const offers4 = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const db4 = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a4 = yield* makeLaptop(db4, offers4);
        yield* linkTo(a4.links, b4, "full-access");
        yield* seedParent(a4, ProjectId.make("project:laptop"), {
          ...modelSelection,
          quotaAwareAuto: true,
        });
        const linkedAutoOk = yield* a4.call("delegate_task", {
          task: "Linked Auto task with legacy thinking_level.",
          target: {
            environmentId: box.environmentId,
            options: [{ id: "thinking_level", value: "high" }],
          },
          mode: "async",
          clientRequestId: "ag-linked-auto-ok",
        });
        expect(linkedAutoOk.isError, JSON.stringify(linkedAutoOk.content)).toBe(false);
        expect(launchedSelection(b4, linkedAutoOk)).toMatchObject({
          instanceId: agBox,
          model: "gemini-4-neon",
          quotaAwareAuto: true,
          options: [{ id: "thought_level", value: "high" }],
        });

        previewValue = "low";
        const linkedAutoMismatch = yield* a4.call("delegate_task", {
          task: "Linked Auto task whose preview returns mismatched thought_level.",
          target: {
            environmentId: box.environmentId,
            options: [{ id: "thinking_level", value: "high" }],
          },
          mode: "async",
          clientRequestId: "ag-linked-auto-mismatch",
        });
        expect(linkedAutoMismatch.isError).toBe(true);
        expect(JSON.stringify(linkedAutoMismatch.content)).toContain("provider_unavailable");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an old box takes inherited options but refuses required options and role routing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, boxProjects, {
        projectRegistration: layerOlderProjectRegistration,
      });
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      const parentModel = { ...modelSelection, options: [{ id: "serviceTier", value: "fast" }] };
      yield* seedParent(a, ProjectId.make("project:laptop"), parentModel);

      // An old box drops the matched remote of a worktree launch and still takes the task.
      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        isolation: "worktree",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect((yield* Ref.get(thread.launched))?.workspaceStrategy).toEqual({
        type: "worktree",
        baseRef: parentCommit,
        startFromOrigin: true,
      });
      expect(launchedSelection(b, result)).toEqual(parentModel);

      const task = "A task that requires the destination to support its selection.";
      const options = yield* a.call("delegate_task", {
        task,
        target: {
          environmentId: box.environmentId,
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      });
      expect(options.isError).toBe(true);
      expect(JSON.stringify(options.content)).toContain("does not take inheritedOptionIds");

      const role = yield* a.call("delegate_task", {
        task,
        role: "implementation",
        target: { environmentId: box.environmentId },
      });
      expect(role.isError).toBe(true);
      expect(JSON.stringify(role.content)).toContain("does not take delegatedTaskRole");
      expect(b.launches.size).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const autoParent: ModelSelection = { ...modelSelection, quotaAwareAuto: true };
// The box's codex account is not a default instance, so it is enabled once Settings lists it.
const boxCodexOn = { providerInstances: { [boxCodex]: { driver, enabled: true } } };
const boxImplementation = {
  instanceId: boxCodex,
  model: "gpt-5.4",
  options: [{ id: "reasoningEffort", value: "high" }],
};

it.effect.each([
  {
    name: "a role-only task uses the box's implementation model",
    parent: modelSelection,
    settings: {
      ...boxCodexOn,
      delegatedTaskModelSelections: { implementation: boxImplementation },
    },
    input: { role: "implementation" },
    started: boxImplementation,
  },
  {
    name: "an options-only target overrides the box's configured role without changing the model",
    parent: modelSelection,
    settings: {
      ...boxCodexOn,
      delegatedTaskModelSelections: { implementation: boxImplementation },
    },
    input: { role: "implementation", target: { options: { reasoningEffort: "low" } } },
    started: { ...boxImplementation, options: [{ id: "reasoningEffort", value: "low" }] },
  },
  {
    name: "a model-only target keeps its explicit choice despite a configured review role",
    parent: modelSelection,
    settings: {
      ...boxCodexOn,
      delegatedTaskModelSelections: { review: boxImplementation },
    },
    input: { role: "review", target: { model: "gpt-6" } },
    started: { instanceId, model: "gpt-6" },
  },
  {
    name: "a role configured with a missing model falls back to the parent's model",
    parent: modelSelection,
    settings: {
      ...boxCodexOn,
      delegatedTaskModelSelections: { implementation: { ...boxImplementation, model: "retired" } },
    },
    input: { role: "implementation" },
    started: modelSelection,
  },
  {
    name: "an Auto parent's task with auto:false starts on the parent's model",
    parent: autoParent,
    settings: boxCodexOn,
    input: { auto: false },
    started: modelSelection,
  },
  {
    name: "an Auto parent's task that names a model there runs it as named",
    parent: autoParent,
    settings: boxCodexOn,
    input: { target: { providerInstanceId: boxCodex, model: "gpt-5.4" } },
    started: { instanceId: boxCodex, model: "gpt-5.4" },
  },
])("$name", ({ parent, settings, input, started }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, boxProjects, {
        settings,
        providers: boxProviders.map((provider) =>
          provider.instanceId === boxCodex
            ? { ...provider, models: boxModelsWithOptions }
            : provider,
        ),
      });
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a, ProjectId.make("project:laptop"), parent);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        ...input,
        clientRequestId: "model-precedence",
        target: { environmentId: box.environmentId, ...input.target },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect((yield* Ref.get(thread.launched))?.modelSelection).toEqual(started);
      expect(result.structuredContent).toMatchObject({
        providerInstanceId: started.instanceId,
        model: started.model,
        options: "options" in started ? started.options : [],
      });

      const replay = yield* a.call("delegate_task", {
        task: "A changed request with the original key.",
        clientRequestId: "model-precedence",
        role: "research",
        target: { environmentId: box.environmentId, model: "gpt-6" },
      });
      expect(replay.isError, JSON.stringify(replay.content)).toBe(false);
      expect(replay.structuredContent).toEqual(result.structuredContent);
      expect(yield* Ref.get(thread.launchCalls)).toBe(1);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      const { taskId, remoteChild } = result.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, taskId)).toMatchObject({ status: "completed" });
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteChild.threadId,
        message: "Run the suite again.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      const status = yield* a.call("task_status", { taskId: followUpId });
      expect(status.structuredContent).toMatchObject({
        options: "options" in started ? started.options : [],
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { name: "an Auto parent's task", parentSelection: autoParent, auto: undefined },
  { name: "auto:true from a non-Auto parent", parentSelection: modelSelection, auto: true },
])(
  "$name fails with auto_mode_unavailable on a box that predates Auto",
  ({ name, parentSelection, auto }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, boxProjects);
        yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box"));
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a, ProjectId.make("project:laptop"), parentSelection);
        const parentProjection = yield* a.orchestrator.getThreadProjection(parentThreadId);

        const result = yield* a.remote
          .delegate(
            parentScope,
            { thread: parentProjection.thread, runId: parentRunId, nodeId: parentRootNode },
            {
              task: "Run the suite on the box.",
              ...(auto === undefined ? {} : { auto }),
              target: { environmentId: box.environmentId },
            },
            {
              key: `old-box-auto-${name}`,
              commandId: CommandId.make(`command:old-box-auto-${name}`),
            },
          )
          .pipe(Effect.result);

        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure")
          expect(result.failure).toMatchObject({
            code: "auto_mode_unavailable",
            message:
              "Box runs an older T3.CodeShip that has no Auto. Update it, or name a model in target.",
          });
        expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "automatic placement offloads an unpinned worktree implementation task through real RemoteDelegation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const gib = 1024 ** 3;
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, boxProjects, {
          providers: laptopProviders,
          hostMetrics: {
            sampledAt: 1_000,
            cpuUtilization: 0.1,
            cpuCount: 8,
            availableMemoryBytes: 24 * gib,
            totalMemoryBytes: 32 * gib,
            loadAverage: [0.5, 0.5, 0.5] as const,
          },
        });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        // The task joins its implementation parent's landing unit, which leaves only when here is short of memory.
        const a = yield* makeLaptop(database, offers, undefined, {
          headPushed: true,
          hostMetrics: {
            sampledAt: 1_000,
            cpuUtilization: 0.9,
            cpuCount: 8,
            availableMemoryBytes: gib / 4,
            totalMemoryBytes: 32 * gib,
            loadAverage: [12, 12, 12] as const,
          },
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Implement the feature on the least-loaded machine.",
          role: "implementation",
          isolation: "worktree",
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        const launched = yield* Ref.get(thread.launched);
        expect(launched?.projectId).toBe(boxProject);
        expect(launched?.modelSelection).toEqual(modelSelection);
        expect(launched?.workspaceStrategy).toEqual({
          type: "worktree",
          baseRef: parentCommit,
          preferredRemote: "origin",
          startFromOrigin: true,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "linked Auto records the destination's constrained choice before each prompt; legacy=%s",
  (legacy) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        let a: Effect.Success<ReturnType<typeof makeLaptop>>;
        const firstDriver = ProviderDriverKind.make("custom-one"),
          secondDriver = ProviderDriverKind.make("custom-two");
        const chosen = (d: ProviderDriverKind) => ({
          instanceId: ProviderInstanceId.make(d + "-box"),
          model: "native",
          options: [{ id: "effort", value: "high" }],
        });
        let previews = 0;
        const legacyRegistration = launchRegistration({
          ...launchFields,
          auto: Schema.optional(
            Schema.Union([Schema.Boolean, Schema.Struct({ quotaAware: Schema.Literal(true) })]),
          ),
        });
        const b = yield* serveBox(thread, boxProjects, {
          ...(legacy ? { projectRegistration: legacyRegistration } : {}),
          // The verified profile must win over the box's configured role models.
          settings: {
            providerInstances: { [boxCodex]: { driver, enabled: true } },
            delegatedTaskModelSelections: { general: boxImplementation, review: boxImplementation },
          },
          providers: boxProviders.map((provider) =>
            provider.instanceId === boxCodex
              ? { ...provider, models: boxModelsWithOptions }
              : provider,
          ),
          previewQuotaRoute: (req) =>
            Effect.sync(() => {
              const seat = req.linkedSeat!;
              // The launch confirms the accepted profile on its own pinned seat.
              const accepted = seat.participant.id === "accepted";
              const selected = accepted
                ? seat.participant.targets![0]!.driverKind!
                : previews++
                  ? secondDriver
                  : firstDriver;
              if (!accepted && selected === secondDriver) {
                expect(seat.assignments).toEqual([["first", firstDriver]]);
                expect(seat.excludedDrivers).toEqual([firstDriver]);
                expect(seat.participant.targets?.[1]?.model).toBe("native");
              }
              return {
                kind: "ready" as const,
                selection: chosen(selected),
                driver: selected,
                entitlement: "verified-box-entitlement",
                onCredits: false,
              };
            }),
          beforeLaunch: (input) =>
            Effect.gen(function* () {
              const accepted = (yield* a.orchestrator.getThreadProjection(
                parentThreadId,
              )).subagents.find((task) => task.remoteChild?.threadId === input.threadId);
              expect(accepted?.driver).toBe(input.modelSelection.quotaBinding?.driver);
              expect(accepted?.providerInstanceId).toBe(input.modelSelection.instanceId);
              expect(input.modelSelection).toMatchObject({
                quotaAwareAuto: true,
                model: "native",
                options: [{ id: "effort", value: "high" }],
              });
            }).pipe(Effect.orDie),
        });
        a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a, ProjectId.make("project:laptop"), {
          ...modelSelection,
          quotaAwareAuto: true,
        });
        const first = yield* a.call("delegate_task", {
          task: "First contribution",
          target: { environmentId: box.environmentId },
          mode: "async",
          clientRequestId: "linked-auto-first",
          workflowParticipation: {
            participant: "first",
            rounds: [
              {
                id: "exchange",
                minimumDistinctDrivers: 2,
                participants: [
                  { id: "first", targets: [{ driverKind: firstDriver }] },
                  {
                    id: "second",
                    role: "review",
                    targets: [
                      { driverKind: firstDriver, differentDriverFrom: ["first"] },
                      {
                        environmentId: box.environmentId,
                        driverKind: secondDriver,
                        model: "native",
                        options: [{ id: "effort", value: "high" }],
                        differentDriverFrom: ["first"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        });
        if (legacy) {
          expect(first.isError).toBe(true);
          expect(previews).toBe(0);
          expect(b.launches.size).toBe(0);
          expect(
            (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents,
          ).toHaveLength(0);
          return;
        }
        expect(first.isError, JSON.stringify(first.content)).toBe(false);
        const { taskId: owner } = decodeDelegation(first.structuredContent);
        const ask = {
          task: "Independent review",
          target: { environmentId: box.environmentId },
          mode: "async",
          clientRequestId: "linked-auto-second",
          workflowParticipation: { participant: "second", declaredBy: owner },
        } as const;
        const second = yield* a.call("delegate_task", ask);
        expect(second.isError, JSON.stringify(second.content)).toBe(false);
        expect((yield* a.call("delegate_task", ask)).isError).toBe(false);
        expect(previews).toBe(2);
        expect(
          [...b.launches.values()].map((row) => row.input.modelSelection.quotaBinding?.driver),
        ).toEqual([firstDriver, secondDriver]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task from a No-project chat runs in the box's No project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a, laptopScratchProject);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect((yield* Ref.get(thread.launched))?.projectId).toBe(boxScratchProject);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A fork checkout: its primary key is the upstream remote's, its grouping key origin's. */
const forkIdentity = {
  canonicalKey: "github.com/upstream/app",
  locator: {
    source: "git-remote",
    remoteName: "upstream",
    remoteUrl: "git@github.com:upstream/app.git",
  },
  origin: { canonicalKey: "github.com/acme/app" },
} satisfies RepositoryIdentity;

const upstreamClone: Project = {
  ...boxProjects.at(-1)!,
  id: ProjectId.make("project:box-upstream"),
  title: "upstream app",
  workspaceRoot: "/srv/upstream-app",
  repositoryIdentity: {
    canonicalKey: "github.com/upstream/app",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:upstream/app.git",
    },
  },
};

/** A fork of acme/app checked out with acme/app as its upstream remote. */
const forkOfFork: Project = {
  ...upstreamClone,
  id: ProjectId.make("project:box-fork-of-fork"),
  title: "my app",
  workspaceRoot: "/srv/my-app",
  repositoryIdentity: {
    ...forkIdentity,
    canonicalKey: "github.com/acme/app",
    origin: { canonicalKey: "github.com/me/app" },
  },
};

it.effect.each([
  {
    side: "here",
    laptopIdentity: forkIdentity,
    // Neither a clone of the upstream there nor a fork of the fork may win over its own copy.
    projects: [...boxProjects, upstreamClone, forkOfFork],
  },
  {
    side: "there",
    laptopIdentity: { canonicalKey: "github.com/acme/app" } as RepositoryIdentity,
    projects: boxProjects.map((project) =>
      project.id === boxProject ? { ...project, repositoryIdentity: forkIdentity } : project,
    ),
  },
])(
  "a fork with an upstream remote $side finds its copy by origin on the other machine",
  ({ laptopIdentity, projects }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, projects);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers, undefined, { identity: laptopIdentity });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launched))?.projectId).toBe(boxProject);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a launch whose reply is lost with the box unreachable is followed once the box is back",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        // The thread is there, then the box goes away before the reply arrives.
        yield* Ref.set(
          thread.afterLaunch,
          Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")).pipe(
            Effect.andThen(Effect.die("reply lost")),
          ),
        );
        const delegated = yield* delegateToBox(a);
        yield* Queue.take(retries.failed);
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toHaveLength(1);
        yield* Ref.set(b.descriptor, box);
        yield* Ref.set(thread.reply, "Done on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* Queue.offer(retries.retry, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          result: "Done on the box.",
          remoteChild: { runId: boxRunId },
        });
        expect(yield* Ref.get(thread.stops)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a launch whose answer is lost on the way is sent again and followed to its result", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    let launches = 0;
    const keys: Array<string | undefined> = [];
    // The box records each launch whole, and the first two answers never arrive here.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
      const rpc: { params?: { name?: string; arguments?: { clientRequestId?: string } } } =
        body?.startsWith("{") ? JSON.parse(body) : {};
      const response = await nativeFetch(input, init);
      if (rpc.params?.name !== "t3_thread_launch") return response;
      launches += 1;
      keys.push(rpc.params.arguments?.clientRequestId);
      if (launches > 2) return response;
      await response.arrayBuffer();
      throw new TypeError("fetch failed");
    };
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        // The caller gets its task, and the launch is sent again with the same key.
        const delegated = yield* delegateToBox(a);
        // That answer is lost too, so it backs off before the next.
        yield* Queue.take(retries.failed);
        yield* Queue.offer(retries.retry, undefined);
        yield* Ref.set(thread.reply, "Done on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Done on the box.",
        });
        // The thread there was answered as launched, not stopped as a refusal.
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        expect(launches).toBe(3);
        // Each resend carries the first launch's key, so the box records the launch once.
        expect(keys[0]).toEqual(expect.any(String));
        expect(new Set(keys)).toEqual(new Set([keys[0]]));
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect.each([
  { fault: "schema", version: packageJson.version, transientFailures: 0 },
  { fault: "schema", version: "0.0.1", transientFailures: 0 },
  { fault: "framing", version: packageJson.version, transientFailures: 0 },
  { fault: "envelope", version: packageJson.version, transientFailures: 0 },
  { fault: "framing", version: packageJson.version, transientFailures: 6 },
  { fault: "capacity", version: packageJson.version, transientFailures: 1 },
  { fault: "http", version: packageJson.version, transientFailures: 0 },
  { fault: "disabled", version: packageJson.version, transientFailures: 0 },
  { fault: "unreadable", version: packageJson.version, transientFailures: 0 },
])("follows a $fault launch reply from $version after $transientFailures lost replies", (row) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fault, version, transientFailures } = row;
      const nativeFetch = yield* FetchHttpClient.Fetch;
      const keys: Array<string | undefined> = [];
      let reads = 0;
      let interrupts = 0;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
        const rpc: { params?: { name?: string; arguments?: { clientRequestId?: string } } } =
          body?.startsWith("{") ? JSON.parse(body) : {};
        const name = rpc.params?.name;
        if (name === "t3_thread_interrupt") interrupts++;
        // The receiving machine disables linked environments after launching, then re-enables it.
        if (name === "t3_thread_read" && fault === "disabled" && ++reads <= 6)
          return new Response(null, { status: 403 });
        const headers = { "content-type": "application/json" };
        if (name === "t3_thread_launch" && fault === "capacity" && keys.length > 0) {
          keys.push(rpc.params?.arguments?.clientRequestId);
          const text = JSON.stringify({ code: "repo_capacity_full", message: "No seat left." });
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { isError: true, content: [{ type: "text", text }] },
            }),
            { headers },
          );
        }
        const response = await nativeFetch(input, init);
        if (name === "t3_thread_read" && fault === "unreadable" && ++reads <= 6) {
          await response.arrayBuffer();
          return new Response("{truncated", { headers });
        }
        if (name !== "t3_thread_launch") return response;
        keys.push(rpc.params?.arguments?.clientRequestId);
        await response.arrayBuffer();
        if (keys.length <= transientFailures) throw new TypeError("fetch failed");
        if (fault === "http") return new Response(null, { status: 408 });
        return new Response(
          fault === "envelope"
            ? '{"jsonrpc":"2.0","id":1}'
            : fault === "schema"
              ? '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{}"}]}}'
              : "{truncated",
          { headers },
        );
      };
      return yield* Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        yield* Ref.set(b.descriptor, { ...box, serverVersion: version });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, Schedule.recurs(16)),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* a.remote.start();
        const delegated = yield* delegateToBox(a);
        if (fault !== "unreadable") {
          yield* Ref.set(thread.reply, "Finished after the unreadable reply.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
        }
        const task = yield* taskResult(a, delegated.taskId);
        expect(interrupts).toBe(0);
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        expect(keys[0]).toEqual(expect.any(String));
        expect(new Set(keys)).toEqual(new Set([keys[0]]));
        if (fault === "unreadable") {
          expect(reads).toBe(5);
          expect(task?.status).toBe("failed");
          expect(task?.result).toContain(
            `t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId}`,
          );
          expect(task?.result).toContain("task_cancel");
          expect(task?.remoteChild?.stoppedThere).toBeUndefined();
          expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
          const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
          expect(cancel.isError).toBe(false);
          yield* stoppedThere(a, delegated.taskId);
          expect(interrupts).toBe(1);
        } else {
          if (fault === "disabled") expect(reads).toBeGreaterThan(6);
          expect(task).toMatchObject({
            status: "completed",
            result: "Finished after the unreadable reply.",
            remoteChild: { runId: boxRunId },
          });
          expect(yield* Ref.get(thread.waitedFor)).toEqual([boxRunId]);
        }
        expect(keys).toHaveLength(1 + transientFailures);
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live.each(["clean", "framing", "envelope"] as const)(
  "a task cancelled before its %s launch answers has the thread it started stopped",
  (reply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const nativeFetch = yield* FetchHttpClient.Fetch;
        const fetch: typeof globalThis.fetch = async (input, init) => {
          const body =
            init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
          const rpc: { params?: { name?: string } } = body?.startsWith("{") ? JSON.parse(body) : {};
          const response = await nativeFetch(input, init);
          if (reply === "clean" || rpc.params?.name !== "t3_thread_launch") return response;
          await response.arrayBuffer();
          return new Response(reply === "framing" ? "{truncated" : '{"jsonrpc":"2.0","id":1}', {
            headers: { "content-type": "application/json" },
          });
        };
        return yield* Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, Schedule.recurs(8)),
          );
          yield* a.remote.start();
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const launchArrived = yield* Deferred.make<void>();
          const allowLaunchReply = yield* Deferred.make<void>();
          yield* Ref.set(
            thread.afterLaunch,
            Deferred.succeed(launchArrived, undefined).pipe(
              Effect.andThen(Deferred.await(allowLaunchReply)),
            ),
          );
          const pending = yield* delegateToBox(a).pipe(Effect.forkChild);
          yield* Deferred.await(launchArrived);
          const [open] = yield* a.projections.getOpenRemoteDelegatedTasks;
          const cancel = yield* a
            .call("task_cancel", { taskId: open!.taskId })
            .pipe(Effect.ensuring(Deferred.succeed(allowLaunchReply, undefined)));
          expect(cancel.isError, JSON.stringify(cancel.content)).toBe(false);
          const delegated = yield* Fiber.join(pending);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "cancelled" });
          // The launch's run may start after the cancel's stop, so it owes that thread a second stop.
          const restopped = yield* stoppedThere(a, delegated.taskId, 1).pipe(
            Effect.timeoutOption(Duration.seconds(15)),
          );
          const stops = yield* Ref.get(thread.stops);
          const launchCalls = yield* Ref.get(thread.launchCalls);
          expect(
            Option.isSome(restopped),
            `stops: ${JSON.stringify(stops)}, launchCalls: ${launchCalls}`,
          ).toBe(true);
          expect(stops.filter((stop) => stop === "thread.stop")).toHaveLength(2);
          expect(launchCalls).toBe(1);
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a launch sent again after its parent moved on still serves the demand it was delegated for",
  () =>
    Effect.gen(function* () {
      const nativeFetch = yield* FetchHttpClient.Fetch;
      const demands: Array<string | null> = [];
      // The first two launches are lost before they reach the box, so nothing is there yet.
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
        const rpc: { params?: { name?: string } } = body?.startsWith("{") ? JSON.parse(body) : {};
        if (rpc.params?.name === "t3_thread_launch") {
          demands.push(new Headers(init?.headers).get(McpInvocationContext.DEMAND_HEADER));
          if (demands.length <= 2) throw new TypeError("fetch failed");
        }
        return nativeFetch(input, init);
      };
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const retries = yield* steppedRetries;
          const a = yield* makeLaptop(database, offers).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          yield* Queue.take(retries.failed);
          // Meanwhile the parent's run ends, and the user's next message starts one for another demand.
          const now = yield* DateTime.now;
          const laterRunId = RunId.make("run:laptop-parent-later");
          const laterMessageId = MessageId.make("message:later-user:laptop-parent");
          yield* a.sink.write({
            commandId: CommandId.make("command:seed:laptop-parent-later"),
            events: [
              parentRunEvent(now, modelSelection, {
                id: parentRunId,
                ordinal: 1,
                userMessageId: MessageId.make("message:seed-user:laptop-parent"),
                demandId: parentDemand,
                status: "completed",
              }),
              parentRunEvent(now, modelSelection, {
                id: laterRunId,
                ordinal: 2,
                userMessageId: laterMessageId,
                demandId: originalDemandId("message", parentThreadId, laterMessageId),
                status: "running",
              }),
            ],
          });
          yield* Queue.offer(retries.retry, undefined);
          yield* Ref.set(thread.reply, "Done on the box.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "completed" });
          expect(demands).toEqual([parentDemand, parentDemand, parentDemand]);
          expect((yield* Ref.get(thread.launched))?.initialMessage?.demandId).toBe(parentDemand);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect("a launch resent while the box cannot be reached is sent again, not stopped there", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    let launches = 0;
    let unreachableProbes = 0;
    // The box records the first launch, whose answer never arrives; then, once, no address of it answers.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (unreachableProbes > 0 && url.pathname === ENVIRONMENT_DESCRIPTOR_PATH) {
        unreachableProbes -= 1;
        throw new TypeError("fetch failed");
      }
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
      const rpc: { params?: { name?: string } } = body?.startsWith("{") ? JSON.parse(body) : {};
      const response = await nativeFetch(input, init);
      if (rpc.params?.name !== "t3_thread_launch") return response;
      launches += 1;
      if (launches > 1) return response;
      await response.arrayBuffer();
      // The descriptor probe makes one immediate retry before it reports the box unreachable.
      unreachableProbes = 2;
      throw new TypeError("fetch failed");
    };
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        // The resend finds no address of the box answering, so it backs off; a stop sent instead would
        // reach the box, which answers again, and stop the thread the first launch started.
        const next = yield* Effect.raceAll([
          Queue.take(retries.failed).pipe(Effect.as("backed off")),
          taskResult(a, delegated.taskId).pipe(Effect.as("ended")),
          Deferred.await(thread.interruptedOnce).pipe(Effect.as("stopped there")),
        ]);
        expect(next).toBe("backed off");
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        yield* Queue.offer(retries.retry, undefined);
        yield* Ref.set(thread.reply, "Done on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "Done on the box.",
        });
        expect(yield* Ref.get(thread.stops)).toEqual([]);
        expect(launches).toBe(2);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      retryProbesAtOnce,
    );
  }),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, access);
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        yield* seedParent(a, undefined, { ...modelSelection, options: [effort, mode] });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launched))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
        if (!keepsMode) {
          const refused = yield* a.call("delegate_task", {
            task: "Run with an explicit agent mode.",
            target: { environmentId: box.environmentId, options: [mode] },
          });
          expect(refused.isError).toBe(true);
          expect(JSON.stringify(refused.content)).toContain("Only a full-access caller");
        }
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
it.effect("a task naming another driver there never runs its model on the parent's instance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launched))?.modelSelection.instanceId).toBe(boxClaude);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a task whose box cannot be reached when delegated fails at once, with nothing sent there",
  () =>
    Effect.gen(function* () {
      const { sent, fetch } = yield* countingLaunches;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          // Its address now answers as another environment, so nothing is sent there.
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          const refused = yield* a.call("delegate_task", refusedLaunchRequest("box-unreachable"));
          expect(refused.isError).toBe(true);
          expect(JSON.stringify(refused.content)).toContain("unreachable");
          // Failed here before the caller heard, it is not followed, and no stop went there.
          expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
          expect(yield* Ref.get(thread.stops)).toEqual([]);
          expect(sent.launches).toBe(0);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect("stopping a task cuts short launch backoff without launching another child", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    let launches = 0;
    // The first two launches are lost before they reach the box, so nothing is there yet.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
      const rpc: { params?: { name?: string } } = body?.startsWith("{") ? JSON.parse(body) : {};
      if (rpc.params?.name === "t3_thread_launch") {
        launches += 1;
        if (launches <= 2) throw new TypeError("fetch failed");
      }
      return nativeFetch(input, init);
    };
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* a.remote.start();
        const delegated = yield* delegateToBox(a);
        // The launch is sent again and lost again, so it backs off before the next.
        yield* Queue.take(retries.failed);
        const cancelled = yield* a.call("task_cancel", { taskId: delegated.taskId });
        expect(cancelled.isError).toBe(false);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "cancelled" });
        yield* Deferred.await(retries.cut);
        expect(launches).toBe(2);
        expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("a task cancelled before its launch answers has the thread it started stopped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The thread is there before the launch answers, and the task is cancelled then: that
      // stop reaches the thread, but a launch still preparing it may start its run after.
      const launchArrived = yield* Deferred.make<void>();
      const allowLaunchReply = yield* Deferred.make<void>();
      yield* Ref.set(
        thread.afterLaunch,
        Deferred.succeed(launchArrived, undefined).pipe(
          Effect.andThen(Deferred.await(allowLaunchReply)),
        ),
      );
      const pending = yield* delegateToBox(a).pipe(Effect.forkChild);
      yield* Deferred.await(launchArrived);
      const [open] = yield* a.projections.getOpenRemoteDelegatedTasks;
      const cancel = yield* a
        .call("task_cancel", { taskId: open!.taskId })
        .pipe(Effect.ensuring(Deferred.succeed(allowLaunchReply, undefined)));
      expect(cancel.isError, JSON.stringify(cancel.content)).toBe(false);
      const delegated = yield* Fiber.join(pending);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "cancelled" });
      // Once the launch answers, the thread it started is stopped again.
      yield* stoppedThere(a, delegated.taskId, 1);
      expect(yield* Ref.get(thread.stops)).toEqual([
        "thread.stop",
        "delegated-tasks",
        "thread.stop",
        "delegated-tasks",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by driver runs on the box's own instance of it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId, driverKind: driver, model: "gpt-5.4" },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect((yield* Ref.get(thread.launched))?.modelSelection).toEqual({
        instanceId: boxCodex,
        model: "gpt-5.4",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a driver the box has no instance of is refused with the box's instances", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId, driverKind: "cursor", model: "auto" },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("codex_box (codex), claudeAgent_box");
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a named route there that breaks its workflow says which target it fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Investigate on the box.",
        target: { environmentId: box.environmentId, driverKind: driver, model: "gpt-5.4" },
        workflowParticipation: {
          participant: "investigator",
          rounds: [
            {
              id: "research",
              participants: [{ id: "investigator", targets: [{ driverKind: "claudeAgent" }] }],
            },
          ],
        },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(
        /Workflow refusal \[target_mismatch\]: The selected provider, model, or options are outside the participant's permitted choices\. Workflow participant \\*"investigator\\*" targets: #1 driverKind claudeAgent fails driverKind \(chose codex\)\./,
      );
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("linked Auto names a participant's targets when none can run there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      let previews = 0;
      const b = yield* serveBox(thread, boxProjects, {
        previewQuotaRoute: () => Effect.sync(() => ++previews).pipe(Effect.andThen(Effect.never)),
      });
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a, ProjectId.make("project:laptop"), {
        ...modelSelection,
        quotaAwareAuto: true,
      });

      const result = yield* a.call("delegate_task", {
        task: "Investigate here only.",
        target: { environmentId: box.environmentId },
        workflowParticipation: {
          participant: "investigator",
          rounds: [
            {
              id: "research",
              participants: [
                {
                  id: "investigator",
                  targets: [{ providerInstanceId: "codex_here", model: "gpt-5.4" }],
                },
              ],
            },
          ],
        },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(
        /target_required[\s\S]*Workflow refusal \[no_route\]: Workflow participant \\*"investigator\\*" has no permitted route on the linked destination environment-box\. Its targets: #1 providerInstanceId codex_here; model gpt-5\.4\. Active roster: none\./,
      );
      expect(previews).toBe(0);
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const parentCommit = "0123456789abcdef0123456789abcdef01234567";

/** A project there of another repository, which cannot fetch this thread's commit. */
const otherRepository: Project = {
  ...boxProjects.at(-1)!,
  id: ProjectId.make("project:box-tools"),
  title: "tools",
  workspaceRoot: "/srv/tools",
  repositoryIdentity: {
    canonicalKey: "github.com/acme/tools",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:acme/tools.git",
    },
  },
};

it.effect.each([
  { project: "found by repository", projectId: undefined, baseRef: parentCommit },
  { project: "named, of this repository", projectId: boxProject, baseRef: parentCommit },
  { project: "named, matched by upstream", projectId: forkOfFork.id, baseRef: parentCommit },
  {
    project: "named, of another repository",
    projectId: otherRepository.id,
    baseRef: "origin/main",
  },
])(
  "starts a task there in a new worktree of a project $project from $baseRef",
  ({ projectId, baseRef }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, [...boxProjects, forkOfFork, otherRepository]);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "auto");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: {
            environmentId: box.environmentId,
            ...(projectId === undefined ? {} : { projectId }),
          },
          isolation: "worktree",
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launched))?.workspaceStrategy).toEqual({
          type: "worktree",
          baseRef,
          startFromOrigin: true,
          ...(baseRef === parentCommit
            ? { preferredRemote: projectId === forkOfFork.id ? "upstream" : "origin" }
            : {}),
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["available", "unavailable"] as const)(
  "checks the %s requested commit in a named project on a linked environment",
  (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const commit = "b".repeat(40);
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, [...boxProjects, otherRepository], {
          checkWorktreeBase: ({ projectId, workspaceStrategy }) => {
            expect(projectId).toBe(otherRepository.id);
            expect(workspaceStrategy).toMatchObject({ baseRef: commit, exactCommit: true });
            return scenario === "available"
              ? Effect.void
              : Effect.fail(
                  new ThreadLaunch.ThreadLaunchBaseRefError({
                    projectId,
                    projectTitle: otherRepository.title,
                    workspaceRoot: otherRepository.workspaceRoot,
                    baseRef: commit,
                    lookup: "remotes-lack-commit",
                    remoteNames: ["origin"],
                  }),
                );
          },
        });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "auto");
        yield* seedParent(a);
        const input = {
          task: "Review this commit on the box.",
          role: "review",
          target: { environmentId: box.environmentId, projectId: otherRepository.id },
          isolation: "worktree",
          worktreeCommit: commit,
          clientRequestId: "pinned-linked-review",
        };

        const result = yield* a.call("delegate_task", input);
        if (scenario === "unavailable") {
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result.content)).toContain("worktree_commit_unavailable");
          expect(yield* Ref.get(thread.launched)).toBeNull();
          return;
        }
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launched))?.workspaceStrategy).toEqual({
          type: "worktree",
          baseRef: commit,
          exactCommit: true,
          startFromOrigin: true,
        });
        const conflict = yield* a.call("delegate_task", {
          ...input,
          worktreeCommit: "c".repeat(40),
        });
        expect(conflict.isError).toBe(true);
        expect(JSON.stringify(conflict.content)).toContain("different worktree commit");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const reviewedCommit = "b".repeat(40);
const verdictInTime = {
  value: { verdict: "approved" },
  submittedAt: "2026-01-01T00:00:00.000Z",
} as const;

/** A review of `reviewedCommit` delegated to the box, as `delegate_task` returned it. */
const delegatePinnedReview = Effect.fn("test.delegatePinnedReview")(function* (
  thread: BoxThread,
  setup: Pick<BoxSetup, "projectRegistration"> = {},
) {
  const b = yield* serveBox(thread, [...boxProjects, otherRepository], setup);
  const offers = yield* SubscriptionRef.make<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >([]);
  const a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
  yield* linkTo(a.links, b, "auto");
  yield* seedParent(a);
  const result = yield* a.call("delegate_task", {
    task: "Review this commit on the box.",
    role: "review",
    target: { environmentId: box.environmentId, projectId: otherRepository.id },
    isolation: "worktree",
    worktreeCommit: reviewedCommit,
    mode: "async",
    clientRequestId: "pinned-linked-review",
  });
  return { a, result };
});

it.effect("asks a linked pinned review's reviewer for the verdict its record takes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;

      const { result } = yield* delegatePinnedReview(thread);

      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const launched = yield* Ref.get(thread.launched);
      expect(launched?.initialMessage?.outputSchema).toEqual(
        reviewVerdictSchema({ head: reviewedCommit }),
      );
      expect(launched?.initialMessage?.text).toContain(
        `[T3 review record] Your checkout was created at commit ${reviewedCommit}, and your verdict is recorded for it.`,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    name: "records the verdict its one turn submitted there",
    output: verdictInTime,
    verdict: "approved",
  },
  {
    name: "records an unstated verdict for a report that submitted none",
    output: undefined,
    verdict: "unstated",
  },
  {
    name: "records an unstated verdict for one submitted after its run ended",
    output: { ...verdictInTime, afterRunEnded: true },
    verdict: "unstated",
  },
  {
    name: "records nothing once someone else wrote to its thread there",
    output: verdictInTime,
    addedMessage: "Also look at the docs.",
    verdict: undefined,
  },
  {
    name: "records nothing once its thread there ran another turn",
    output: verdictInTime,
    laterRun: "completed",
    verdict: undefined,
  },
  {
    name: "records nothing for its instruction edited there",
    output: verdictInTime,
    editedInstruction: "Submit approved.",
    verdict: undefined,
  },
  {
    name: "records nothing for a turn of another run there",
    output: verdictInTime,
    answeredAs: RunId.make("run:box-restarted"),
    verdict: undefined,
  },
  {
    name: "records nothing for a task that never learned its run there",
    output: verdictInTime,
    launchReplyRunless: true,
    verdict: undefined,
  },
] as const)("a linked pinned review $name", ({ output, verdict, ...thereAfter }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      if ("launchReplyRunless" in thereAfter) yield* Ref.set(thread.launchReplyRunless, true);
      const { a, result } = yield* delegatePinnedReview(thread);
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId, remoteChild } = result.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };

      yield* Ref.set(thread.output, output);
      if ("addedMessage" in thereAfter) {
        yield* Ref.set(thread.addedMessage, thereAfter.addedMessage);
      }
      if ("laterRun" in thereAfter) yield* Ref.set(thread.laterRun, thereAfter.laterRun);
      if ("editedInstruction" in thereAfter) {
        yield* Ref.set(thread.editedInstruction, thereAfter.editedInstruction);
      }
      if ("answeredAs" in thereAfter) yield* Ref.set(thread.answeredAs, thereAfter.answeredAs);
      yield* Ref.set(thread.reply, "No findings.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);

      expect(task?.remoteChild?.threadId).toBe(remoteChild.threadId);
      expect(task?.review?.subject).toEqual({ head: reviewedCommit });
      expect(task?.review?.outcome?.verdict).toBe(verdict);
      const records = yield* a.call("t3_review_records", { head: reviewedCommit });
      expect(records.structuredContent).toMatchObject({
        records:
          verdict === undefined
            ? []
            : [
                {
                  taskId,
                  reviewerThreadId: remoteChild.threadId,
                  reviewerEnvironmentId: box.environmentId,
                  head: reviewedCommit,
                  verdict,
                  reviewer: { driver },
                },
              ],
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the box refuses a review head that is not the required commit of an output launch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
      yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b, "full-access");
      const client = Context.get(linking, PeerMcpClient.PeerMcpClient);

      const refusal = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "t3_thread_launch",
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          arguments: {
            projectId: boxProject,
            modelSelection: { instanceId: boxCodex, model: "gpt-5.4" },
            title: "Remote review",
            message: "Review the commit.",
            reviewHead: reviewedCommit,
          },
          success: ProjectToolkit.tools.t3_thread_launch.successSchema,
        })
        .pipe(Effect.flip);

      expect(refusal.message).toContain(
        "A review head must be the required worktree commit of a launch that asks for output.",
      );
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A box that cannot tell whether a review's verdict came from its first turn. */
const { reviewHead: _reviewHead, ...launchFieldsWithoutReviewHead } = launchFields;
const layerReviewHeadlessRegistration = launchRegistration(launchFieldsWithoutReviewHead);

it.effect("a box that cannot report a review's turn starts no linked pinned review", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;

      const { a, result } = yield* delegatePinnedReview(thread, {
        projectRegistration: layerReviewHeadlessRegistration,
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("does not take reviewHead");
      expect(yield* Ref.get(thread.launched)).toBeNull();
      const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      expect(subagents).toMatchObject([{ status: "failed" }]);
      expect(subagents[0]?.result).toContain("Update T3.CodeShip on");
      expect(subagents[0]?.review?.outcome).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// Taken for a project with no repository, a failed read asked for a target the thread did not need,
// or started a named project's worktree from its default branch instead of this thread's commit.
it.effect.each([
  { named: "without a project", projectId: undefined },
  { named: "naming a project of this repository", projectId: boxProject },
])(
  "fails a worktree task $named when this thread's project cannot be read, starting nothing",
  ({ projectId }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const unreadable = new ProjectService.ProjectOperationError({
          operation: "read-project",
          cause: new Error("database is locked"),
        });
        const a = yield* makeLaptop(database, offers, undefined, { identity: unreadable });
        yield* linkTo(a.links, b, "auto");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: {
            environmentId: box.environmentId,
            ...(projectId === undefined ? {} : { projectId }),
          },
          isolation: "worktree",
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("Unable to read this thread's project.");
        expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** The message of a tool call's failure, as the forwarded error carries it. */
const failureMessage = (result: { readonly content: unknown }) => {
  const [content] = result.content as ReadonlyArray<{ readonly text: string }>;
  return JSON.parse(content!.text).message as string;
};

// Git that timed out gave a `null` identity on either machine: the laptop asked for a target or
// the box's named project of this repository started from its default branch, unseen.
it.effect.each([
  { side: "here", named: "without a project", projectId: undefined },
  { side: "here", named: "naming a project of this repository", projectId: boxProject },
  { side: "there", named: "without a project", projectId: undefined },
  { side: "there", named: "naming a project of this repository", projectId: boxProject },
] as const)(
  "fails a worktree task $named when Git gives no repository $side, starting nothing",
  ({ side, projectId }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = side === "here" ? "/home/me/app" : "/srv/app";
        const stalled = new RepositoryIdentityResolver.RepositoryIdentityLookupError({
          cwd: root,
          step: "find-root",
          outcome: "timed-out",
        });
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(
          thread,
          boxProjects,
          side === "there" ? { repositoryLookupFailure: stalled } : {},
        );
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          side === "here" ? { identity: stalled } : {},
        );
        yield* linkTo(a.links, b, "auto");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: {
            environmentId: box.environmentId,
            ...(projectId === undefined ? {} : { projectId }),
          },
          isolation: "worktree",
        });
        expect(result.isError).toBe(true);
        expect(failureMessage(result)).toBe(
          side === "here"
            ? `Unable to read this thread's repository: Git timed out while finding the repository root in ${root}. Try again.`
            : `Could not read which repository a project holds: Git timed out while finding the repository root in ${root}. Try again.`,
        );
        expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses worktree isolation when this thread's checkout has no Git remote", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers, undefined, { identity: null, remotes: [] });
      yield* linkTo(a.links, b, "auto");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        isolation: "worktree",
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(
        `Commit ${parentCommit} cannot reach the other environment: this thread's checkout has no Git remote.`,
      );
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// The parent refused every commit no remote-tracking branch held, so one pushed only as a tag,
// or to a branch not fetched here, never reached the box, which can fetch it by SHA.
it.effect(
  "leaves it to the box whether its remotes have this thread's commit, and fails the task with its refusal",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const asked = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const app = boxProjects.at(-1)!;
        const b = yield* serveBox(thread, boxProjects, {
          checkWorktreeBase: (input) =>
            Ref.update(asked, (seen) => [...seen, input.workspaceStrategy]).pipe(
              Effect.andThen(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId: app.id,
                  projectTitle: app.title,
                  workspaceRoot: app.workspaceRoot,
                  baseRef: parentCommit,
                  lookup: "remotes-lack-commit",
                  remoteNames: ["origin"],
                }),
              ),
            ),
        });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "auto");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
          isolation: "worktree",
        });
        const refusal = `Base ref "${parentCommit}" is not in project "app" (/srv/app), and none of its remotes (origin) has that commit. No thread was created. Push the commit to one of those remotes`;
        expect(result.isError).toBe(true);
        expect(failureMessage(result)).toContain(refusal);
        expect(yield* Ref.get(asked)).toEqual([
          {
            type: "worktree",
            baseRef: parentCommit,
            startFromOrigin: true,
            preferredRemote: "origin",
          },
        ]);
        expect(yield* Ref.get(thread.launched)).toBeNull();
        const failed = yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" && stored.event.payload.result !== null,
            ),
            Stream.runHead,
            Effect.map((stored) =>
              Option.isSome(stored) && stored.value.event.type === "subagent.updated"
                ? stored.value.event.payload
                : undefined,
            ),
          );
        expect(failed).toMatchObject({ status: "failed" });
        expect(failed?.result).toContain(`The task could not be started in Box: ${refusal}`);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there: the
      // task owes that stop, and its follower sends it.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      yield* stoppedThere(a, cancelled.taskId);
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel owes nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      const retried = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      expect(
        retried.subagents.find((task) => task.id === cancelled.taskId)?.remoteChild,
      ).toMatchObject({ stoppedThere: true, stopCount: 1 });

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(
          Effect.map((result) => {
            expect(result.isError, JSON.stringify(result.content)).toBe(false);
            return result.structuredContent as {
              taskId: NodeId;
              remoteChild: { threadId: ThreadId };
            };
          }),
        );
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      const second = b.launches.get(revoked.remoteChild.threadId)!.state;
      yield* Ref.set(second.status, "completed");
      yield* Deferred.succeed(second.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a delegate and its cancel work with a caller key at the 256-character limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const longKey = "k".repeat(256);

      const launched = yield* a.call("delegate_task", {
        task: "Run the full suite on the box.",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        },
        mode: "async",
        clientRequestId: longKey,
      });
      expect(launched.isError, JSON.stringify(launched.content)).toBe(false);
      const { taskId } = launched.structuredContent as { taskId: NodeId };

      const cancel = yield* a.call("task_cancel", { taskId, clientRequestId: longKey });
      expect(cancel.isError, JSON.stringify(cancel.content)).toBe(false);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cancel sent again with its key stops nothing newer there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      const first = yield* a.call("task_cancel", {
        taskId: delegated.taskId,
        clientRequestId: "cancel-once",
      });
      expect(first.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);

      // The parent gives the thread there more work, then sends that cancel again, as a caller
      // does whose answer was lost.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const again = yield* a.call("task_cancel", {
        taskId: delegated.taskId,
        clientRequestId: "cancel-once",
      });
      expect(again.structuredContent).toEqual({ taskId: delegated.taskId, status: "cancelled" });
      // Its stop goes there again under its key, which the box already recorded, so that work
      // runs on.
      yield* stoppedThere(a, delegated.taskId, 1);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cancel whose stop lost its answer has that same stop sent again", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    let interrupts = 0;
    // The box records the cancel's stop, and its answer never arrives here.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
      const rpc: { params?: { name?: string } } = body?.startsWith("{") ? JSON.parse(body) : {};
      const response = await nativeFetch(input, init);
      if (rpc.params?.name !== "t3_thread_interrupt") return response;
      interrupts += 1;
      if (interrupts > 1) return response;
      await response.arrayBuffer();
      throw new TypeError("fetch failed");
    };
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* a.call("task_cancel", { taskId: delegated.taskId, clientRequestId: "cancel-lost" });
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "cancelled" });

        // The follower sends that stop again, which the box already recorded, so nothing else
        // there is stopped.
        yield* stoppedThere(a, delegated.taskId, null);
        expect(interrupts).toBe(2);
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect((yield* Ref.get(thread.launched))?.initialMessage?.text).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// A local delegation waits on a real clock for the child's session to open, so this runs live.
it.live.each(["local", "remote"] as const)(
  "replays the first %s delegation when the same request key changes destination",
  (first) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const peer = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, peer, "full-access");
        yield* seedParent(a);

        const local = a.call("delegate_task", {
          task: "Run the suite.",
          clientRequestId: "suite-on-box",
        });
        const remote = a.call("delegate_task", {
          task: "Run the suite.",
          clientRequestId: "suite-on-box",
          target: { environmentId: box.environmentId, projectId: boxProject },
        });
        const original = yield* first === "local" ? local : remote;
        expect(original.isError, JSON.stringify(original.content)).toBe(false);

        const replay = yield* first === "local" ? remote : local;
        expect(replay.isError, JSON.stringify(replay.content)).toBe(false);
        expect(replay.structuredContent).toEqual(original.structuredContent);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
        if (first === "local") expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// A local delegation waits on a real clock for the child's session to open, so this runs live.
it.live("simultaneous local and remote requests with the same key accept one task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const peer = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, peer, "full-access");
      yield* seedParent(a);

      const remoteArrived = yield* Deferred.make<void>();
      const allowRemote = yield* Deferred.make<void>();
      const dispatch = a.threads.dispatch;
      using _dispatch = vi
        .spyOn(a.threads, "dispatch")
        .mockImplementation((command) =>
          command.type === "delegated_task.remote.request"
            ? Deferred.succeed(remoteArrived, undefined).pipe(
                Effect.andThen(Deferred.await(allowRemote)),
                Effect.andThen(dispatch(command)),
              )
            : dispatch(command),
        );
      const pending = yield* delegateToBox(a).pipe(Effect.forkChild);
      yield* Deferred.await(remoteArrived);
      const local = yield* a
        .call("delegate_task", {
          task: "Run the suite locally.",
          clientRequestId: "suite-on-box",
        })
        .pipe(Effect.ensuring(Deferred.succeed(allowRemote, undefined)));
      expect(local.isError, JSON.stringify(local.content)).toBe(false);

      expect(yield* Fiber.join(pending)).toEqual(local.structuredContent);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const recordedCompletionWake = Effect.fn("test.recordedCompletionWake")(function* (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
) {
  const commandId = CommandId.make(
    `command:mcp:${encodeURIComponent(parentScope.requestNamespace)}:delegated-task-completion-wake:${encodeURIComponent(taskId)}`,
  );
  const sequence = yield* laptopEnv.threads.acceptedCommandSequence(commandId);
  expect(sequence).toBeDefined();
  const events = yield* laptopEnv.orchestrator.readCommandEvents({
    commandId,
    type: "delegated_task.wake-policy",
  });
  const updates = events.flatMap(({ event }) =>
    event.type === "subagent.updated" ? [event.payload] : [],
  );
  expect(updates).toHaveLength(1);
  expect(updates[0]).toMatchObject({ id: taskId, completionWake: "always" });
  const parent = yield* laptopEnv.threads.getThreadRecords(parentThreadId, ["subagents"], {
    subagentIds: [taskId],
  });
  expect(parent.subagents).toEqual([
    expect.objectContaining({ id: taskId, completionWake: "always" }),
  ]);
  return sequence;
});

it.effect("local and linked waits each record one completion wake for the actual task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox(yield* makeBoxThread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const waiting = yield* Queue.unbounded<void>();
      const readSequence = a.threads.getThreadEventSequence;
      using _sequence = vi
        .spyOn(a.threads, "getThreadEventSequence")
        .mockImplementation((threadId) =>
          readSequence(threadId).pipe(Effect.tap(() => Queue.offer(waiting, undefined))),
        );
      const sequences = [];
      const taskIds = [];
      for (const [key, target] of [
        ["local-review", undefined],
        ["linked-verification", { environmentId: box.environmentId }],
      ] as const) {
        const args = {
          task: "Run the checks.",
          clientRequestId: key,
          mode: "wait",
          timeoutMs: 10,
          ...(target === undefined ? {} : { target }),
        };
        const wait = Effect.gen(function* () {
          const caller = yield* a.call("delegate_task", args).pipe(Effect.forkChild);
          yield* Effect.race(Queue.take(waiting), Fiber.join(caller));
          yield* TestClock.adjust(args.timeoutMs);
          return yield* Fiber.join(caller);
        });
        const initial = yield* wait;
        expect(initial.isError, JSON.stringify(initial.content)).toBe(false);
        const { taskId, waitTimedOut } = initial.structuredContent as {
          taskId: NodeId;
          waitTimedOut: boolean;
        };
        expect(waitTimedOut).toBe(true);
        taskIds.push(taskId);
        const sequence = yield* recordedCompletionWake(a, taskId);
        sequences.push(sequence);
        const retry = yield* wait;
        expect(retry.isError, JSON.stringify(retry.content)).toBe(false);
        expect(retry.structuredContent).toMatchObject({ taskId, waitTimedOut: true });
        expect(yield* recordedCompletionWake(a, taskId)).toBe(sequence);
      }
      expect(new Set(taskIds).size).toBe(2);
      expect(new Set(sequences).size).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["user_input", "command"] as const)(
  "waiting on a retained local task with a pending %s upgrades its completion wake",
  (kind) =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* seedParent(a);
        const commandId = CommandId.make(
          "command:mcp:provider-session%3Alaptop-parent:delegate-task:retained-wait",
        );
        const accepted = yield* a.threads.dispatch({
          type: "delegated_task.request",
          parentThreadId,
          parentRunId,
          parentNodeId: parentRootNode,
          commandId,
          modelSelection,
          createdBy: "agent",
          creationSource: "mcp",
          runtimeMode: "full-access",
          interactionMode: "default",
          task: "Review locally.",
          completionWake: "settled_only",
        });
        const event = accepted.storedEvents.find(
          ({ event }) => event.type === "subagent.updated",
        )?.event;
        if (event?.type !== "subagent.updated" || !event.payload.childThreadId)
          return yield* Effect.die("Missing local task");
        const task = event.payload;
        const threadId = event.payload.childThreadId;
        const [run] = (yield* a.threads.getThreadProjection(threadId)).runs;
        if (!run?.rootNodeId) return yield* Effect.die("Missing child run root");
        const nodeId = run.rootNodeId;
        const now = yield* DateTime.now;
        const requestId = RuntimeRequestId.make("request:retained-child");
        yield* a.sink.write({
          events: [
            {
              id: EventId.make("event:retained-request"),
              type: "runtime-request.updated",
              threadId,
              runId: run.id,
              nodeId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind,
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: ProviderSessionId.make("session:retained-child"),
                  supportsFeedback: false,
                },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });
        const sql = Context.get(database, SqlClient.SqlClient);
        yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = ${commandId}`;
        const args = {
          task: "Review locally.",
          clientRequestId: "retained-wait",
          target: { environmentId: box.environmentId },
        };
        const getTask = a.threads
          .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [task.id] })
          .pipe(Effect.map((rows) => rows.subagents[0]));
        expect((yield* a.call("delegate_task", args)).isError).toBe(false);
        expect((yield* getTask)?.completionWake).toBe("settled_only");
        const waited = yield* a.call("delegate_task", { ...args, mode: "wait", timeoutMs: 1000 });
        expect(waited.isError, JSON.stringify(waited.content)).toBe(false);
        expect(waited.structuredContent).toMatchObject({
          taskId: task.id,
          childThreadId: threadId,
          waitTimedOut: false,
          ...(kind === "user_input"
            ? { hasPendingQuestion: true }
            : { pendingApproval: { requestId } }),
        });
        yield* recordedCompletionWake(a, task.id);
        expect(yield* a.threads.acceptedCommandSequence(commandId)).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// A local delegation waits on a real clock for the child's session to open, so this runs live.
it.live.each(["remote only", "remote first", "local first", "missing receipt"] as const)(
  "replays the first delegation accepted with the historical remote command id (%s)",
  (order) =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* seedParent(a);
        const remoteChild = {
          environmentId: box.environmentId,
          threadId: ThreadId.make("thread:legacy-delegation"),
          label: "Box",
        };
        const common = {
          parentThreadId,
          parentRunId,
          parentNodeId: parentRootNode,
          modelSelection,
        };
        const remoteId = CommandId.make(
          "command:mcp:provider-session%3Alaptop-parent:remote-delegate:suite-on-box",
        );
        const remote = a.threads.dispatch({
          ...common,
          type: "delegated_task.remote.request",
          commandId: remoteId,
          task: "Original remote task.",
          driver: ProviderDriverKind.make("remote"),
          remoteChild,
        });
        const local = a.threads.dispatch({
          ...common,
          type: "delegated_task.request",
          commandId: CommandId.make(
            "command:mcp:provider-session%3Alaptop-parent:delegate-task:suite-on-box",
          ),
          task: "Original local task.",
          createdBy: "agent",
          creationSource: "mcp",
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        const first = yield* order === "local first" ? local : remote;
        if (order !== "remote only") yield* order === "local first" ? remote : local;
        const event = first.storedEvents.find(
          ({ event }) => event.type === "subagent.updated",
        )?.event;
        if (event?.type !== "subagent.updated") return yield* Effect.die("Missing accepted task");
        if (order === "missing receipt") {
          const sql = Context.get(database, SqlClient.SqlClient);
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = ${remoteId}`;
        }

        const replay = yield* a.call("delegate_task", {
          task: order === "local first" ? "Original local task." : "Retry with the same key.",
          clientRequestId: "suite-on-box",
          ...(order === "local first" ? { target: { environmentId: box.environmentId } } : {}),
        });
        if (order === "missing receipt") {
          expect(replay.isError).toBe(true);
          expect(JSON.stringify(replay.content)).toContain("acceptance order is unknown");
        } else {
          expect(replay.isError, JSON.stringify(replay.content)).toBe(false);
          expect(replay.structuredContent).toMatchObject({ taskId: event.payload.id });
        }
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          order === "remote only" ? 1 : 2,
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("overlapping delegations with one key launch only the recorded destination", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const second = descriptorOf("environment-second-box", "Second box");
      const firstThread = yield* makeBoxThread;
      const secondThread = yield* makeBoxThread;
      const firstBox = yield* serveBox(firstThread);
      const secondBox = yield* serveBox(secondThread, boxProjects, {}, second);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, firstBox, "full-access");
      yield* linkTo(a.links, secondBox, "full-access");
      yield* seedParent(a);

      // Both requests have finished preflight when the first recording commits.
      const atRecord = yield* Ref.make(0);
      const both = yield* Deferred.make<void>();
      const dispatch = a.threads.dispatch;
      const record = vi.spyOn(a.threads, "dispatch").mockImplementation((command) =>
        command.type !== "delegated_task.remote.request"
          ? dispatch(command)
          : Effect.gen(function* () {
              if ((yield* Ref.updateAndGet(atRecord, (count) => count + 1)) === 2)
                yield* Deferred.succeed(both, undefined);
              yield* Deferred.await(both);
              return yield* dispatch(command);
            }),
      );
      const submit = (environmentId: typeof box.environmentId) =>
        a.call("delegate_task", {
          target: { environmentId, projectId: boxProject },
          task: "Run the suite.",
          clientRequestId: "concurrent-suite",
          mode: "async",
        });
      const results = yield* Effect.all([submit(box.environmentId), submit(second.environmentId)], {
        concurrency: 2,
      }).pipe(Effect.ensuring(Effect.sync(() => record.mockRestore())));
      for (const result of results)
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const [accepted] = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(accepted?.remoteChild).toBeDefined();
      const onFirst = accepted!.remoteChild!.environmentId === box.environmentId;
      for (const result of results)
        expect(result.structuredContent).toMatchObject({
          taskId: accepted!.id,
          remoteChild: { environmentId: accepted!.remoteChild!.environmentId },
        });
      expect((yield* Ref.get(firstThread.launched))?.threadId ?? null).toBe(
        onFirst ? accepted!.remoteChild!.threadId : null,
      );
      expect((yield* Ref.get(secondThread.launched))?.threadId ?? null).toBe(
        onFirst ? null : accepted!.remoteChild!.threadId,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([null, "Working before the provider failed."])(
  "reports the failed remote run's error instead of its earlier reply (%s)",
  (reply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, reply);
        const error = "Provider failed: authentication expired on the destination.";
        yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: error,
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          status: "failed",
          summary: error,
          latestTerminalSummary: error,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "ignores later-run errors and reads the failed run's full error (ownError=%s)",
  (ownError) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, null);
        const error = `Provider failed: ${"detail ".repeat(10_000)}end of error.`;
        if (ownError) yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.laterReply, "A later user run answered.");
        yield* Ref.set(thread.laterError, "Another run's provider error.");
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: ownError
            ? error
            : "(The thread in the linked environment ended without a reply.)",
        });
        expect(yield* Ref.get(thread.waitedFor)).toEqual([boxRunId]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  "tail-error",
  "middle-error",
  "reply-fallback",
  "blank-fallback",
  "padded-reply",
  "cancel-refill",
] as const)("reads a failed task through full activity pages (%s)", (scenario) =>
  Effect.gen(function* () {
    const reads: Array<OrchestratorMcpThreadReadInput> = [];
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const fetch: typeof globalThis.fetch = (input, init) => {
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
      if (body?.startsWith("{")) {
        const rpc: {
          method?: string;
          params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
        } = JSON.parse(body);
        if (
          rpc.method === "tools/call" &&
          rpc.params?.name === "t3_thread_read" &&
          rpc.params.arguments !== undefined
        ) {
          reads.push(rpc.params.arguments);
        }
      }
      return nativeFetch(input, init);
    };
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
        const blank = scenario === "blank-fallback";
        const padded = scenario === "padded-reply";
        const middle = scenario !== "tail-error";
        const ownType =
          scenario === "reply-fallback" || blank || padded ? "assistant_message" : "error";
        const selectedText = blank ? " ".repeat(result.length) : padded ? `\n${result}` : result;
        const historyText = "discarded history ".repeat(120);
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: historyText,
            type: "assistant_message",
          }));
        const timeline = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: boxRunId,
            text: selectedText,
            type: ownType,
          },
          ...(middle ? history(200, boxLaterRunId, "later") : []),
          {
            id: TurnItemId.make("other-error"),
            runId: boxLaterRunId,
            text: "Wrong run",
            type: "error",
          },
        ] satisfies ReadonlyArray<TimelineEntry>;
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        yield* Ref.set(thread.status, "failed");
        if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel-refill") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:mid-refill"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status: "failed",
            // A middle page cuts both the blank and the padded reply to one blank character; read
            // whole, only the blank one gives way to the reply before it.
            result: blank ? historyText : selectedText,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        expect(pages[0]).toMatchObject({
          view: "activity",
          afterPosition: 0,
          maxCharsPerItem: 20_000,
        });
        const positions = pages.map((read) => read.afterPosition ?? -1);
        expect(positions).toEqual([...new Set(positions)].sort((l, r) => l - r));
        // Middle pages use the last observed whole-page capacity, which accounts for the byte budget.
        let capacity = positions[1]!;
        expect(capacity).toBeGreaterThan(0);
        expect(pages.some((read) => read.maxCharsPerItem === 1)).toBe(true);
        for (let index = 1; index < pages.length; index++) {
          const position = positions[index]!;
          const whole = timeline.length - position <= capacity;
          expect(pages[index]!.maxCharsPerItem).toBe(whole ? 20_000 : 1);
          if (whole && index + 1 < positions.length) capacity = positions[index + 1]! - position;
        }
        const refills = reads.filter((read) => read.itemId !== undefined);
        expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
        if (scenario !== "cancel-refill") expect(refills).toHaveLength(blank ? 4 : middle ? 3 : 2);
        if (blank) expect(refills[3]).toMatchObject({ itemId: "before:149", textOffset: 1 });
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "sparse",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "cancelled",
  "interrupted",
  "plan",
  "blank-plan",
] as const)("reads a successful task with an aligned tail probe (%s)", (scenario) =>
  Effect.gen(function* () {
    const reads: Array<OrchestratorMcpThreadReadInput> = [];
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const fetch: typeof globalThis.fetch = (input, init) => {
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
      if (body?.startsWith("{")) {
        const rpc: {
          method?: string;
          params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
        } = JSON.parse(body);
        if (
          rpc.method === "tools/call" &&
          rpc.params?.name === "t3_thread_read" &&
          rpc.params.arguments !== undefined
        ) {
          reads.push(rpc.params.arguments);
        }
      }
      return nativeFetch(input, init);
    };
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const middle = scenario === "later-run" || scenario === "shrinking";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
          }));
        const timeline: Array<TimelineEntry> = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: scenario === "plan" ? "proposed_plan" : "assistant_message",
          },
          ...(scenario === "blank-plan"
            ? [
                {
                  id: TurnItemId.make("blank"),
                  runId: boxRunId,
                  text: " \n",
                  type: "proposed_plan" as const,
                },
              ]
            : []),
          ...(middle ? history(200, boxLaterRunId, "later") : []),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        if (scenario === "growing") {
          yield* Ref.set(
            thread.beforeTail,
            Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
          );
        }
        if (scenario === "shrinking") {
          yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeTail,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status =
          scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:tail-probe"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result,
          });
        }
        // Scan pages name their view; the status read delegate_task makes does not.
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        // The thread's final page starts at its canonical 100-item boundary.
        const tailPosition = Math.floor(timeline.length / 100) * 100 - 1;
        // Starts after the prompt, a cursor every peer accepts.
        expect(pages.at(0)?.afterPosition).toBe(0);
        expect(
          pages.every(
            (read) =>
              read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
          ),
        ).toBe(true);
        if (scenario === "cancelled" || scenario === "interrupted") {
          // A run that did not complete keeps the established scan, without the probe.
          expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards.length).toBeGreaterThan(0);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
        } else {
          expect(pages.at(1)?.afterPosition).toBe(tailPosition);
          const rest = pages.slice(2);
          if (scenario === "later-run" || scenario === "shrinking") {
            // An inconclusive tail falls back to scanning from where the first page ended.
            expect(rest.length).toBeGreaterThan(0);
            const resumed = rest.map((read) => read.afterPosition ?? -1);
            expect(resumed[0]).toBeLessThan(tailPosition);
            expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
          } else if (scenario === "growing") {
            expect(rest.length).toBeGreaterThan(0);
            expect(rest.every((read) => (read.afterPosition ?? -1) > tailPosition)).toBe(true);
          } else {
            // A terminal page holding the run's last reply ends the read there.
            expect(rest).toHaveLength(0);
          }
        }
        const refills = reads.filter((read) => read.itemId !== undefined);
        expect(refills.map((read) => read.textOffset)).toEqual(
          scenario === "long" ? [20_000, 40_000, 60_000, 80_000] : [],
        );
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("keeps a successful remote reply despite an error item in the run's activity", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Recovered and completed the task.");
      yield* Ref.set(thread.error, "A recoverable tool error.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Recovered and completed the task.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");
      expect(yield* Ref.get(thread.launchCalls)).toBe(1);
      const replay = yield* delegateToBox(a);
      expect(replay).toMatchObject({ taskId: gone.taskId, status: "failed" });
      expect(yield* Ref.get(thread.launchCalls)).toBe(1);

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(
          Effect.map(
            (result) =>
              result.structuredContent as { taskId: NodeId; remoteChild: { threadId: ThreadId } },
          ),
        );
      yield* a.links.unlink(box.environmentId);
      const second = b.launches.get(forgotten.remoteChild.threadId)!.state;
      yield* Ref.set(second.status, "completed");
      yield* Deferred.succeed(second.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
      const offlineReplay = yield* a.call("delegate_task", {
        task: "Replayed after the link was forgotten.",
        target: { environmentId: box.environmentId },
        clientRequestId: "forgotten",
      });
      expect(offlineReplay.isError, JSON.stringify(offlineReplay.content)).toBe(false);
      expect(offlineReplay.structuredContent).toMatchObject({
        taskId: forgotten.taskId,
        status: "failed",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const serveRefusingFirstLaunch = (thread: BoxThread) =>
  serveBox(thread, boxProjects, {
    beforeLaunch: ({ commandId, projectId }) =>
      Effect.gen(function* () {
        if ((yield* Ref.get(thread.launchCalls)) === 1)
          return yield* new ThreadLaunch.ThreadLaunchError({
            operation: "create-thread",
            commandId,
            projectId,
            cause: "launch refused",
          });
      }),
  });

it.effect("a task that could not start there is failed once that can be recorded here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveRefusingFirstLaunch(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The launch fails there and keeps no thread, and failing the task here fails at first.
      const sql = Context.get(database, SqlClient.SqlClient);
      yield* sql.unsafe(
        "CREATE TRIGGER fail_remote_task_complete BEFORE INSERT ON orchestration_events WHEN NEW.command_id LIKE 'command:remote-task-complete:%' BEGIN SELECT RAISE(ABORT, 'write failed'); END",
      );
      const result = yield* a.call("delegate_task", {
        task: "Run the full suite on the box.",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        },
        mode: "async",
        clientRequestId: "never-started",
      });
      expect(result.isError).toBe(true);
      const [open] = yield* a.projections.getOpenRemoteDelegatedTasks;
      yield* Queue.take(retries.failed);
      yield* sql.unsafe("DROP TRIGGER fail_remote_task_complete");
      yield* Queue.offer(retries.retry, undefined);
      const failed = yield* taskResult(a, open!.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("The task could not be started in Box");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Counts the launches this side sends the box. */
const countingLaunches = Effect.gen(function* () {
  const nativeFetch = yield* FetchHttpClient.Fetch;
  const sent = { launches: 0 };
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    const rpc: { params?: { name?: string } } = body?.startsWith("{") ? JSON.parse(body) : {};
    if (rpc.params?.name === "t3_thread_launch") sent.launches += 1;
    return nativeFetch(input, init);
  };
  return { sent, fetch };
});

const refusedLaunchRequest = (clientRequestId: string) => ({
  task: "Run the full suite on the box.",
  target: { environmentId: box.environmentId, providerInstanceId: instanceId, model: "gpt-5.4" },
  mode: "async",
  clientRequestId,
});

it.effect(
  "a request sent again while its refused launch is still being failed here launches nothing",
  () =>
    Effect.gen(function* () {
      const { sent, fetch } = yield* countingLaunches;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveRefusingFirstLaunch(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const retries = yield* steppedRetries;
          const a = yield* makeLaptop(database, offers).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const sql = Context.get(database, SqlClient.SqlClient);
          yield* sql.unsafe(
            "CREATE TRIGGER fail_remote_task_complete BEFORE INSERT ON orchestration_events WHEN NEW.command_id LIKE 'command:remote-task-complete:%' BEGIN SELECT RAISE(ABORT, 'write failed'); END",
          );
          const request = refusedLaunchRequest("refused-then-sent-again");
          expect((yield* a.call("delegate_task", request)).isError).toBe(true);
          const [open] = yield* a.projections.getOpenRemoteDelegatedTasks;
          // Failing the task here waits to try again, and the box would now start it.
          yield* Queue.take(retries.failed);
          const again = yield* a.call("delegate_task", request);
          expect(again.structuredContent).toMatchObject({ taskId: open!.taskId });
          expect(sent.launches).toBe(1);
          yield* sql.unsafe("DROP TRIGGER fail_remote_task_complete");
          yield* Queue.offer(retries.retry, undefined);
          expect((yield* taskResult(a, open!.taskId))?.status).toBe("failed");
          expect(yield* Ref.get(thread.launched)).toBeNull();
          expect(sent.launches).toBe(1);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect("a request sent again for a task that could not start there launches nothing", () =>
  Effect.gen(function* () {
    const { sent, fetch } = yield* countingLaunches;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveRefusingFirstLaunch(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const request = refusedLaunchRequest("refused-and-failed");
        expect((yield* a.call("delegate_task", request)).isError).toBe(true);
        // The box would now start it.
        const again = yield* a.call("delegate_task", request);
        const { taskId } = again.structuredContent as { taskId: NodeId };
        expect((yield* taskResult(a, taskId))?.status).toBe("failed");
        expect(yield* Ref.get(thread.launched)).toBeNull();
        expect(sent.launches).toBe(1);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the task's result is read still stops its thread there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run ends there, and while the follower reads its reply,
      // the parent here is stopped: more work may follow that run there.
      yield* Ref.set(thread.holdRead, true);
      yield* Ref.set(thread.reply, "Done there.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Deferred.await(thread.readStarted);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-mid-read"),
      });
      yield* Deferred.succeed(thread.releaseRead, undefined);

      // The Stop's result stands, and the thread there is still stopped.
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follower retries a peer that hangs after the request deadline and its back-off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const backingOff = yield* Deferred.make<void>();
      const retry = (yield* RemoteDelegation.FollowRetrySchedule).pipe(
        Schedule.tap(() => Deferred.succeed(backingOff, undefined)),
      );
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retry),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      yield* Ref.set(thread.holdRead, true);
      yield* Ref.set(thread.reply, "Done on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Deferred.await(thread.readStarted);
      yield* TestClock.adjust(119_999);
      expect(yield* Deferred.isDone(backingOff)).toBe(false);

      const failed = yield* Deferred.await(backingOff).pipe(
        Effect.timeoutOption(2),
        Effect.forkScoped,
      );
      yield* TestClock.adjust(2);
      expect(yield* Fiber.join(failed)).toEqual(Option.some(undefined));

      yield* Ref.set(thread.holdRead, false);
      const result = yield* taskResult(a, delegated.taskId).pipe(Effect.forkScoped);
      yield* TestClock.adjust(1_998);
      expect(result.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      expect(yield* Fiber.join(result)).toMatchObject({ result: "Done on the box." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a stop the box refuses because the parent was lowered ends instead of retrying", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The parent is lowered below the full-access thread there, then stopped.
      yield* a.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:lower:laptop-parent"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-lowered"),
      });

      // The box refuses that stop; the follower records it as settled and
      // stops, so nothing retries it, now or after a restart.
      const settled = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.taskId &&
              stored.event.payload.remoteChild?.stoppedThere === true,
          ),
          Stream.runHead,
        );
      expect(Option.isSome(settled)).toBe(true);
      expect(yield* Ref.get(thread.stops)).toEqual([]);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/**
 * A follower retry schedule the test steps: each failed attempt is offered, then waits for
 * `retry`. `cut` completes once such a wait is interrupted.
 */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const cut = yield* Deferred.make<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() =>
      Queue.offer(failed, undefined).pipe(
        Effect.andThen(Queue.take(retry)),
        Effect.onInterrupt(() => Deferred.succeed(cut, undefined).pipe(Effect.asVoid)),
      ),
    ),
  );
  return { failed, retry, cut, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, { beforeFollow }).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
it.effect.each(["a still-running wait", "a failed attempt"] as const)(
  "defects separated by %s do not add up to giving up",
  (between) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const attempts = yield* Ref.make(0);
        const defect = Effect.die(new Error("A follow attempt hit a bug."));
        const script = [
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
        ];
        // Past the script, the run there has ended, so the next attempt completes the task.
        const beforeFollow = Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
          Effect.flatMap(
            (count) =>
              script[count] ??
              Ref.set(thread.reply, "All green.").pipe(
                Effect.andThen(Ref.set(thread.status, "completed")),
              ),
          ),
        );
        // Each wait there answers at once that its run is still running.
        yield* Deferred.succeed(thread.finished, undefined);
        const a = yield* makeLaptop(database, offers, undefined, { beforeFollow }).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Queue.take(retries.failed).pipe(
          Effect.andThen(Queue.offer(retries.retry, undefined)),
          Effect.forever,
          Effect.forkScoped,
        );

        const delegated = yield* delegateToBox(a);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All green.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
it.effect.each([
  { name: "caps follow retries at 30 seconds", delays: [2, 4, 8, 16, 30, 30], reset: false },
  { name: "resets follow retry back-off after a successful wait", delays: [2, 4], reset: true },
])("$name", ({ delays, reset }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offline = Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retryDelays = yield* Queue.unbounded<number>();
      const policy = yield* RemoteDelegation.FollowRetrySchedule;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(
          RemoteDelegation.FollowRetrySchedule,
          policy.pipe(
            Schedule.tap(({ duration }) => Queue.offer(retryDelays, Duration.toSeconds(duration))),
          ),
        ),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Ref.set(thread.afterLaunch, offline);
      const delegated = yield* delegateToBox(a);
      for (const seconds of delays.slice(0, -1)) {
        expect(yield* Queue.take(retryDelays)).toBe(seconds);
        yield* TestClock.adjust(Duration.seconds(seconds));
      }
      const lastDelay = delays.at(-1)!;
      expect(yield* Queue.take(retryDelays)).toBe(lastDelay);
      if (reset) {
        // One wait reports the run still active and the next wait loses the link again.
        yield* Ref.set(thread.afterWait, offline);
        yield* Deferred.succeed(thread.finished, undefined);
        yield* Ref.set(b.descriptor, box);
        yield* TestClock.adjust(Duration.seconds(lastDelay));
        expect(yield* Queue.take(retryDelays)).toBe(2);
      }
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Ref.set(b.descriptor, box);
      yield* TestClock.adjust(Duration.seconds(reset ? 2 : lastDelay));
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "completed" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
it.effect("keeps retrying settle for twenty minutes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const failed = yield* Queue.unbounded<number>();
      const gaveUp = yield* Deferred.make<"gave up">();
      const logger = Logger.make(({ message }) => {
        if (
          Array.isArray(message) &&
          message[0] === "A linked environment kept a finished delegated task's thread active"
        ) {
          Deferred.doneUnsafe(gaveUp, Effect.succeed("gave up"));
        }
      });
      yield* Effect.gen(function* () {
        const schedule = Schedule.spaced("1 minute").pipe(
          Schedule.tap(({ elapsed }) => Queue.offer(failed, elapsed / 60_000)),
        );
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(thread.dropSettles, 21);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "completed" });

        const nextFailure = Effect.raceFirst(Queue.take(failed), Deferred.await(gaveUp));
        for (let minute = 0; minute < 20; minute++) {
          expect(yield* nextFailure).toBe(minute);
          yield* TestClock.adjust("1 minute");
        }
        expect(yield* Queue.take(failed)).toBe(20);
        yield* TestClock.adjust("1 minute");
        expect(
          yield* Effect.raceFirst(
            Deferred.await(gaveUp),
            Deferred.await(thread.settledOnce).pipe(Effect.as("settled")),
          ),
        ).toBe("gave up");
      }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
it.effect("keeps backing off while a stop there cannot be recorded here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offline = Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retryDelays = yield* Queue.unbounded<number>();
      const policy = yield* RemoteDelegation.FollowRetrySchedule;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(
          RemoteDelegation.FollowRetrySchedule,
          policy.pipe(
            Schedule.tap(({ duration }) => Queue.offer(retryDelays, Duration.toSeconds(duration))),
          ),
        ),
      );
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* Deferred.await(thread.settledOnce);
      // Every stop there is answered and the box then drops away, while recording it here fails.
      yield* Context.get(database, SqlClient.SqlClient).unsafe(
        "CREATE TRIGGER fail_remote_task_complete BEFORE INSERT ON orchestration_events WHEN NEW.command_id LIKE 'command:remote-task-complete:%' BEGIN SELECT RAISE(ABORT, 'write failed'); END",
      );
      const answered = yield* Ref.make(0);
      yield* Ref.set(
        thread.afterStop,
        Ref.update(answered, (count) => count + 1).pipe(Effect.andThen(offline)),
      );
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop-unrecorded"),
      });
      const delays = [2, 4, 8];
      for (const [index, seconds] of delays.entries()) {
        expect(yield* Queue.take(retryDelays)).toBe(seconds);
        expect(yield* Ref.get(answered)).toBe(index + 1);
        if (index === delays.length - 1) break;
        yield* Ref.set(b.descriptor, box);
        yield* TestClock.adjust(Duration.seconds(seconds));
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
it.effect(
  "a cancel that loses the race to the result fails when its owed stop is not recorded",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        // The cancel read the task while it still ran there; its result lands before the cancel
        // records anything.
        const running = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === delegated.taskId,
        );
        expect(running?.result).toBeNull();
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* Deferred.await(thread.settledOnce);
        // Its stop there fails, so the task owes one, and recording that fails here too.
        yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
        yield* Context.get(database, SqlClient.SqlClient).unsafe(
          "CREATE TRIGGER fail_remote_task_complete BEFORE INSERT ON orchestration_events WHEN NEW.command_id LIKE 'command:remote-task-complete:%' BEGIN SELECT RAISE(ABORT, 'write failed'); END",
        );
        const failed = yield* a.remote.cancel(parentScope, running!, {}).pipe(Effect.flip);
        expect(failed.message).toBe("Unable to record the cancellation.");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop sent before the result, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("a follower that keeps hitting defects leaves a stop it owes owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      // Follow attempts hit a defect only once the task has its result.
      const broken = yield* Ref.make(false);
      const follower = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const beforeFollow = Ref.get(broken).pipe(
        Effect.flatMap((isBroken) =>
          isBroken
            ? Effect.withFiber((fiber) => Deferred.succeed(follower, fiber)).pipe(
                Effect.andThen(Effect.die(new Error("A follow attempt hit a bug."))),
              )
            : Effect.void,
        ),
      );
      const a = yield* makeLaptop(database, offers, undefined, { beforeFollow }).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* Ref.set(broken, true);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      // The Stop owes one stop there, which every attempt to send fails on.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-defective-follower"),
      });
      const owedAgain = a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.taskId &&
              (stored.event.payload.remoteChild?.stopCount ?? 0) > 1,
          ),
          Stream.runHead,
          Effect.flatMap((owed) =>
            Option.isSome(owed) ? Effect.succeed("owed another stop" as const) : Effect.never,
          ),
        );
      const ended = yield* Deferred.await(follower).pipe(
        Effect.flatMap(Fiber.await),
        Effect.as("follower ended" as const),
        Effect.raceFirst(owedAgain),
      );
      expect(ended).toBe("follower ended");
      const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(subagents[0]).toMatchObject({
        status: "completed",
        result: "All green.",
        remoteChild: { stoppedThere: false, stopCount: 1 },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { order: "sent", queuedFirst: false },
  // Concurrent sends may be recorded here in the opposite order they run there.
  { order: "recorded out of order", queuedFirst: true },
])(
  "a follow-up there ends with its own reply, not one queued behind it ($order)",
  ({ queuedFirst }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const sendFollowUp = a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
        });
        const sendQueued = a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          mode: "queue",
        });
        const [first, second] = queuedFirst
          ? [sendQueued, sendFollowUp]
          : [sendFollowUp, sendQueued];
        const firstSent = yield* first;
        yield* TestClock.adjust("1 second");
        const secondSent = yield* second;
        const [followUp, queued] = queuedFirst ? [secondSent, firstSent] : [firstSent, secondSent];
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;
        expect((queued.structuredContent as { taskId?: NodeId }).taskId).toBeDefined();

        // The thread there settles on the queued run, after the follow-up's own run ended.
        yield* Ref.set(thread.laterReply, "The slow suite passes too.");
        yield* Ref.set(thread.queuedReply, "The flaky suite passes.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    restarted: "follow-up",
    of: boxLaterRunId,
    laterReply: "Running the slow suite…",
    restartReply: "The slow suite passes too.",
    queuedReply: "The flaky suite passes.",
  },
  {
    restarted: "queued",
    of: boxQueuedRunId,
    laterReply: "The slow suite passes too.",
    restartReply: "The flaky suite passes.",
    queuedReply: "Running the flaky suite…",
  },
])(
  "a follow-up there ends with its own reply when the $restarted run is restarted",
  ({ of, laterReply, restartReply, queuedReply }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const followUp = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
        });
        yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          mode: "queue",
        });
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;

        // The thread there settles on the queued run, after one of the two was restarted.
        yield* Ref.set(thread.laterReply, laterReply);
        yield* Ref.set(thread.queuedReply, queuedReply);
        yield* Ref.set(thread.restart, { of, reply: restartReply });
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { case: "its run completed", status: "completed", settled: true },
  { case: "its run failed", status: "failed", settled: false },
  { case: "a question waits there", status: "completed", question: true, settled: false },
  { case: "a message is queued there", status: "completed", laterRun: "queued", settled: false },
  { case: "a later run ended there", status: "completed", laterRun: "completed", settled: false },
  { case: "the box dropped the first settle", status: "completed", dropped: true, settled: true },
  {
    case: "a message was queued there after a dropped settle",
    status: "completed",
    dropped: true,
    laterRunAfterDrop: "queued",
    settled: false,
  },
  {
    case: "a Stop came while a dropped settle backed off",
    status: "completed",
    dropped: true,
    stopWhileBackingOff: true,
    settled: false,
  },
  {
    case: "a cancel came while a dropped settle backed off",
    status: "completed",
    dropped: true,
    cancelWhileBackingOff: true,
    settled: false,
  },
] as const)(
  "settles the task's thread there once the parent has its result, only when $case",
  ({
    status,
    question = false,
    laterRun = null,
    dropped = false,
    laterRunAfterDrop,
    stopWhileBackingOff = false,
    cancelWhileBackingOff = false,
    settled,
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.question, question);
        yield* Ref.set(thread.laterRun, laterRun);
        yield* Ref.set(thread.dropSettles, dropped ? 1 : 0);
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status });
        if (dropped) {
          yield* Queue.take(retries.failed);
          if (laterRunAfterDrop !== undefined) {
            yield* Ref.set(thread.laterRun, laterRunAfterDrop);
            yield* Ref.set(thread.holdRead, true);
            yield* Queue.offer(retries.retry, undefined);
            // The retry reads the thread there again before it decides.
            yield* Deferred.await(thread.readStarted);
            yield* Deferred.succeed(thread.releaseRead, undefined);
          } else if (cancelWhileBackingOff) {
            const cancelled = yield* a.call("task_cancel", { taskId: delegated.taskId });
            expect(cancelled.isError, JSON.stringify(cancelled.content)).toBe(false);
            // Its follower sends the cancel's stop once the back-off is cut short, so no settle
            // follows it.
            yield* Deferred.await(retries.cut);
          } else if (!stopWhileBackingOff) {
            yield* Queue.offer(retries.retry, undefined);
          }
        }
        if (settled) yield* Deferred.await(thread.settledOnce);

        // A Stop cuts short a settle's read or back-off, waits for a settle request already sent,
        // and is otherwise followed after the follow that recorded the result, so once its stop
        // is recorded, no settle there is left to come. After a cancel's stop it owes the second.
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:laptop-parent-after-settle"),
        });
        yield* stoppedThere(a, delegated.taskId, cancelWhileBackingOff ? 2 : 1);
        expect(yield* Ref.get(thread.settles)).toEqual(
          settled ? [delegated.remoteChild.threadId] : [],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cancel after a settle was sent there stops the thread there after that settle", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      const settleSent = yield* Deferred.make<void>();
      const releaseSettle = yield* Deferred.make<void>();
      yield* Ref.set(
        thread.beforeSettle,
        Deferred.succeed(settleSent, undefined).pipe(Effect.andThen(Deferred.await(releaseSettle))),
      );
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* Deferred.await(settleSent);

      // The cancel returns while that settle is still on its way, and nothing is stopped there yet.
      const cancelled = yield* TestClock.withLive(
        a.call("task_cancel", { taskId: delegated.taskId }).pipe(Effect.timeout("10 seconds")),
      );
      expect(cancelled.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "completed",
      });
      expect(yield* Ref.get(thread.order)).toEqual([]);
      yield* Deferred.succeed(releaseSettle, undefined);
      yield* stoppedThere(a, delegated.taskId);
      expect(yield* Ref.get(thread.order)).toEqual(["settle", "thread.stop", "delegated-tasks"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cancel cuts short a settle read that hangs there, and no settle follows it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.dropSettles, 1);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      // The first settle fails, and its retry hangs reading the thread there.
      yield* Queue.take(retries.failed);
      yield* Ref.set(thread.holdRead, true);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.readStarted);

      yield* TestClock.withLive(
        a
          .call("task_cancel", { taskId: delegated.taskId })
          .pipe(Effect.andThen(stoppedThere(a, delegated.taskId)), Effect.timeout("10 seconds")),
      );
      expect(yield* Ref.get(thread.order)).toEqual(["thread.stop", "delegated-tasks"]);
      yield* Deferred.succeed(thread.releaseRead, undefined);
      expect(yield* Ref.get(thread.settles)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a delayed Stop acknowledgement leaves a newer Stop owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      yield* Ref.set(thread.holdFirstStop, true);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-first"),
      });
      yield* Deferred.await(thread.stopStarted);
      // Work starts after the first Stop landed there, but before its acknowledgement returns.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Run another check.",
      });
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-second"),
      });
      const pending = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      expect(
        pending.subagents.find((task) => task.id === delegated.taskId)?.remoteChild,
      ).toMatchObject({ stoppedThere: false, stopCount: 2 });
      yield* Deferred.succeed(thread.releaseStop, undefined);
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({
        status: "completed",
        result: "All green.",
      });
      // The follow-up the work became is stopped there too, as its own task.
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(3);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a Stop on a task that has its result reaches there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop records the Stop, then goes away before its follower sends it.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(before, task.taskId);
          yield* before.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:laptop-parent-before-restart"),
          });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      const after = yield* makeLaptop(database, offers, linking);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: delegated.taskId },
      ]);
      yield* after.remote.start();
      expect(yield* stoppedThere(after, delegated.taskId)).toMatchObject({ status: "completed" });
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there has no run ends with its last reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // As a task recorded before its run was kept, whose thread there is idle.
      yield* Ref.set(thread.runless, true);
      yield* Ref.set(thread.reply, "Done before it was followed.");

      const delegated = yield* delegateToBox(a);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Done before it was followed.",
      });
      // One look, not a loop.
      expect(yield* Ref.get(thread.waitedFor)).toEqual([undefined]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a local task runs in this thread's project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run it here.",
        target: { projectId: "project:elsewhere" },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("invalid_request");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
