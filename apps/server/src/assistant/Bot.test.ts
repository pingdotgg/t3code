import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  GitRefName,
  IsoDateTime,
  MessageId,
  MilestoneId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  SourceControlProviderKind,
  ThreadId,
  TrimmedNonEmptyString,
  botLaneTargetThreadId,
  botLaneThreadIdFor,
  isBotLaneThreadId,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type ChatAttachment,
  type MilestoneEvent,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type PullRequestListEntry,
  type ServerProvider,
  type ServerSettings as ServerSettingsType,
  type ThreadPullRequestLink,
  type WorkItem,
  type WorkItemDelivery,
  IssueTrackerKind,
  WorkItemError,
  WorkItemId,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { McpSchema, McpServer } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import * as DeliveryAutomation from "../work-items/DeliveryAutomationService.ts";
import * as RequirementIssues from "../sourceControl/IssueService.ts";
import * as TrackerIssues from "../issue/IssueService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { BotIssueTriageService } from "./BotIssueTriageService.ts";
import * as BotLaneStateStore from "./BotLaneStateStore.ts";
import * as BotSemanticInspector from "./BotSemanticInspector.ts";
import * as BotService from "./BotService.ts";
import * as BotSupervisionLaneService from "./BotSupervisionLaneService.ts";
import * as BotSweeper from "./BotSweeper.ts";
import * as BotWatchReactor from "./BotWatchReactor.ts";
import * as BotWatchdogService from "./BotWatchdogService.ts";
import { readBotStatus } from "./botStatus.ts";
import { buildBotAgentsMd } from "./botCharter.ts";

const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CLAUDE_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ENV_ID = EnvironmentId.make("env:bot-test");
const NOW_UTC = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");
const NOW_ISO = IsoDateTime.make("2026-08-20T00:00:00.000Z");

function makeProvider(
  instanceId: ProviderInstanceId = CODEX_INSTANCE_ID,
  modelSlug = "gpt-5.4",
): ServerProvider {
  return {
    instanceId,
    driver: CODEX_DRIVER,
    displayName: String(instanceId),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: NOW_ISO,
    models: [{ slug: modelSlug, name: modelSlug, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["auto", "full-access", "approval-required"],
  };
}

function makeThreadShell(input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly archivedAt?: DateTime.Utc | null;
  readonly deletedAt?: DateTime.Utc | null;
  readonly settledOverride?: "active" | "settled" | null;
  readonly autoSettleDisabledAt?: DateTime.Utc | null;
  readonly relationshipToParent?: "root" | "subagent" | "fork";
  readonly sideChat?: boolean;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly runtimeMode?: OrchestrationV2ThreadShell["runtimeMode"];
  readonly status?: OrchestrationV2ShellThreadStatus;
  readonly activityRunStatus?: OrchestrationV2ShellThreadStatus;
  readonly workflowRun?: OrchestrationV2ThreadShell["workflowRun"];
  readonly activeRunId?: RunId | null;
  readonly latestRunId?: RunId | null;
  readonly pendingRuntimeRequest?: OrchestrationV2PendingRuntimeRequestSummary | null;
  readonly pendingBackgroundTasks?: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly runningSubagentCount?: number;
  readonly latestRunBackgroundWake?: boolean;
  readonly blockedOnThreadWait?: boolean;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  readonly updatedAt?: DateTime.Utc;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly modelSlug?: string;
  readonly latestRunStopRequested?: boolean;
  readonly activityRunStartedAt?: DateTime.Utc | null;
  readonly latestRunStartedAt?: DateTime.Utc | null;
  readonly lastError?: string | null;
  readonly lastErrorClass?: string | null;
  readonly lastErrorCode?: string | null;
  readonly settledAt?: DateTime.Utc | null;
  readonly snoozedUntil?: DateTime.Utc | null;
}): OrchestrationV2ThreadShell {
  const providerInstanceId = input.providerInstanceId ?? CODEX_INSTANCE_ID;
  return {
    id: input.id,
    projectId: input.projectId,
    title: input.title,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: input.modelSlug ?? "gpt-5.4" },
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: input.branch ?? null,
    worktreePath: input.worktreePath ?? null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      parentNodeId: null,
      relationshipToParent: input.relationshipToParent ?? "root",
      ...(input.sideChat ? { sideChat: true } : {}),
    },
    status: input.status ?? "idle",
    ...(input.activityRunStatus !== undefined
      ? { activityRunStatus: input.activityRunStatus }
      : {}),
    ...(input.workflowRun !== undefined ? { workflowRun: input.workflowRun } : {}),
    activeRunId: input.activeRunId ?? null,
    latestRunId: input.latestRunId ?? input.activeRunId ?? null,
    pendingRuntimeRequest: input.pendingRuntimeRequest ?? null,
    pendingBackgroundTasks: input.pendingBackgroundTasks ?? [],
    ...(input.runningSubagentCount !== undefined
      ? { runningSubagentCount: input.runningSubagentCount }
      : {}),
    ...(input.latestRunBackgroundWake !== undefined
      ? { latestRunBackgroundWake: input.latestRunBackgroundWake }
      : {}),
    ...(input.blockedOnThreadWait ? { blockedOnThreadWait: true } : {}),
    ...(input.pullRequests !== undefined ? { pullRequests: input.pullRequests } : {}),
    createdBy: "user",
    creationSource: "server",
    createdAt: input.updatedAt ?? NOW_UTC,
    updatedAt: input.updatedAt ?? NOW_UTC,
    archivedAt: input.archivedAt ?? null,
    deletedAt: input.deletedAt ?? null,
    settledOverride: input.settledOverride ?? null,
    settledAt: input.settledAt ?? null,
    autoSettleDisabledAt: input.autoSettleDisabledAt ?? null,
    ...(input.latestRunStopRequested !== undefined
      ? { latestRunStopRequested: input.latestRunStopRequested }
      : {}),
    ...(input.activityRunStartedAt !== undefined
      ? { activityRunStartedAt: input.activityRunStartedAt }
      : {}),
    ...(input.latestRunStartedAt !== undefined
      ? { latestRunStartedAt: input.latestRunStartedAt }
      : {}),
    ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
    ...(input.lastErrorClass !== undefined ? { lastErrorClass: input.lastErrorClass } : {}),
    ...(input.lastErrorCode !== undefined ? { lastErrorCode: input.lastErrorCode } : {}),
    ...(input.snoozedUntil !== undefined ? { snoozedUntil: input.snoozedUntil } : {}),
  } as unknown as OrchestrationV2ThreadShell;
}

const DELIVERY_PR_URL = "https://github.com/acme/app/pull/1";

function makeDeliveryWorkItem(input: {
  readonly id?: string;
  readonly threadId: ThreadId;
  readonly confirmed?: boolean;
  readonly merged?: boolean;
  readonly synced?: boolean;
  readonly archived?: boolean;
  readonly provider?: "github" | "meituan";
}): WorkItem {
  const provider = input.provider ?? "github";
  const delivery: WorkItemDelivery = {
    issue:
      provider === "meituan"
        ? {
            provider,
            id: "123",
            url: "https://mep.example/issues/123",
            repository: "123",
          }
        : {
            provider,
            id: "17",
            url: "https://github.com/acme/app/issues/17",
            repository: "acme/app",
          },
    scope: {
      revision: 1,
      confirmedRevision: input.confirmed === true ? 1 : null,
      requiredPullRequests: [DELIVERY_PR_URL],
      changedServices: [],
    },
    evidence: {
      pullRequests: input.merged === true ? [{ url: DELIVERY_PR_URL, merged: true }] : [],
      releases: [],
      planIds: [],
      anomaly: null,
    },
    ...(input.synced === true ? { syncedRevision: 1 } : {}),
  };
  return {
    id: input.id ?? "item",
    projectId: ProjectId.make("project:app"),
    title: "Ship the app",
    description: "",
    constraints: [],
    acceptanceCriteria: [],
    specRevision: 1,
    version: 1,
    status: "in_progress",
    priority: "P2",
    archived: input.archived ?? false,
    sources: [{ threadId: input.threadId, title: "Source thread" }],
    executions: [],
    submission: null,
    acceptedAt: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    delivery,
  } as unknown as WorkItem;
}

function makeTodoWorkItem(input: {
  readonly id?: string;
  readonly projectId?: ProjectId;
  readonly title?: string;
  readonly status?: WorkItem["status"];
  readonly archived?: boolean;
  readonly sources?: WorkItem["sources"];
}): WorkItem {
  return {
    id: input.id ?? "todo-item",
    projectId: input.projectId ?? ProjectId.make("project:app"),
    title: input.title ?? "Write the docs",
    description: "",
    constraints: [],
    acceptanceCriteria: [],
    specRevision: 1,
    version: 1,
    status: input.status ?? "todo",
    priority: "P3",
    archived: input.archived ?? false,
    sources: input.sources ?? [],
    executions: [],
    submission: null,
    acceptedAt: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  } as unknown as WorkItem;
}

function makePullRequestLink(
  number: number,
  state: "open" | "closed" | "merged",
  options?: {
    readonly watched?: boolean;
    readonly endedWatch?: boolean;
    readonly syncedAt?: typeof NOW_ISO;
  },
): ThreadPullRequestLink {
  const watch = {
    startedAt: NOW_ISO,
    headSha: null,
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: NOW_ISO,
    remarkIds: [],
    conflicting: false,
    wakes: NonNegativeInt.make(0),
  };
  return {
    host: TrimmedNonEmptyString.make("github.com"),
    repository: TrimmedNonEmptyString.make("acme/app"),
    number: PositiveInt.make(number),
    url: TrimmedNonEmptyString.make(`https://github.com/acme/app/pull/${number}`),
    source: "agent",
    linkedAt: NOW_ISO,
    snapshot: {
      state,
      isDraft: false,
      title: TrimmedNonEmptyString.make(`PR ${number}`),
      headBranch: GitRefName.make(`feat/pr-${number}`),
      baseBranch: GitRefName.make("main"),
      updatedAt: NOW_ISO,
      mergedAt: state === "merged" ? NOW_ISO : null,
      closedAt: state === "closed" ? NOW_ISO : null,
      additions: NonNegativeInt.make(1),
      deletions: NonNegativeInt.make(0),
      changedFiles: NonNegativeInt.make(1),
      checksState: "passing",
      mergeability: "mergeable",
      reviewDecision: "approved",
      syncedAt: options?.syncedAt ?? NOW_ISO,
    },
    stack: null,
    ...(options?.watched ? { watch } : {}),
    ...(options?.endedWatch ? { endedWatch: watch } : {}),
  };
}

function makePendingApprovalRecords(input: {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly requestKind?: "command" | "permission";
  readonly prompt?: string;
  readonly reason?: string;
  readonly appName?: string;
  readonly options?: ReadonlyArray<{
    readonly decision: "accept" | "decline";
    readonly label: string;
  }>;
  readonly responseCapability?: "live" | "message" | "not_resumable";
}) {
  const requestKind = input.requestKind ?? "permission";
  const responseCapability = input.responseCapability ?? "live";
  const request = {
    id: input.requestId,
    nodeId: NodeId.make("node:pending-approval"),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: requestKind,
    status: "pending",
    responseCapability:
      responseCapability === "live"
        ? { type: "live", providerSessionId: "session:test", supportsFeedback: true }
        : responseCapability === "message"
          ? { type: "message" }
          : { type: "not_resumable", reason: "session ended" },
    createdAt: NOW_UTC,
    resolvedAt: null,
  } as unknown as OrchestrationV2RuntimeRequest;
  const turnItem = {
    id: `item:approval:${String(input.requestId)}`,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "inProgress",
    title: "Approval",
    startedAt: NOW_UTC,
    completedAt: null,
    updatedAt: NOW_UTC,
    type: "approval_request",
    requestId: input.requestId,
    requestKind,
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    ...(input.appName === undefined ? {} : { appName: input.appName }),
    ...(input.options === undefined ? {} : { options: input.options }),
  } as unknown as OrchestrationV2TurnItem;
  return {
    runtimeRequests: [request],
    turnItems: [turnItem],
  };
}

function makePendingUserInputRecords(input: {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly question?: string;
  readonly responseMode?: "message";
}) {
  const request = {
    id: input.requestId,
    nodeId: NodeId.make("node:pending-input"),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability:
      input.responseMode === "message"
        ? { type: "message" }
        : { type: "live", providerSessionId: "session:test" },
    createdAt: NOW_UTC,
    resolvedAt: null,
  } as unknown as OrchestrationV2RuntimeRequest;
  const turnItem = {
    id: `item:input:${String(input.requestId)}`,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "inProgress",
    title: "Question",
    startedAt: NOW_UTC,
    completedAt: null,
    updatedAt: NOW_UTC,
    type: "user_input_request",
    requestId: input.requestId,
    questions: [
      {
        id: "q1",
        header: "Choose",
        question: input.question ?? "Which option?",
        options: [
          { label: "Option A", description: "First option" },
          { label: "Option B", description: "Second option" },
        ],
      },
    ],
    ...(input.responseMode === undefined ? {} : { responseMode: input.responseMode }),
  } as unknown as OrchestrationV2TurnItem;
  return {
    runtimeRequests: [request],
    turnItems: [turnItem],
  };
}

function makeUserMessageEvent(input: {
  readonly id: MessageId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly streaming?: boolean;
  readonly createdBy?: "user" | "agent";
  readonly senderThreadId?: ThreadId;
  readonly context?: Extract<
    OrchestrationV2DomainEvent,
    { readonly type: "message.updated" }
  >["payload"]["context"];
}): OrchestrationV2DomainEvent {
  const createdBy = input.createdBy ?? "user";
  return {
    id: EventId.make(`evt:${input.id}`),
    type: "message.updated",
    threadId: input.threadId,
    occurredAt: NOW_UTC,
    payload: {
      id: input.id,
      threadId: input.threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text: input.text,
      ...(input.context !== undefined ? { context: input.context } : {}),
      ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
      attachments: [],
      streaming: input.streaming ?? false,
      createdBy,
      creationSource: createdBy === "agent" ? "server" : "web",
      createdAt: NOW_UTC,
      updatedAt: NOW_UTC,
    },
  } satisfies OrchestrationV2DomainEvent;
}

function makeRunUpdatedEvent(input: {
  readonly threadId: ThreadId;
  readonly status: OrchestrationV2Run["status"];
  readonly suffix?: string;
}): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`evt:run-updated:${input.threadId}:${input.suffix ?? input.status}`),
    type: "run.updated",
    threadId: input.threadId,
    occurredAt: NOW_UTC,
    payload: { status: input.status },
  } as unknown as OrchestrationV2DomainEvent;
}

function makeCompactionTurnItemEvent(input: {
  readonly threadId: ThreadId;
  readonly suffix?: string;
}): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`evt:compaction:${input.threadId}:${input.suffix ?? "1"}`),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: NOW_UTC,
    payload: { type: "compaction", status: "completed" },
  } as unknown as OrchestrationV2DomainEvent;
}

function applyBotSettingsPatch(
  current: ServerSettingsType,
  patch: Partial<
    Pick<
      ServerSettingsType,
      | "botEnabled"
      | "botThreadId"
      | "botName"
      | "botIcon"
      | "botModelSelection"
      | "botGlobalSupervision"
      | "botAutoRemediate"
      | "botCustomInstructions"
      | "botExcludedThreadIds"
      | "botWatchedThreadIds"
    >
  >,
): ServerSettingsType {
  return {
    ...current,
    ...(patch.botEnabled !== undefined ? { botEnabled: patch.botEnabled } : {}),
    ...(patch.botThreadId !== undefined ? { botThreadId: patch.botThreadId } : {}),
    ...(patch.botName !== undefined ? { botName: patch.botName } : {}),
    ...(patch.botIcon !== undefined ? { botIcon: patch.botIcon } : {}),
    ...(patch.botModelSelection !== undefined
      ? { botModelSelection: patch.botModelSelection }
      : {}),
    ...(patch.botGlobalSupervision !== undefined
      ? { botGlobalSupervision: patch.botGlobalSupervision }
      : {}),
    ...(patch.botAutoRemediate !== undefined ? { botAutoRemediate: patch.botAutoRemediate } : {}),
    ...(patch.botCustomInstructions !== undefined
      ? { botCustomInstructions: patch.botCustomInstructions }
      : {}),
    ...(patch.botExcludedThreadIds !== undefined
      ? { botExcludedThreadIds: patch.botExcludedThreadIds }
      : {}),
    ...(patch.botWatchedThreadIds !== undefined
      ? { botWatchedThreadIds: patch.botWatchedThreadIds }
      : {}),
  };
}

describe("BotService", () => {
  it.effect("returns disabled error when botEnabled is false", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-disabled-" });

      const layer = BotService.layer.pipe(
        Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(ServerSettings.layerTest({ botEnabled: false })),
        Layer.provide(
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            scratchRoot: Effect.succeedNone,
          }),
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([makeProvider()]),
          }),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      const exit = yield* BotService.BotService.pipe(
        Effect.flatMap((service) => service.ensure({})),
        Effect.result,
        Effect.provide(layer),
      );
      assert.isTrue(Result.isFailure(exit));
      if (Result.isFailure(exit)) {
        assert.equal(exit.failure._tag, "BotEnsureError");
        assert.equal(exit.failure.reason, "disabled");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "provisions scratch-project Bot session without .git, honors botModelSelection & custom botName, and syncs title/AGENTS.md on reuse",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-scratch-" });
        const scratchRootDir = path.join(baseDir, "scratch");
        const scratchProjectId = ProjectId.make("project:scratch");
        const settingsRef = yield* Ref.make<ServerSettingsType>({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botName: "哈基米",
          botModelSelection: { instanceId: CLAUDE_INSTANCE_ID, model: "claude-sonnet-4-6" },
          botGlobalSupervision: true,
          botAutoRemediate: true,
          botCustomInstructions: "Always respond concisely in Chinese.",
        });
        const threads = new Map<ThreadId, OrchestrationV2ThreadShell>();
        const dispatched: Array<OrchestrationV2Command> = [];
        const sentPrompts: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
        let launchedInput: ThreadLaunchService.ThreadLaunchInput | null = null;
        let scratchProjectEnsures = 0;

        const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Ref.get(settingsRef),
          updateSettings: (patch) =>
            Ref.updateAndGet(settingsRef, (current) => applyBotSettingsPatch(current, patch)),
        });

        const layer = BotService.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(settingsLayer),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              scratchRoot: Effect.succeedSome(scratchRootDir),
              ensureScratchProject: Effect.sync(() => {
                scratchProjectEnsures += 1;
                return { projectId: scratchProjectId };
              }),
            }),
          ),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) => Effect.succeed(threads.get(threadId) ?? null),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as OrchestrationV2Command);
                  const existing =
                    "threadId" in command ? threads.get(command.threadId) : undefined;
                  if (command.type === "thread.auto-settle.set" && existing !== undefined) {
                    threads.set(command.threadId, {
                      ...existing,
                      autoSettleDisabledAt: command.enabled ? null : NOW_UTC,
                    });
                  }
                  if (
                    command.type === "thread.metadata.update" &&
                    command.title !== undefined &&
                    existing !== undefined
                  ) {
                    threads.set(command.threadId, {
                      ...existing,
                      title: command.title,
                    });
                  }
                  return { sequence: dispatched.length, storedEvents: [] } as never;
                }),
              sendToThread: (input) =>
                Effect.sync(() => {
                  sentPrompts.push({ threadId: input.threadId, text: input.text });
                  return {} as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (input) =>
                Effect.sync(() => {
                  launchedInput = input;
                  const threadId = input.threadId!;
                  const shell = makeThreadShell({
                    id: threadId,
                    projectId: input.projectId,
                    title: input.title,
                    worktreePath:
                      input.workspaceStrategy.type === "existing_worktree"
                        ? input.workspaceStrategy.worktreePath
                        : null,
                    providerInstanceId: input.modelSelection.instanceId,
                    modelSlug: input.modelSelection.model,
                  });
                  threads.set(threadId, shell);
                  return {
                    threadId,
                    resumed: false,
                    projection: { thread: shell, runs: [] } as never,
                  };
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                makeProvider(CODEX_INSTANCE_ID, "gpt-5.4"),
                makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6"),
              ]),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* BotService.BotService;
          const first = yield* service.ensure({});
          assert.isTrue(first.created);
          assert.equal(first.projectId, scratchProjectId);
          assert.isTrue(String(first.threadId).startsWith("bot:"));
          assert.equal(scratchProjectEnsures, 1);

          const expectedWorkspaceDir = path.join(scratchRootDir, "bot");
          assert.equal(launchedInput?.title, "哈基米");
          assert.isTrue(launchedInput?.titleRenamed);
          assert.deepEqual(launchedInput?.modelSelection, {
            instanceId: CLAUDE_INSTANCE_ID,
            model: "claude-sonnet-4-6",
          });
          assert.deepEqual(launchedInput?.workspaceStrategy, {
            type: "existing_worktree",
            worktreePath: expectedWorkspaceDir,
          });
          assert.isFalse(yield* fileSystem.exists(path.join(expectedWorkspaceDir, ".git")));
          assert.isTrue(
            dispatched.some(
              (cmd) =>
                cmd.type === "thread.auto-settle.set" &&
                cmd.threadId === first.threadId &&
                cmd.enabled === false,
            ),
          );
          assert.equal((yield* Ref.get(settingsRef)).botThreadId, first.threadId);

          const agentsMd = yield* fileSystem.readFileString(
            path.join(expectedWorkspaceDir, "AGENTS.md"),
          );
          const memoryPath = path.join(expectedWorkspaceDir, "MEMORY.md");
          const starterMemory = yield* fileSystem.readFileString(memoryPath);
          assert.include(agentsMd, "You are **哈基米**, the user's primary coordinator bot");
          assert.include(agentsMd, "t3_bot_status");
          assert.include(agentsMd, "## User Custom Instructions");
          assert.include(agentsMd, "Always respond concisely in Chinese.");
          assert.include(starterMemory, "# 哈基米 Memory");

          // User edits MEMORY.md, renames Bot, and disables auto-remediate.
          yield* fileSystem.writeFileString(memoryPath, "# Custom Notes\nKeep this!\n");
          yield* Ref.update(settingsRef, (current) => ({
            ...current,
            botName: "小助手",
            botAutoRemediate: false,
            botCustomInstructions: "Only summarize diffs.",
          }));

          const second = yield* service.ensure({ prompt: "Check fleet status" });
          assert.isFalse(second.created);
          assert.equal(second.threadId, first.threadId);
          assert.equal(second.projectId, first.projectId);
          assert.deepEqual(sentPrompts, [{ threadId: first.threadId, text: "Check fleet status" }]);
          assert.isTrue(
            dispatched.some(
              (cmd) =>
                cmd.type === "thread.metadata.update" &&
                cmd.threadId === first.threadId &&
                cmd.title === "小助手",
            ),
          );

          const refreshedAgentsMd = yield* fileSystem.readFileString(
            path.join(expectedWorkspaceDir, "AGENTS.md"),
          );
          const preservedMemory = yield* fileSystem.readFileString(memoryPath);
          assert.include(refreshedAgentsMd, "You are **小助手**");
          assert.include(refreshedAgentsMd, "Auto-remediation is **disabled**");
          assert.include(refreshedAgentsMd, "Only summarize diffs.");
          assert.equal(preservedMemory, "# Custom Notes\nKeep this!\n");

          const initialMem = yield* service.readMemory();
          assert.isTrue(initialMem.exists);
          assert.equal(initialMem.content, "# Custom Notes\nKeep this!\n");
          assert.isTrue(initialMem.revision.length > 0);

          const appendedMem = yield* service.updateMemory({
            mode: "append",
            entry: "Prefer HTML mockups for UI proposals",
          });
          assert.isTrue(appendedMem.exists);
          assert.notEqual(appendedMem.revision, initialMem.revision);
          assert.equal(
            appendedMem.content,
            "# Custom Notes\nKeep this!\n- Prefer HTML mockups for UI proposals\n",
          );

          const staleReplace = yield* Effect.result(
            service.updateMemory({
              mode: "replace",
              content: "# Stale overwrite\n",
              expectedRevision: initialMem.revision,
            }),
          );
          assert.isTrue(Result.isFailure(staleReplace));
          if (Result.isFailure(staleReplace)) {
            assert.equal(staleReplace.failure.reason, "conflict");
          }
          assert.equal(yield* fileSystem.readFileString(memoryPath), appendedMem.content);

          const replacedMem = yield* service.updateMemory({
            mode: "replace",
            content: "# Fresh Notes\n- Keep PRs concise\n",
            expectedRevision: appendedMem.revision,
          });
          assert.equal(replacedMem.content, "# Fresh Notes\n- Keep PRs concise\n");
          assert.equal(yield* fileSystem.readFileString(memoryPath), replacedMem.content);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("propagates getThreadShell errors instead of falling back on memory read/update", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-mem-err-" });
      const settings: ServerSettingsType = {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId: ThreadId.make("bot-thread-lookup-fails"),
      };
      const layer = BotService.layer.pipe(
        Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(settings),
            updateSettings: () => Effect.succeed(settings),
          }),
        ),
        Layer.provide(
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: baseDir,
            scratchRoot: Effect.succeedSome(`${baseDir}/scratch`),
          }),
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.fail(new Error("projection unavailable") as never),
          }),
        ),
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const readResult = yield* Effect.result(service.readMemory());
        assert.isTrue(Result.isFailure(readResult));
        if (Result.isFailure(readResult)) {
          assert.equal(readResult.failure.reason, "io_failed");
        }
        const writeResult = yield* Effect.result(
          service.updateMemory({ mode: "append", entry: "Should not write to fallback" }),
        );
        assert.isTrue(Result.isFailure(writeResult));
        if (Result.isFailure(writeResult)) {
          assert.equal(writeResult.failure.reason, "io_failed");
        }
        const fallbackMemoryPath = `${baseDir}/scratch/bot/MEMORY.md`;
        assert.isFalse(yield* fileSystem.exists(fallbackMemoryPath));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "detects mid-flight external MEMORY.md edits before rename and retries append without losing them",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* realFs.makeTempDirectoryScoped({ prefix: "bot-mem-race-" });
        const botDir = path.join(baseDir, "scratch", "bot");
        const memoryPath = path.join(botDir, "MEMORY.md");
        yield* realFs.makeDirectory(botDir, { recursive: true });
        yield* realFs.writeFileString(memoryPath, "# Notes\n- Initial\n");

        let injectOnNextStage: string | null = null;
        const racingFs: FileSystem.FileSystem = {
          ...realFs,
          writeFileString: (target, data, options) =>
            Effect.gen(function* () {
              yield* realFs.writeFileString(target, data, options);
              if (injectOnNextStage !== null && target.includes(".MEMORY.md.")) {
                const injected = injectOnNextStage;
                injectOnNextStage = null;
                yield* realFs.writeFileString(memoryPath, injected);
              }
            }),
        };

        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId: null,
        };
        const layer = BotService.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, racingFs)),
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(settings),
              updateSettings: () => Effect.succeed(settings),
            }),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: baseDir,
              scratchRoot: Effect.succeedSome(path.join(baseDir, "scratch")),
            }),
          ),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
            }),
          ),
          Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* BotService.BotService;
          const snap = yield* service.readMemory();

          // Inject an external agent write after the initial revision check, during temp-file staging.
          injectOnNextStage = "# Notes\n- Initial\n- External agent edit\n";
          const raceReplace = yield* Effect.result(
            service.updateMemory({
              mode: "replace",
              content: "# Notes\n- Stale UI overwrite\n",
              expectedRevision: snap.revision,
            }),
          );
          assert.isTrue(Result.isFailure(raceReplace));
          if (Result.isFailure(raceReplace)) {
            assert.equal(raceReplace.failure.reason, "conflict");
          }
          assert.equal(
            yield* realFs.readFileString(memoryPath),
            "# Notes\n- Initial\n- External agent edit\n",
          );

          // Same mid-flight external edit during append: retries cleanly and preserves both writes.
          injectOnNextStage = "# Notes\n- Initial\n- External agent edit\n- Second external edit\n";
          const appended = yield* service.updateMemory({
            mode: "append",
            entry: "User quick note",
          });
          assert.equal(
            appended.content,
            "# Notes\n- Initial\n- External agent edit\n- Second external edit\n- User quick note\n",
          );
          assert.equal(yield* realFs.readFileString(memoryPath), appended.content);

          // Exclusive create rejects expectedRevision === "missing" when MEMORY.md already exists.
          const missingRace = yield* Effect.result(
            service.updateMemory({
              mode: "replace",
              content: "# Fresh\n",
              expectedRevision: "missing",
            }),
          );
          assert.isTrue(Result.isFailure(missingRace));
          if (Result.isFailure(missingRace)) {
            assert.equal(missingRace.failure.reason, "conflict");
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "falls back to ready provider when botModelSelection provider is unavailable and uses root fallback when scratchRoot is none",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-fallback-" });
        const settingsRef = yield* Ref.make<ServerSettingsType>({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botModelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
        });
        let bootstrappedRoot: string | null = null;
        let launchedInput: ThreadLaunchService.ThreadLaunchInput | null = null;

        const layer = BotService.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Ref.get(settingsRef),
              updateSettings: (patch) =>
                Ref.updateAndGet(settingsRef, (current) => applyBotSettingsPatch(current, patch)),
            }),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              scratchRoot: Effect.succeedNone,
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              bootstrap: (input) =>
                Effect.sync(() => {
                  bootstrappedRoot = input.workspaceRoot;
                  return { project: { id: input.projectId } as never, created: true };
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (input) =>
                Effect.sync(() => {
                  launchedInput = input;
                  return {
                    threadId: input.threadId!,
                    resumed: false,
                    projection: {
                      thread: makeThreadShell({
                        id: input.threadId!,
                        projectId: input.projectId,
                        title: input.title,
                      }),
                      runs: [],
                    } as never,
                  };
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                { ...makeProvider(CODEX_INSTANCE_ID), status: "error", installed: false },
                makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6"),
              ]),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* BotService.BotService;
          const result = yield* service.ensure({});
          assert.isTrue(result.created);
          assert.equal(bootstrappedRoot, path.resolve(baseDir, "bot"));
          assert.deepEqual(launchedInput?.workspaceStrategy, { type: "root" });
          assert.equal(launchedInput?.title, "Bot");
          assert.deepEqual(launchedInput?.modelSelection, {
            instanceId: CLAUDE_INSTANCE_ID,
            model: "claude-sonnet-4-6",
          });
          assert.isFalse(yield* fileSystem.exists(path.resolve(baseDir, "bot", ".git")));
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips a ready provider's model slug that is missing from its catalog and launches a listed model",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-missing-model-",
        });
        const settingsRef = yield* Ref.make<ServerSettingsType>({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botModelSelection: null,
          defaultModelSelection: {
            instanceId: CODEX_INSTANCE_ID,
            model: "gpt-6.1-sol",
          },
        });
        const staleSelection = { instanceId: CODEX_INSTANCE_ID, model: "gpt-6.1-sol" };
        let launchedInput: ThreadLaunchService.ThreadLaunchInput | null = null;

        const layer = BotService.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Ref.get(settingsRef),
              updateSettings: (patch) =>
                Ref.updateAndGet(settingsRef, (current) => applyBotSettingsPatch(current, patch)),
            }),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              scratchRoot: Effect.succeedNone,
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              bootstrap: (input) =>
                Effect.succeed({ project: { id: input.projectId } as never, created: true }),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (input) =>
                Effect.sync(() => {
                  launchedInput = input;
                  return {
                    threadId: input.threadId!,
                    resumed: false,
                    projection: {
                      thread: makeThreadShell({
                        id: input.threadId!,
                        projectId: input.projectId,
                        title: input.title,
                      }),
                      runs: [],
                    } as never,
                  };
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([makeProvider(CODEX_INSTANCE_ID, "gpt-5.4")]),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        const baseSettings = yield* Ref.get(settingsRef);
        const codexProviders = [makeProvider(CODEX_INSTANCE_ID, "gpt-5.4")];
        assert.deepEqual(
          BotService.resolveBotModelSelection({
            settings: baseSettings,
            providers: codexProviders,
            projectId: ProjectId.make("project:scratch"),
            now: DateTime.toEpochMillis(NOW_UTC),
          }),
          { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
        );

        const replayInstanceId = ProviderInstanceId.make("devReplay");
        const replaySettings: ServerSettingsType = {
          ...baseSettings,
          providerInstances: {
            ...baseSettings.providerInstances,
            [replayInstanceId]: { driver: ProviderDriverKind.make("acpRegistry"), enabled: true },
          },
        };
        const replayOnlyProviders = [
          { ...makeProvider(CODEX_INSTANCE_ID, "gpt-5.4"), status: "error" as const },
          makeProvider(replayInstanceId, "showcase"),
        ];
        assert.deepEqual(
          BotService.resolveBotModelSelection({
            settings: replaySettings,
            providers: replayOnlyProviders,
            projectId: ProjectId.make("project:scratch"),
            now: DateTime.toEpochMillis(NOW_UTC),
          }),
          { instanceId: replayInstanceId, model: "showcase" },
        );

        yield* Effect.gen(function* () {
          const service = yield* BotService.BotService;
          const result = yield* service.ensure({});
          assert.isTrue(result.created);
          assert.deepEqual(launchedInput?.modelSelection, {
            instanceId: CODEX_INSTANCE_ID,
            model: "gpt-5.4",
          });
          assert.notDeepEqual(launchedInput?.modelSelection, staleSelection);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("self-heals a reused Bot session stuck on a model the provider no longer lists", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-self-heal-" });
      const scratchRootDir = path.join(baseDir, "scratch");
      const projectId = ProjectId.make("project:scratch");
      const botThreadId = ThreadId.make("bot:stale-model");
      const settingsRef = yield* Ref.make<ServerSettingsType>({
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botModelSelection: null,
        defaultModelSelection: {
          instanceId: CODEX_INSTANCE_ID,
          model: "gpt-6.1-sol",
        },
      });
      const threads = new Map<ThreadId, OrchestrationV2ThreadShell>();
      threads.set(
        botThreadId,
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Bot",
          providerInstanceId: CODEX_INSTANCE_ID,
          modelSlug: "gpt-6.1-sol",
          autoSettleDisabledAt: NOW_UTC,
        }),
      );
      const dispatched: Array<OrchestrationV2Command> = [];

      const layer = BotService.layer.pipe(
        Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Ref.get(settingsRef),
            updateSettings: (patch) =>
              Ref.updateAndGet(settingsRef, (current) => applyBotSettingsPatch(current, patch)),
          }),
        ),
        Layer.provide(
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            scratchRoot: Effect.succeedSome(scratchRootDir),
            ensureScratchProject: Effect.succeed({ projectId }),
          }),
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) => Effect.succeed(threads.get(threadId) ?? null),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command as OrchestrationV2Command);
                const existing = "threadId" in command ? threads.get(command.threadId) : undefined;
                if (
                  existing !== undefined &&
                  (command.type === "thread.model-selection.set" ||
                    command.type === "provider.switch")
                ) {
                  threads.set(command.threadId, {
                    ...existing,
                    providerInstanceId: command.modelSelection.instanceId,
                    modelSelection: command.modelSelection,
                  });
                }
                return { sequence: dispatched.length, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([makeProvider(CODEX_INSTANCE_ID, "gpt-5.4")]),
          }),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const first = yield* service.ensure({});
        assert.isFalse(first.created);
        assert.equal(first.threadId, botThreadId);
        const healCommands = dispatched.filter(
          (command) =>
            command.type === "thread.model-selection.set" || command.type === "provider.switch",
        );
        assert.lengthOf(healCommands, 1);
        const healCommand = healCommands[0]!;
        assert.equal(healCommand.type, "thread.model-selection.set");
        if (healCommand.type === "thread.model-selection.set") {
          assert.equal(healCommand.threadId, botThreadId);
          assert.deepEqual(healCommand.modelSelection, {
            instanceId: CODEX_INSTANCE_ID,
            model: "gpt-5.4",
          });
        }

        const second = yield* service.ensure({});
        assert.isFalse(second.created);
        assert.lengthOf(
          dispatched.filter(
            (command) =>
              command.type === "thread.model-selection.set" || command.type === "provider.switch",
          ),
          1,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotWatchReactor", () => {
  it.effect(
    "coalesces supervised wakes via TestClock, ignores self/subagents/excluded threads, and enforces 3-wake anti-loop cap",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("thread:bot");
        const workerThreadId = ThreadId.make("thread:worker-1");
        const excludedThreadId = ThreadId.make("thread:excluded-1");
        const subagentThreadId = ThreadId.make("thread:subagent-1");
        const projectId = ProjectId.make("project:app");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "Bot" })],
          [workerThreadId, makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" })],
          [excludedThreadId, makeThreadShell({ id: excludedThreadId, projectId, title: "Muted" })],
          [
            subagentThreadId,
            makeThreadShell({
              id: subagentThreadId,
              projectId,
              title: "Scout",
              relationshipToParent: "subagent",
            }),
          ],
        ]);

        const wakes =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>
          >();
        const domainEventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

        const layer = BotWatchReactor.layer.pipe(
          Layer.provideMerge(MilestoneHub.layer),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(domainEventQueue),
              dispatch: (command) =>
                command.type === "message.dispatch"
                  ? Queue.offer(wakes, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            }),
          ),
          Layer.provide(
            ServerSettings.layerTest({
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
              botExcludedThreadIds: [excludedThreadId],
              botWatchedThreadIds: [],
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(Layer.mock(BotService.BotService)({})),
          Layer.provide(NodeCrypto.layer),
        );

        let milestoneSeq = 0;
        const nextId = () => MilestoneId.make(`milestone:${++milestoneSeq}`);

        const runSettled = (
          threadId: ThreadId,
          outcome: "completed" | "failed",
          isSubagentChild = false,
        ): MilestoneEvent => ({
          id: nextId(),
          type: "thread.run_settled",
          occurredAt: NOW_ISO,
          projectId,
          threadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild,
          runId: RunId.make(`run:${milestoneSeq}`),
          outcome,
        });

        const needsInput = (
          threadId: ThreadId,
          kind: "user_input" | "approval",
        ): MilestoneEvent => ({
          id: nextId(),
          type: "thread.needs_input",
          occurredAt: NOW_ISO,
          projectId,
          threadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          requestId: RuntimeRequestId.make(`req:${milestoneSeq}`),
          kind,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();

          const advanceCoalesce = Effect.gen(function* () {
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
          });

          // Ignored events: self, subagent child flag, subagent thread shell, excluded thread.
          yield* hub.publish(runSettled(botThreadId, "completed"));
          yield* hub.publish(runSettled(workerThreadId, "completed", true));
          yield* hub.publish(runSettled(subagentThreadId, "completed"));
          yield* hub.publish(runSettled(excludedThreadId, "completed"));

          // Two supervised events within the 2-second coalesce window.
          yield* hub.publish(runSettled(workerThreadId, "completed"));
          yield* hub.publish(needsInput(workerThreadId, "approval"));

          yield* advanceCoalesce;
          const firstWake = yield* Queue.take(wakes);
          assert.equal(firstWake.threadId, botThreadId);
          assert.equal(firstWake.dispatchMode.type, "queue_after_active");
          assert.equal(firstWake.notification?.source.kind, "monitor");
          assert.include(
            firstWake.text,
            formatThreadLink({ environmentId: ENV_ID, threadId: workerThreadId }, "Fix CI"),
          );
          assert.include(firstWake.text, "Run completed");
          assert.notInclude(firstWake.text, "Waiting for human approval");
          assert.notInclude(firstWake.text, "Asked a question");
          assert.notInclude(firstWake.text, excludedThreadId);
          assert.notInclude(firstWake.text, subagentThreadId);
          assert.equal(yield* Queue.size(wakes), 0);

          // Anti-loop cap: 3 normal failure wakes, 4th escalates, 5th is suppressed.
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            yield* hub.publish(runSettled(workerThreadId, "failed"));
            yield* advanceCoalesce;
            const wake = yield* Queue.take(wakes);
            assert.equal(wake.notification?.outcome, "failed");
            assert.notInclude(wake.text, "retry limit reached");
          }

          yield* hub.publish(runSettled(workerThreadId, "failed"));
          yield* advanceCoalesce;
          const escalation = yield* Queue.take(wakes);
          assert.include(escalation.text, "auto-remediation retry limit reached");

          // 5th consecutive failure is suppressed.
          yield* hub.publish(runSettled(workerThreadId, "failed"));
          yield* advanceCoalesce;
          assert.equal(yield* Queue.size(wakes), 0);

          // User message resets the failure counter.
          yield* Queue.offer(
            domainEventQueue,
            makeUserMessageEvent({
              id: MessageId.make("msg:user-reset"),
              threadId: workerThreadId,
              text: "Try a different approach",
            }),
          );
          yield* TestClock.adjust(0);

          yield* hub.publish(runSettled(workerThreadId, "failed"));
          yield* advanceCoalesce;
          const postReset = yield* Queue.take(wakes);
          assert.notInclude(postReset.text, "retry limit reached");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "auto-watches and wakes Bot on @哈基米, @Bot, or thread context mention even when botGlobalSupervision is false",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:coord-1");
        const codingThreadId = ThreadId.make("thread:coding-1");
        const contextThreadId = ThreadId.make("thread:coding-2");
        const projectId = ProjectId.make("project:app");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "哈基米" })],
          [
            codingThreadId,
            makeThreadShell({ id: codingThreadId, projectId, title: "Fix auth bug" }),
          ],
          [
            contextThreadId,
            makeThreadShell({ id: contextThreadId, projectId, title: "PR review" }),
          ],
        ]);

        const settingsRef = yield* Ref.make<ServerSettingsType>({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId: null,
          botName: "哈基米",
          botGlobalSupervision: false,
          botWatchedThreadIds: [],
          botExcludedThreadIds: [codingThreadId],
        });

        let ensureCalls = 0;
        const wakes =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>
          >();
        const domainEventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

        const layer = BotWatchReactor.layer.pipe(
          Layer.provideMerge(MilestoneHub.layer),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(domainEventQueue),
              dispatch: (command) =>
                command.type === "message.dispatch"
                  ? Queue.offer(wakes, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Ref.get(settingsRef),
              updateSettings: (patch) =>
                Ref.updateAndGet(settingsRef, (current) => applyBotSettingsPatch(current, patch)),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(
            Layer.mock(BotService.BotService)({
              ensure: () =>
                Effect.gen(function* () {
                  ensureCalls += 1;
                  yield* Ref.update(settingsRef, (current) => ({
                    ...current,
                    botThreadId,
                  }));
                  return { projectId, threadId: botThreadId, created: true };
                }),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();

          // False positives: email address and inline code must NOT wake Bot.
          yield* Queue.offer(
            domainEventQueue,
            makeUserMessageEvent({
              id: MessageId.make("msg:email"),
              threadId: codingThreadId,
              text: "Reach out to dev@bot.example or run `@bot` in bash",
            }),
          );
          yield* TestClock.adjust(0);
          assert.equal(ensureCalls, 0);
          assert.equal(yield* Queue.size(wakes), 0);

          // CJK @哈基米 mention ensures Bot, moves thread from excluded -> watched, and wakes Bot.
          yield* Queue.offer(
            domainEventQueue,
            makeUserMessageEvent({
              id: MessageId.make("msg:cjk-mention"),
              threadId: codingThreadId,
              text: "请@哈基米帮我检查一下 CI 失败原因",
            }),
          );
          const firstWake = yield* Queue.take(wakes);
          assert.equal(ensureCalls, 1);
          assert.equal(firstWake.threadId, botThreadId);
          assert.include(firstWake.text, "[哈基米 Mentioned]");
          assert.include(
            firstWake.text,
            formatThreadLink({ environmentId: ENV_ID, threadId: codingThreadId }, "Fix auth bug"),
          );
          assert.include(firstWake.text, "请@哈基米帮我检查一下 CI 失败原因");
          const afterFirst = yield* Ref.get(settingsRef);
          assert.include(afterFirst.botWatchedThreadIds, codingThreadId);
          assert.notInclude(afterFirst.botExcludedThreadIds, codingThreadId);

          // Composer thread context chip mention also auto-watches and wakes Bot.
          const botContext = threadContextRecord(
            { environmentId: ENV_ID, threadId: botThreadId },
            "哈基米",
          );
          const chipRef = formatComposerContextReference(botContext);
          yield* Queue.offer(
            domainEventQueue,
            makeUserMessageEvent({
              id: MessageId.make("msg:chip-mention"),
              threadId: contextThreadId,
              text: `${chipRef} please review the failing test`,
              context: { version: 1, records: [botContext] },
            }),
          );
          const secondWake = yield* Queue.take(wakes);
          assert.equal(secondWake.threadId, botThreadId);
          assert.include(secondWake.text, "[哈基米 Mentioned]");
          assert.include(
            secondWake.text,
            formatThreadLink({ environmentId: ENV_ID, threadId: contextThreadId }, "PR review"),
          );
          const afterSecond = yield* Ref.get(settingsRef);
          assert.include(afterSecond.botWatchedThreadIds, contextThreadId);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "routes leading @bot mentions directly to Bot with a non-context system_notice receipt and leaves mid-message mentions untouched",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:coord-direct");
        const codingThreadId = ThreadId.make("thread:coding-direct");
        const projectId = ProjectId.make("project:app");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "七喜" })],
          [
            codingThreadId,
            makeThreadShell({
              id: codingThreadId,
              projectId,
              title: "Fix auth bug",
              latestRunId: RunId.make("run-1"),
            }),
          ],
        ]);

        const settingsRef = yield* Ref.make<ServerSettingsType>({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "七喜",
          botGlobalSupervision: false,
          botWatchedThreadIds: [],
          botExcludedThreadIds: [codingThreadId],
        });

        const { layer, wakes } = makeLeadingMentionHarness({
          botThreadId,
          codingThreadId,
          settingsRef,
          shells,
        });

        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;

          // Mid-message @mention returns null so the message still enters the coding thread.
          const mid = yield* reactor.routeLeadingMention({
            commandId: CommandId.make("cmd:mid"),
            messageId: MessageId.make("msg:mid"),
            threadId: codingThreadId,
            text: "修复登录校验，@七喜 盯着 CI",
          });
          assert.isNull(mid);
          assert.equal(wakes.length, 0);

          // Leading @mention routes directly to Bot, enables supervision, and writes a receipt.
          const direct = yield* reactor.routeLeadingMention({
            commandId: CommandId.make("cmd:direct"),
            messageId: MessageId.make("msg:direct"),
            threadId: codingThreadId,
            text: "@七喜 帮我盯着这个 PR",
          });
          assert.isNotNull(direct);
          assert.equal(direct!.sequence, 10);
          assert.equal(wakes.length, 1);
          assert.equal(wakes[0]!.threadId, botThreadId);
          assert.include(wakes[0]!.text, "帮我盯着这个 PR");
          assert.include(wakes[0]!.text, "not added to that thread's context");

          const noticeEvent = direct!.storedEvents[0]?.event;
          assert.equal(noticeEvent?.type, "turn-item.updated");
          if (noticeEvent?.type === "turn-item.updated") {
            // Anchored to the latest run so the receipt sorts after Turn 1 instead of above it.
            assert.equal(noticeEvent.payload.runId, RunId.make("run-1"));
            assert.equal(noticeEvent.payload.type, "system_notice");
            if (noticeEvent.payload.type === "system_notice") {
              assert.deepEqual(noticeEvent.payload.botMentionReceipt, {
                botName: "七喜",
                botThreadId,
                excerpt: "帮我盯着这个 PR",
              });
            }
          }

          const updated = yield* Ref.get(settingsRef);
          assert.include(updated.botWatchedThreadIds, codingThreadId);
          assert.notInclude(updated.botExcludedThreadIds, codingThreadId);

          // Replaying the same commandId returns the cached receipt without double-waking Bot.
          const replay = yield* reactor.routeLeadingMention({
            commandId: CommandId.make("cmd:direct"),
            messageId: MessageId.make("msg:direct"),
            threadId: codingThreadId,
            text: "@七喜 帮我盯着这个 PR",
          });
          assert.equal(replay?.sequence, 10);
          assert.equal(wakes.length, 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("retries the Bot wake after an already committed leading @bot mention receipt", () =>
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("bot:coord-retry");
      const codingThreadId = ThreadId.make("thread:coding-retry");
      const projectId = ProjectId.make("project:app");

      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "七喜" })],
        [codingThreadId, makeThreadShell({ id: codingThreadId, projectId, title: "Fix auth bug" })],
      ]);

      const settingsRef = yield* Ref.make<ServerSettingsType>({
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botName: "七喜",
        botGlobalSupervision: false,
        botWatchedThreadIds: [],
        botExcludedThreadIds: [codingThreadId],
      });

      const wakes: Array<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> =
        [];
      const committedReceipts = new Map<
        CommandId,
        {
          readonly sequence: number;
          readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
        }
      >();
      let nextSequence = 20;
      let dispatchAttempts = 0;
      let failNextDispatch = true;

      const layer = BotWatchReactor.layer.pipe(
        Layer.provideMerge(MilestoneHub.layer),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.empty,
            dispatch: (command) => {
              if (command.type === "message.dispatch") {
                dispatchAttempts += 1;
                if (failNextDispatch) {
                  failNextDispatch = false;
                  return Effect.fail("bot wake failed" as never);
                }
                wakes.push(command);
              }
              return Effect.succeed({ sequence: 1, storedEvents: [] } as never);
            },
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            getThreadRecords: () => Effect.succeed({ runs: [] }) as never,
          }),
        ),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Ref.get(settingsRef),
            updateSettings: (patch) =>
              Ref.updateAndGet(settingsRef, (current) => applyBotSettingsPatch(current, patch)),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(ENV_ID),
          }),
        ),
        Layer.provide(Layer.mock(BotService.BotService)({})),
        Layer.provide(
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              const existing = committedReceipts.get(input.commandId);
              if (existing !== undefined) {
                return Effect.succeed({
                  committed: false,
                  cancelledEffectCount: 0,
                  receipt: {
                    commandId: input.commandId,
                    threadId: input.threadId,
                    commandType: input.commandType,
                    status: "accepted",
                    resultSequence: existing.sequence,
                    acceptedAt: input.acceptedAt,
                    error: null,
                  },
                  storedEvents: existing.events.map((event) => ({
                    sequence: existing.sequence,
                    event,
                  })),
                } as never);
              }
              const sequence = nextSequence++;
              committedReceipts.set(input.commandId, { sequence, events: input.events });
              return Effect.succeed({
                committed: true,
                cancelledEffectCount: 0,
                receipt: {
                  commandId: input.commandId,
                  threadId: input.threadId,
                  commandType: input.commandType,
                  status: "accepted",
                  resultSequence: sequence,
                  acceptedAt: input.acceptedAt,
                  error: null,
                },
                storedEvents: input.events.map((event) => ({ sequence, event })),
              } as never);
            },
          }),
        ),
        Layer.provide(
          Layer.mock(IdAllocator.IdAllocatorV2)({
            allocate: {
              event: ({ commandId }: { readonly commandId?: CommandId }) =>
                Effect.succeed(EventId.make(`event:${String(commandId ?? "none")}`)),
            } as never,
            derive: {} as never,
          }),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* BotWatchReactor.BotWatchReactor;
        const mentionInput = {
          commandId: CommandId.make("cmd:retry"),
          messageId: MessageId.make("msg:retry"),
          threadId: codingThreadId,
          text: "@七喜 帮我盯着这个 PR",
        } as const;

        // First wake fails before committing a receipt, so the caller receives the error and no
        // false "Sent to Bot" receipt is persisted.
        const first = yield* reactor.routeLeadingMention(mentionInput).pipe(Effect.result);
        assert.equal(first._tag, "Failure");
        assert.equal(committedReceipts.size, 0);
        assert.equal(dispatchAttempts, 1);
        assert.equal(wakes.length, 0);

        // Retrying the same commandId delivers the wake and commits the receipt.
        const retried = yield* reactor.routeLeadingMention(mentionInput);
        assert.isNotNull(retried);
        assert.equal(retried!.sequence, 20);
        const receipt = retried!.storedEvents[0]?.event;
        assert.equal(receipt?.type, "turn-item.updated");
        if (receipt?.type === "turn-item.updated") {
          // A thread with no runs keeps the receipt run-less.
          assert.isNull(receipt.payload.runId);
        }
        assert.equal(dispatchAttempts, 2);
        assert.equal(wakes.length, 1);
        assert.equal(wakes[0]!.threadId, botThreadId);

        // Once the wake landed, replaying the same commandId must not wake Bot again.
        const replayed = yield* reactor.routeLeadingMention(mentionInput);
        assert.isNotNull(replayed);
        assert.equal(replayed!.sequence, 20);
        assert.equal(dispatchAttempts, 2);
        assert.equal(wakes.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps a failed leading @bot attachment claim retryable on the same commandId", () =>
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("bot:coord-attachment");
      const codingThreadId = ThreadId.make("thread:coding-attachment");
      const projectId = ProjectId.make("project:app");

      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "七喜" })],
        [codingThreadId, makeThreadShell({ id: codingThreadId, projectId, title: "Fix auth bug" })],
      ]);

      const settingsRef = yield* Ref.make<ServerSettingsType>({
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botName: "七喜",
        botGlobalSupervision: false,
        botWatchedThreadIds: [],
        botExcludedThreadIds: [codingThreadId],
      });

      const wakes: Array<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> =
        [];
      const committedReceipts = new Map<
        CommandId,
        {
          readonly sequence: number;
          readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
        }
      >();
      let nextSequence = 30;
      let dispatchAttempts = 0;
      let claimAttempts = 0;
      const claimedAttachment: ChatAttachment = {
        type: "file",
        id: "att-report",
        name: "report.png",
        mimeType: "image/png",
        sizeBytes: 128,
      } as ChatAttachment;

      const layer = BotWatchReactor.layer.pipe(
        Layer.provideMerge(MilestoneHub.layer),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.empty,
            dispatch: (command) => {
              if (command.type === "message.dispatch") {
                dispatchAttempts += 1;
                wakes.push(command);
              }
              return Effect.succeed({ sequence: 1, storedEvents: [] } as never);
            },
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            getThreadRecords: () => Effect.succeed({ runs: [] }) as never,
          }),
        ),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Ref.get(settingsRef),
            updateSettings: (patch) =>
              Ref.updateAndGet(settingsRef, (current) => applyBotSettingsPatch(current, patch)),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(ENV_ID),
          }),
        ),
        Layer.provide(Layer.mock(BotService.BotService)({})),
        Layer.provide(
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              const existing = committedReceipts.get(input.commandId);
              if (existing !== undefined) {
                return Effect.succeed({
                  committed: false,
                  cancelledEffectCount: 0,
                  receipt: {
                    commandId: input.commandId,
                    threadId: input.threadId,
                    commandType: input.commandType,
                    status: "accepted",
                    resultSequence: existing.sequence,
                    acceptedAt: input.acceptedAt,
                    error: null,
                  },
                  storedEvents: existing.events.map((event) => ({
                    sequence: existing.sequence,
                    event,
                  })),
                } as never);
              }
              const sequence = nextSequence++;
              committedReceipts.set(input.commandId, { sequence, events: input.events });
              return Effect.succeed({
                committed: true,
                cancelledEffectCount: 0,
                receipt: {
                  commandId: input.commandId,
                  threadId: input.threadId,
                  commandType: input.commandType,
                  status: "accepted",
                  resultSequence: sequence,
                  acceptedAt: input.acceptedAt,
                  error: null,
                },
                storedEvents: input.events.map((event) => ({ sequence, event })),
              } as never);
            },
          }),
        ),
        Layer.provide(
          Layer.mock(IdAllocator.IdAllocatorV2)({
            allocate: {
              event: ({ commandId }: { readonly commandId?: CommandId }) =>
                Effect.succeed(EventId.make(`event:${String(commandId ?? "none")}`)),
            } as never,
            derive: {} as never,
          }),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* BotWatchReactor.BotWatchReactor;
        const mentionInput = {
          commandId: CommandId.make("cmd:attachment"),
          messageId: MessageId.make("msg:attachment"),
          threadId: codingThreadId,
          text: "@七喜 帮我盯着这个 PR",
          prepareAttachments: () => {
            claimAttempts += 1;
            return claimAttempts === 1
              ? Effect.fail("attachment missing")
              : Effect.succeed({ attachments: [claimedAttachment] });
          },
        } as const;

        // A failed attachment claim must fail BEFORE committing any receipt or waking Bot.
        const first = yield* reactor.routeLeadingMention(mentionInput).pipe(Effect.result);
        assert.equal(first._tag, "Failure");
        assert.equal(committedReceipts.size, 0);
        assert.equal(claimAttempts, 1);
        assert.equal(dispatchAttempts, 0);
        assert.equal(wakes.length, 0);

        // Retrying the same commandId re-attempts the claim, delivers the attachment, and commits the receipt.
        const retried = yield* reactor.routeLeadingMention(mentionInput);
        assert.isNotNull(retried);
        assert.equal(retried!.sequence, 30);
        assert.equal(claimAttempts, 2);
        assert.equal(dispatchAttempts, 1);
        assert.equal(wakes.length, 1);
        assert.deepEqual(wakes[0]!.attachments, [claimedAttachment]);

        // Once the wake landed, replaying the same commandId must not dispatch again.
        const replayed = yield* reactor.routeLeadingMention(mentionInput);
        assert.isNotNull(replayed);
        assert.equal(replayed!.sequence, 30);
        assert.equal(claimAttempts, 2);
        assert.equal(dispatchAttempts, 1);
        assert.equal(wakes.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "anchors leading @bot receipts to the latest visible run instead of rolled_back or queued runs",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:coord-rollback");
        const codingThreadId = ThreadId.make("thread:coding-rollback");
        const projectId = ProjectId.make("project:app");
        const visibleRunId = RunId.make("run:visible-1");
        const rolledBackRunId = RunId.make("run:rolled-back-2");
        const queuedRunId = RunId.make("run:queued-3");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "七喜" })],
          [
            codingThreadId,
            makeThreadShell({ id: codingThreadId, projectId, title: "Fix rollback" }),
          ],
        ]);
        const settingsRef = yield* Ref.make<ServerSettingsType>({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "七喜",
        });

        const layer = BotWatchReactor.layer.pipe(
          Layer.provideMerge(MilestoneHub.layer),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.empty,
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
              getThreadRecords: () =>
                Effect.succeed({
                  runs: [
                    { id: visibleRunId, ordinal: 1, status: "completed", startedAt: null },
                    { id: rolledBackRunId, ordinal: 2, status: "rolled_back", startedAt: null },
                    { id: queuedRunId, ordinal: 3, status: "queued", startedAt: null },
                  ],
                }) as never,
            }),
          ),
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Ref.get(settingsRef),
              updateSettings: (patch) =>
                Ref.updateAndGet(settingsRef, (current) => applyBotSettingsPatch(current, patch)),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(Layer.mock(BotService.BotService)({})),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: (input) =>
                Effect.succeed({
                  committed: true,
                  cancelledEffectCount: 0,
                  receipt: {
                    commandId: input.commandId,
                    threadId: input.threadId,
                    commandType: input.commandType,
                    status: "accepted",
                    resultSequence: 40,
                    acceptedAt: input.acceptedAt,
                    error: null,
                  },
                  storedEvents: input.events.map((event) => ({ sequence: 40, event })),
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(IdAllocator.IdAllocatorV2)({
              allocate: {
                event: ({ commandId }: { readonly commandId?: CommandId }) =>
                  Effect.succeed(EventId.make(`event:${String(commandId ?? "none")}`)),
              } as never,
              derive: {} as never,
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const result = yield* reactor.routeLeadingMention({
            commandId: CommandId.make("cmd:rollback-anchor"),
            messageId: MessageId.make("msg:rollback-anchor"),
            threadId: codingThreadId,
            text: "@七喜 看看这里",
          });
          assert.isNotNull(result);
          const receipt = result!.storedEvents[0]?.event;
          assert.equal(receipt?.type, "turn-item.updated");
          if (receipt?.type === "turn-item.updated") {
            assert.equal(receipt.payload.runId, visibleRunId);
          }
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("Cross-project delegate_task", () => {
  it.effect(
    "dispatches delegated_task.request targeting another project with root workspace strategy",
    () =>
      Effect.gen(function* () {
        const botProjectId = ProjectId.make("project:scratch");
        const targetProjectId = ProjectId.make("project:target-app");
        const parentThreadId = ThreadId.make("bot:coord");
        const parentRunId = RunId.make("run:parent");
        const parentNodeId = NodeId.make("node:parent");
        const childThreadId = ThreadId.make("thread:child-target");
        const childRunId = RunId.make("run:child-target");

        const dispatched: Array<OrchestrationV2Command> = [];
        const preparedRuns: Array<{ readonly threadId: ThreadId; readonly runId: RunId }> = [];

        const parentProjection = {
          thread: makeThreadShell({
            id: parentThreadId,
            projectId: botProjectId,
            title: "Bot",
            worktreePath: "/tmp/scratch/bot",
          }),
          runs: [
            {
              id: parentRunId,
              threadId: parentThreadId,
              status: "running",
              rootNodeId: parentNodeId,
              providerInstanceId: CODEX_INSTANCE_ID,
              ordinal: 1,
            },
          ],
          subagents: [],
          contextTransfers: [],
          messages: [],
          runtimeRequests: [],
          providerThreads: [],
          providerTurns: [],
          turnItems: [],
          nodes: [],
        } as unknown as OrchestrationV2ThreadProjection;

        const childProjection = {
          thread: makeThreadShell({
            id: childThreadId,
            projectId: targetProjectId,
            title: "Inspect build status",
            relationshipToParent: "subagent",
          }),
          runs: [
            {
              id: childRunId,
              threadId: childThreadId,
              status: "preparing",
              delegatedTaskId: NodeId.make("node:task-1"),
              providerInstanceId: CODEX_INSTANCE_ID,
              ordinal: 1,
            },
          ],
          subagents: [],
          contextTransfers: [],
          messages: [],
          runtimeRequests: [],
          providerThreads: [],
          providerTurns: [],
          turnItems: [],
          nodes: [],
        } as unknown as OrchestrationV2ThreadProjection;

        const scope: McpInvocationScope = {
          environmentId: ENV_ID,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
          requestNamespace: "bot-mcp",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "sess:1",
            providerInstanceId: CODEX_INSTANCE_ID,
          },
          client: undefined,
        };

        const layer = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.succeed(threadId === childThreadId ? childProjection : parentProjection),
              hasReceipt: () => Effect.succeed(false),
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as OrchestrationV2Command);
                  const task: OrchestrationV2Subagent = {
                    id: NodeId.make("node:task-1"),
                    threadId: parentThreadId,
                    runId: parentRunId,
                    parentNodeId,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: CODEX_DRIVER,
                    providerInstanceId: CODEX_INSTANCE_ID,
                    providerThreadId: null,
                    childThreadId,
                    nativeTaskRef: null,
                    prompt: "Inspect build status",
                    title: "Inspect build status",
                    model: "gpt-5.4",
                    modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
                    status: "running",
                    result: null,
                    startedAt: NOW_UTC,
                    completedAt: null,
                    updatedAt: NOW_UTC,
                  };
                  (parentProjection.subagents as Array<OrchestrationV2Subagent>).push(task);
                  return {
                    sequence: 1,
                    storedEvents: [
                      { event: { type: "subagent.updated", payload: task } },
                      {
                        event: {
                          type: "run.created",
                          threadId: childThreadId,
                          payload: {
                            id: childRunId,
                            workspacePreparation: { type: "root" },
                          },
                        },
                      },
                    ],
                  } as never;
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([makeProvider()]),
              refreshInstance: () => Effect.succeed([makeProvider()]),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([CODEX_INSTANCE_ID]),
              get: () => Effect.succeed({ instanceId: CODEX_INSTANCE_ID } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeed(
                  id === targetProjectId
                    ? Option.some({
                        id: targetProjectId,
                        title: "Target App",
                        workspaceRoot: "/tmp/target-app",
                      } as never)
                    : Option.none(),
                ),
              workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: (input) =>
                Effect.sync(() => {
                  preparedRuns.push({ threadId: input.threadId, runId: input.runId });
                }),
            }),
          ),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
          Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
          Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* mcp.delegateTask(scope, {
            task: "Inspect build status",
            target: { projectId: targetProjectId },
            mode: "async",
            clientRequestId: "cross-project-scout",
          });
          assert.equal(result.childThreadId, childThreadId);
          const req = dispatched[0];
          assert.isDefined(req);
          assert.equal(req?.type, "delegated_task.request");
          if (req?.type === "delegated_task.request") {
            assert.equal(req.projectId, targetProjectId);
            assert.deepEqual(req.workspaceStrategy, { type: "root" });
          }
          assert.deepEqual(preparedRuns, [{ threadId: childThreadId, runId: childRunId }]);
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("BotSweeper", () => {
  const makeBotSweeperTestLayer = (input: {
    readonly baseDir: string;
    readonly scratchRootDir: string;
    readonly settings: ServerSettingsType;
    readonly fileSystemLayer: Layer.Layer<FileSystem.FileSystem>;
    readonly settingsChanges?: Stream.Stream<ServerSettingsType> | undefined;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent> | undefined;
    readonly laneServiceLayer?:
      | Layer.Layer<BotSupervisionLaneService.BotSupervisionLaneService>
      | undefined;
    readonly issueTriageLayer?: Layer.Layer<BotIssueTriageService> | undefined;
    readonly botShell?: OrchestrationV2ThreadShell | undefined;
    readonly ensureBot?:
      | (() => Effect.Effect<{
          readonly projectId: ProjectId;
          readonly threadId: ThreadId;
          readonly created: boolean;
        }>)
      | undefined;
    readonly dispatch?: ((command: OrchestrationV2Command) => Effect.Effect<never>) | undefined;
  }) =>
    BotSweeper.layer.pipe(
      Layer.provide(input.fileSystemLayer),
      Layer.provide(ServerConfig.ServerConfig.layerTest(input.baseDir, input.baseDir)),
      Layer.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          scratchRoot: Effect.succeedSome(input.scratchRootDir),
        }),
      ),
      Layer.provide(
        Layer.mock(BotService.BotService)({
          ensure:
            input.ensureBot ??
            (() =>
              Effect.succeed({
                projectId: ProjectId.make("project:scratch"),
                threadId: input.settings.botThreadId ?? ThreadId.make("bot:charter-ensured"),
                created: false,
              })),
        }),
      ),
      Layer.provide(
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed(input.settings),
          streamChanges: input.settingsChanges ?? Stream.empty,
        }),
      ),
      Layer.provide(
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunHostWork: Effect.succeed(false),
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (id) =>
            Effect.succeed(
              input.botShell !== undefined && id === input.botShell.id ? input.botShell : null,
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6")]),
        }),
      ),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
      Layer.provide(Layer.mock(PullRequestWatchService.PullRequestWatchService)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: input.domainEvents ?? Stream.empty,
          dispatch: (command) =>
            input.dispatch?.(command as OrchestrationV2Command) ??
            Effect.succeed({ sequence: 1, storedEvents: [] } as never),
        }),
      ),
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(ENV_ID),
        }),
      ),
      Layer.provide(input.laneServiceLayer ?? Layer.empty),
      Layer.provide(input.issueTriageLayer ?? Layer.empty),
      Layer.provide(NodeCrypto.layer),
    );

  it.effect(
    "auto-ensures Bot on startup/enable and syncs AGENTS.md, title, and model selection live",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-charter-sync-",
        });
        const scratchRootDir = path.join(baseDir, "scratch");
        const botDir = path.join(scratchRootDir, "bot");
        const agentsPath = path.join(botDir, "AGENTS.md");
        const botThreadId = ThreadId.make("bot:sync-1");
        const projectId = ProjectId.make("project:scratch");

        const initialSettings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId: null,
          botName: "Bot",
          botGlobalSupervision: true,
          botAutoRemediate: true,
          botCustomInstructions: "",
        };
        const botShell = makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Bot",
          providerInstanceId: CODEX_INSTANCE_ID,
          modelSlug: "gpt-5.4",
        });

        const settingsChanges = yield* Queue.unbounded<ServerSettingsType>();
        const charterWrites = yield* Queue.unbounded<string>();
        const commands = yield* Queue.unbounded<OrchestrationV2Command>();
        const ensures = yield* Queue.unbounded<number>();
        let ensureCount = 0;
        let trackCharterWrites = false;

        const notifyingFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          writeFileString: (targetPath, content, options) =>
            fileSystem
              .writeFileString(targetPath, content, options)
              .pipe(
                Effect.tap(() =>
                  trackCharterWrites && targetPath === agentsPath
                    ? Queue.offer(charterWrites, content)
                    : Effect.void,
                ),
              ),
        });

        const layer = makeBotSweeperTestLayer({
          baseDir,
          scratchRootDir,
          fileSystemLayer: notifyingFsLayer,
          settings: initialSettings,
          settingsChanges: Stream.fromQueue(settingsChanges),
          botShell,
          ensureBot: () =>
            Effect.gen(function* () {
              ensureCount += 1;
              yield* Queue.offer(ensures, ensureCount);
              return { projectId, threadId: botThreadId, created: true };
            }),
          dispatch: (command) =>
            Queue.offer(commands, command).pipe(
              Effect.as({ sequence: 1, storedEvents: [] } as never),
            ),
        });

        yield* Effect.gen(function* () {
          const sweeper = yield* BotSweeper.BotSweeper;
          yield* sweeper.start();

          // Startup auto-ensure runs when botEnabled is true and botThreadId is null.
          assert.equal(yield* Queue.take(ensures), 1);

          // Before AGENTS.md exists, settings changes must not create it.
          yield* Queue.offer(settingsChanges, {
            ...initialSettings,
            botThreadId,
            botAutoRemediate: false,
          });
          yield* TestClock.adjust(0);
          assert.isFalse(yield* fileSystem.exists(agentsPath));

          // Once AGENTS.md exists, changing botName, custom instructions, and model syncs live.
          yield* fileSystem.makeDirectory(botDir, { recursive: true });
          yield* fileSystem.writeFileString(agentsPath, "initial");
          trackCharterWrites = true;

          yield* Queue.offer(settingsChanges, {
            ...initialSettings,
            botThreadId,
            botName: "哈基米",
            botGlobalSupervision: false,
            botAutoRemediate: false,
            botCustomInstructions: "Use bullet lists for status reports.",
            botModelSelection: { instanceId: CLAUDE_INSTANCE_ID, model: "claude-sonnet-4-6" },
          });

          const updatedCharter = yield* Queue.take(charterWrites);
          assert.include(updatedCharter, "You are **哈基米**");
          assert.include(updatedCharter, "Global supervision is **off**");
          assert.include(updatedCharter, "Auto-remediation is **disabled**");
          assert.include(updatedCharter, "## User Custom Instructions");
          assert.include(updatedCharter, "Use bullet lists for status reports.");

          const firstCmd = yield* Queue.take(commands);
          const secondCmd = yield* Queue.take(commands);
          assert.equal(firstCmd.type, "thread.metadata.update");
          if (firstCmd.type === "thread.metadata.update") {
            assert.equal(firstCmd.threadId, botThreadId);
            assert.equal(firstCmd.title, "哈基米");
          }
          assert.equal(secondCmd.type, "provider.switch");
          if (secondCmd.type === "provider.switch") {
            assert.equal(secondCmd.threadId, botThreadId);
            assert.deepEqual(secondCmd.modelSelection, {
              instanceId: CLAUDE_INSTANCE_ID,
              model: "claude-sonnet-4-6",
            });
          }

          // Resetting to Automatic (null) must resolve and push the default model live.
          yield* Queue.offer(settingsChanges, {
            ...initialSettings,
            botThreadId,
            botName: "哈基米",
            botGlobalSupervision: false,
            botAutoRemediate: false,
            botCustomInstructions: "Use bullet lists for status reports.",
            botModelSelection: null,
          });
          const resetCmd = yield* Queue.take(commands);
          assert.equal(resetCmd.type, "provider.switch");
          if (resetCmd.type === "provider.switch") {
            assert.equal(resetCmd.threadId, botThreadId);
            assert.deepEqual(resetCmd.modelSelection, {
              instanceId: CLAUDE_INSTANCE_ID,
              model: "claude-sonnet-4-6",
            });
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "syncs supervision lane models on startup, Bot model events, and matching model settings changes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-sync-" });
        const scratchRootDir = `${baseDir}/scratch`;
        const botThreadId = ThreadId.make("bot:lane-sync");
        const projectId = ProjectId.make("project:app");
        const initialSettings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botModelSelection: null,
        };
        const botShell = makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Bot",
          worktreePath: `${baseDir}/scratch/bot`,
          providerInstanceId: CODEX_INSTANCE_ID,
          modelSlug: "gpt-5.4",
        });
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const settingsChanges = yield* Queue.unbounded<ServerSettingsType>();
        const syncLaneModelsRef = yield* Ref.make<ReadonlyArray<ThreadId | undefined>>([]);
        const syncLaneModelsQueue = yield* Queue.unbounded<ThreadId | undefined>();
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
          >([]),
          escalationsRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
          >([]),
          resolvedRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
          >([]),
          botThreadId,
          syncLaneModelsRef,
          syncLaneModelsQueue,
        });
        const layer = makeBotSweeperTestLayer({
          baseDir,
          scratchRootDir,
          fileSystemLayer: Layer.succeed(FileSystem.FileSystem, fileSystem),
          settings: initialSettings,
          settingsChanges: Stream.fromQueue(settingsChanges),
          domainEvents: Stream.fromQueue(domainEvents),
          botShell,
          laneServiceLayer,
        });

        yield* Effect.gen(function* () {
          const sweeper = yield* BotSweeper.BotSweeper;
          yield* sweeper.start();
          assert.equal(yield* Queue.take(syncLaneModelsQueue), undefined);
          assert.deepEqual(yield* Ref.get(syncLaneModelsRef), [undefined]);

          // Offer the unrelated thread first so the sequential stream has already
          // skipped it by the time the two Bot events below are observed.
          yield* Queue.offer(domainEvents, {
            id: EventId.make("event:other-thread"),
            threadId: ThreadId.make("thread:other"),
            type: "thread.provider-switched",
            occurredAt: NOW_UTC,
            payload: botShell,
          } as OrchestrationV2DomainEvent);
          for (const type of [
            "thread.provider-switched",
            "thread.model-selection-updated",
          ] as const) {
            yield* Queue.offer(domainEvents, {
              id: EventId.make(`event:${type}`),
              threadId: botThreadId,
              type,
              occurredAt: NOW_UTC,
              payload: botShell,
            } as OrchestrationV2DomainEvent);
          }
          assert.equal(yield* Queue.take(syncLaneModelsQueue), undefined);
          assert.equal(yield* Queue.take(syncLaneModelsQueue), undefined);
          assert.deepEqual(yield* Ref.get(syncLaneModelsRef), [undefined, undefined, undefined]);

          yield* Queue.offer(settingsChanges, {
            ...initialSettings,
            botModelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
          });
          assert.equal(yield* Queue.take(syncLaneModelsQueue), undefined);
          assert.deepEqual(yield* Ref.get(syncLaneModelsRef), [
            undefined,
            undefined,
            undefined,
            undefined,
          ]);

          yield* Queue.offer(settingsChanges, {
            ...initialSettings,
            botModelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
            botLaneModelSelection: { instanceId: CLAUDE_INSTANCE_ID, model: "claude-sonnet-4-6" },
          });
          assert.equal(yield* Queue.take(syncLaneModelsQueue), undefined);
          assert.deepEqual(yield* Ref.get(syncLaneModelsRef), [
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
          ]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refreshes the supervision overview only when a triage sweep adds new issues", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-triage-overview-" });
      const scratchRootDir = `${baseDir}/scratch`;
      const botThreadId = ThreadId.make("bot:triage-overview");
      const sweepResults = [0, 2, 0, 1];
      const events = yield* Queue.unbounded<string>();
      const notifyOverviewChangedRef = yield* Ref.make(0);
      const issueTriageLayer = Layer.succeed(
        BotIssueTriageService,
        BotIssueTriageService.of({
          syncSettings: () => Effect.void,
          sweepNewIssues: () =>
            Effect.gen(function* () {
              const added = sweepResults.shift() ?? 0;
              yield* Queue.offer(events, `sweep:${added}`);
              return added;
            }),
          listPendingInboxItems: () => Effect.succeed([]),
          ignoreProposal: () => Effect.succeed({ ok: false }),
          actOnProposal: () => Effect.die("actOnProposal is not used by this test"),
        }),
      );
      const laneServiceLayer = makeLaneMock({
        bypassRef: yield* Ref.make(0),
        dispatchesRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]),
        escalationsRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]),
        resolvedRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]),
        botThreadId,
        notifyOverviewChangedRef,
        overviewEvents: events,
      });
      const layer = makeBotSweeperTestLayer({
        baseDir,
        scratchRootDir,
        fileSystemLayer: Layer.succeed(FileSystem.FileSystem, fileSystem),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoTriageNewIssues: true,
        },
        botShell: makeThreadShell({
          id: botThreadId,
          projectId: ProjectId.make("project:scratch"),
          title: "Bot",
          worktreePath: `${scratchRootDir}/bot`,
        }),
        laneServiceLayer,
        issueTriageLayer,
      });

      yield* Effect.gen(function* () {
        const sweeper = yield* BotSweeper.BotSweeper;
        yield* sweeper.start();
        yield* TestClock.adjust("20 minutes");
        const observed: Array<string> = [];
        for (let index = 0; index < 6; index += 1) {
          observed.push(yield* Queue.take(events));
        }
        assert.deepEqual(observed, [
          "sweep:0",
          "sweep:2",
          "notify",
          "sweep:0",
          "sweep:1",
          "notify",
        ]);
        assert.equal(yield* Ref.get(notifyOverviewChangedRef), 2);
        assert.equal(yield* Queue.size(events), 0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "discovers authored open PRs, attaches watches to matching branch or Bot once, and wakes on failing orphan PR",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-pr-sweep-",
        });
        const botThreadId = ThreadId.make("thread:bot");
        const branchThreadId = ThreadId.make("thread:branch-worker");
        const alreadyWatchedThreadId = ThreadId.make("thread:already-watching");
        const projectId = ProjectId.make("project:app");

        const botShell = makeThreadShell({
          id: botThreadId,
          projectId: ProjectId.make("project:scratch"),
          title: "Bot",
        });
        const branchShell = makeThreadShell({
          id: branchThreadId,
          projectId,
          title: "Feature branch work",
          branch: "feat/matching-branch",
        });
        const alreadyWatchedShell = makeThreadShell({
          id: alreadyWatchedThreadId,
          projectId,
          title: "Already watched PR",
          pullRequests: [
            {
              host: TrimmedNonEmptyString.make("github.com"),
              repository: TrimmedNonEmptyString.make("acme/app"),
              number: PositiveInt.make(103),
              url: TrimmedNonEmptyString.make("https://github.com/acme/app/pull/103"),
              source: "agent",
              linkedAt: NOW_ISO,
              snapshot: null,
              stack: null,
              watch: {
                startedAt: NOW_ISO,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: NOW_ISO,
                remarkIds: [],
                conflicting: false,
                wakes: NonNegativeInt.make(0),
              },
            },
          ],
        });

        const makePr = (overrides: {
          readonly number: number;
          readonly title: string;
          readonly headBranch: string;
          readonly isDraft?: boolean;
          readonly checksState?: "passing" | "failing" | "pending";
        }): PullRequestListEntry => ({
          provider: SourceControlProviderKind.make("github"),
          host: TrimmedNonEmptyString.make("github.com"),
          projectId,
          projectTitle: TrimmedNonEmptyString.make("App"),
          repository: TrimmedNonEmptyString.make("acme/app"),
          number: PositiveInt.make(overrides.number),
          title: TrimmedNonEmptyString.make(overrides.title),
          url: TrimmedNonEmptyString.make(`https://github.com/acme/app/pull/${overrides.number}`),
          author: null,
          headBranch: GitRefName.make(overrides.headBranch),
          baseBranch: GitRefName.make("main"),
          state: "open",
          isDraft: overrides.isDraft ?? false,
          mergeability: "mergeable",
          additions: NonNegativeInt.make(10),
          deletions: NonNegativeInt.make(2),
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          viewerReviewRequested: false,
          labels: [],
          ...(overrides.checksState !== undefined ? { checksState: overrides.checksState } : {}),
        });

        const watchCalls: Array<{ readonly threadId: ThreadId; readonly url: string }> = [];
        const wakes =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>
          >();

        const appProject = {
          id: projectId,
          title: "App",
          workspaceRoot: "/tmp/acme-app",
          repositoryIdentity: {
            provider: "github",
            host: "github.com",
            owner: "acme",
            name: "app",
          },
        } as unknown as OrchestrationProjectShell;

        const layer = BotSweeper.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              scratchRoot: Effect.succeedNone,
            }),
          ),
          Layer.provide(Layer.mock(BotService.BotService)({})),
          Layer.provide(
            ServerSettings.layerTest({
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
            }),
          ),
          Layer.provide(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunHostWork: Effect.succeed(true),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(id === botThreadId ? botShell : null),
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  threads: [botShell, branchShell, alreadyWatchedShell],
                  archivedThreads: [],
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              listShells: () => Effect.succeed([appProject]),
            }),
          ),
          Layer.provide(
            Layer.mock(PullRequestService.PullRequestService)({
              withSharedProjectReads: (effect) => effect,
              list: () =>
                Effect.succeed({
                  viewers: {},
                  providers: [],
                  entries: [
                    makePr({
                      number: 101,
                      title: "Matching branch PR",
                      headBranch: "feat/matching-branch",
                      checksState: "pending",
                    }),
                    makePr({
                      number: 102,
                      title: "Orphan failing PR",
                      headBranch: "fix/orphan-ci",
                      checksState: "failing",
                    }),
                    makePr({
                      number: 103,
                      title: "Already watched PR",
                      headBranch: "feat/watched",
                      checksState: "failing",
                    }),
                    makePr({
                      number: 104,
                      title: "Draft PR",
                      headBranch: "wip/draft",
                      isDraft: true,
                      checksState: "failing",
                    }),
                  ],
                  errors: [],
                  truncated: false,
                  nextCursors: {},
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(PullRequestWatchService.PullRequestWatchService)({
              setWatching: (input) =>
                Effect.sync(() => {
                  watchCalls.push({
                    threadId: input.threadId,
                    url: input.target.url ?? "",
                  });
                  return { watching: true, wasWatching: false } as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.empty,
              dispatch: (command) =>
                command.type === "message.dispatch"
                  ? Queue.offer(wakes, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const sweeper = yield* BotSweeper.BotSweeper;
          yield* sweeper.start();

          yield* TestClock.adjust("10 minutes");

          assert.deepEqual(watchCalls, [
            { threadId: branchThreadId, url: "https://github.com/acme/app/pull/101" },
            { threadId: botThreadId, url: "https://github.com/acme/app/pull/102" },
          ]);

          const wake = yield* Queue.take(wakes);
          assert.equal(wake.threadId, botThreadId);
          assert.equal(wake.dispatchMode.type, "queue_after_active");
          assert.equal(wake.notification?.source.kind, "monitor");
          assert.equal(wake.notification?.outcome, "failed");
          assert.include(wake.text, "acme/app#102");
          assert.include(wake.text, "CI checks failing");
          assert.notInclude(wake.text, "acme/app#101");
          assert.notInclude(wake.text, "acme/app#103");
          assert.notInclude(wake.text, "acme/app#104");

          // Subsequent sweeps must not re-attach or re-wake already processed PRs.
          yield* TestClock.adjust("10 minutes");
          assert.equal(watchCalls.length, 2);
          assert.equal(yield* Queue.size(wakes), 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "alerts Bot once after 20 minutes for stuck running supervised threads and ignores waiting threads",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-stale-watchdog-",
        });
        const botThreadId = ThreadId.make("thread:bot");
        const stuckThreadId = ThreadId.make("thread:stuck-run");
        const approvalThreadId = ThreadId.make("thread:waiting-approval");
        const subagentParentThreadId = ThreadId.make("thread:waiting-subagent");
        const projectId = ProjectId.make("project:app");
        const startUtc = yield* DateTime.now;

        const botShell = makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Bot",
          updatedAt: startUtc,
        });
        const stuckShell = makeThreadShell({
          id: stuckThreadId,
          projectId,
          title: "Stuck migration",
          status: "running",
          activeRunId: RunId.make("run:stuck-1"),
          updatedAt: startUtc,
        });
        const waitingApprovalShell = makeThreadShell({
          id: approvalThreadId,
          projectId,
          title: "Needs approval",
          status: "running",
          activeRunId: RunId.make("run:approval-1"),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req:approval-1"),
            kind: "command",
            createdAt: startUtc,
          },
          updatedAt: startUtc,
        });
        const waitingSubagentShell = makeThreadShell({
          id: subagentParentThreadId,
          projectId,
          title: "Waiting on scout",
          status: "running",
          activeRunId: RunId.make("run:parent-1"),
          pendingBackgroundTasks: [
            {
              kind: "subagent",
              taskId: "task:scout-1",
              description: "Scout child",
            },
          ],
          updatedAt: startUtc,
        });

        const wakes =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>
          >();

        const layer = BotSweeper.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              scratchRoot: Effect.succeedNone,
            }),
          ),
          Layer.provide(Layer.mock(BotService.BotService)({})),
          Layer.provide(
            ServerSettings.layerTest({
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
            }),
          ),
          Layer.provide(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunHostWork: Effect.succeed(true),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(id === botThreadId ? botShell : null),
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  threads: [botShell, stuckShell, waitingApprovalShell, waitingSubagentShell],
                  archivedThreads: [],
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              listShells: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
          Layer.provide(Layer.mock(PullRequestWatchService.PullRequestWatchService)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.empty,
              dispatch: (command) =>
                command.type === "message.dispatch"
                  ? Queue.offer(wakes, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const sweeper = yield* BotSweeper.BotSweeper;
          yield* sweeper.start();

          // At 15 minutes, nothing is stale yet.
          yield* TestClock.adjust("5 minutes");
          yield* TestClock.adjust("5 minutes");
          yield* TestClock.adjust("5 minutes");
          assert.equal(yield* Queue.size(wakes), 0);

          // At 20 minutes, only the genuinely stuck thread wakes Bot.
          yield* TestClock.adjust("5 minutes");
          const wake = yield* Queue.take(wakes);
          assert.equal(wake.threadId, botThreadId);
          assert.equal(wake.dispatchMode.type, "queue_after_active");
          assert.equal(wake.notification?.source.kind, "monitor");
          assert.equal(wake.notification?.outcome, "updated");
          assert.include(
            wake.text,
            formatThreadLink({ environmentId: ENV_ID, threadId: stuckThreadId }, "Stuck migration"),
          );
          assert.notInclude(wake.text, approvalThreadId);
          assert.notInclude(wake.text, subagentParentThreadId);

          // Subsequent 5-minute tick must not alert again for the same stalled run.
          yield* TestClock.adjust("5 minutes");
          assert.equal(yield* Queue.size(wakes), 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "unlinks merged pull requests on Bot thread on startup and when PR link updates land",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-merged-pr-unlink-",
        });
        const botThreadId = ThreadId.make("thread:bot");
        const otherThreadId = ThreadId.make("thread:other");
        const projectId = ProjectId.make("project:app");

        const makeLink = (
          number: number,
          state: "open" | "closed" | "merged",
          options?: { readonly watched?: boolean; readonly dismissed?: boolean },
        ): ThreadPullRequestLink => ({
          host: TrimmedNonEmptyString.make("github.com"),
          repository: TrimmedNonEmptyString.make("acme/app"),
          number: PositiveInt.make(number),
          url: TrimmedNonEmptyString.make(`https://github.com/acme/app/pull/${number}`),
          source: options?.dismissed ? "stack-dismissed" : "agent",
          linkedAt: NOW_ISO,
          snapshot: {
            state,
            isDraft: false,
            title: TrimmedNonEmptyString.make(`PR ${number}`),
            headBranch: GitRefName.make(`feat/pr-${number}`),
            baseBranch: GitRefName.make("main"),
            updatedAt: NOW_ISO,
            mergedAt: state === "merged" ? NOW_ISO : null,
            closedAt: state === "closed" ? NOW_ISO : null,
            additions: NonNegativeInt.make(1),
            deletions: NonNegativeInt.make(0),
            changedFiles: NonNegativeInt.make(1),
            checksState: "passing",
            mergeability: "mergeable",
            reviewDecision: "approved",
            syncedAt: NOW_ISO,
          },
          stack: null,
          ...(options?.watched
            ? {
                watch: {
                  startedAt: NOW_ISO,
                  headSha: null,
                  failedChecks: [],
                  passed: false,
                  passedChecks: [],
                  remarksThrough: NOW_ISO,
                  remarkIds: [],
                  conflicting: false,
                  wakes: NonNegativeInt.make(0),
                },
              }
            : {}),
        });

        const botShell: OrchestrationV2ThreadShell = {
          ...makeThreadShell({ id: botThreadId, projectId, title: "Bot" }),
          pullRequests: [
            makeLink(201, "merged"),
            makeLink(202, "merged", { watched: true }),
            makeLink(203, "open"),
            makeLink(204, "closed"),
            makeLink(205, "merged", { dismissed: true }),
          ],
        };

        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const unlinks =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "thread.pull-request.unlink" }>
          >();

        const layer = BotSweeper.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              scratchRoot: Effect.succeedNone,
            }),
          ),
          Layer.provide(Layer.mock(BotService.BotService)({})),
          Layer.provide(
            ServerSettings.layerTest({
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: false,
            }),
          ),
          Layer.provide(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunHostWork: Effect.succeed(false),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(id === botThreadId ? botShell : null),
            }),
          ),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
          Layer.provide(Layer.mock(PullRequestWatchService.PullRequestWatchService)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(domainEvents),
              dispatch: (command) =>
                command.type === "thread.pull-request.unlink"
                  ? Queue.offer(unlinks, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const sweeper = yield* BotSweeper.BotSweeper;
          yield* sweeper.start();

          // Startup prune unlinks only the unwatched merged PR.
          const startupUnlink = yield* Queue.take(unlinks);
          assert.equal(startupUnlink.threadId, botThreadId);
          assert.equal(startupUnlink.number, 201);
          yield* TestClock.adjust(0);
          assert.equal(yield* Queue.size(unlinks), 0);

          // Merged PRs on non-bot threads must not be unlinked.
          yield* Queue.offer(domainEvents, {
            id: EventId.make("evt:other-merged"),
            type: "thread.pull-request-link-updated",
            threadId: otherThreadId,
            providerInstanceId: CODEX_INSTANCE_ID,
            occurredAt: NOW_UTC,
            payload: makeLink(206, "merged"),
          });
          // Watched merged PR on Bot thread waits until its watch ends.
          yield* Queue.offer(domainEvents, {
            id: EventId.make("evt:bot-watched-merged"),
            type: "thread.pull-request-link-updated",
            threadId: botThreadId,
            providerInstanceId: CODEX_INSTANCE_ID,
            occurredAt: NOW_UTC,
            payload: makeLink(202, "merged", { watched: true }),
          });
          yield* TestClock.adjust(0);
          assert.equal(yield* Queue.size(unlinks), 0);

          // Once the watch ends, the merged PR is unlinked immediately.
          yield* Queue.offer(domainEvents, {
            id: EventId.make("evt:bot-unwatched-merged"),
            type: "thread.pull-request-link-updated",
            threadId: botThreadId,
            providerInstanceId: CODEX_INSTANCE_ID,
            occurredAt: NOW_UTC,
            payload: makeLink(202, "merged"),
          });
          const liveUnlink = yield* Queue.take(unlinks);
          assert.equal(liveUnlink.threadId, botThreadId);
          assert.equal(liveUnlink.number, 202);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "holds a merged PR unlink while a monitor wake is queued, then unlinks when that run ends",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-merged-pr-busy-",
        });
        const botThreadId = ThreadId.make("thread:bot-busy");
        const projectId = ProjectId.make("project:app");
        const monitorMessageId = MessageId.make("message:bot-monitor");
        const monitorRun = { id: RunId.make("run:bot-monitor"), userMessageId: monitorMessageId };
        let monitorRunStatus: "running" | "completed" = "running";
        const botShell: OrchestrationV2ThreadShell = {
          ...makeThreadShell({ id: botThreadId, projectId, title: "Bot" }),
          pullRequests: [makePullRequestLink(301, "merged", { endedWatch: true })],
        };
        const monitorSource = {
          kind: "monitor" as const,
          pullRequest: {
            host: "github.com",
            repository: "acme/app",
            number: 301,
            watchStartedAt: NOW_ISO,
            headSha: null,
          },
        };
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const unlinks =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "thread.pull-request.unlink" }>
          >();
        const getThreadRecords = vi.fn(
          (
            _threadId: ThreadId,
            fields: ReadonlyArray<string>,
            _filter?: {
              readonly runStatuses?: ReadonlyArray<string>;
              readonly messageIds?: ReadonlyArray<MessageId>;
              readonly monitorNotificationsOnly?: boolean;
            },
          ) =>
            fields.includes("runs")
              ? Effect.succeed(
                  (monitorRunStatus === "running"
                    ? { runs: [{ ...monitorRun, status: monitorRunStatus }] }
                    : { runs: [] }) as never,
                )
              : Effect.succeed({
                  messages: [
                    {
                      id: monitorMessageId,
                      notification: {
                        source: monitorSource,
                        outcome: "updated",
                        summary: "Merged",
                      },
                    },
                  ],
                } as never),
        );

        const layer = BotSweeper.layer.pipe(
          Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              scratchRoot: Effect.succeedNone,
            }),
          ),
          Layer.provide(Layer.mock(BotService.BotService)({})),
          Layer.provide(
            ServerSettings.layerTest({
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: false,
            }),
          ),
          Layer.provide(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunHostWork: Effect.succeed(false),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) => Effect.succeed(id === botThreadId ? botShell : null),
              getThreadRecords,
            }),
          ),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
          Layer.provide(Layer.mock(PullRequestWatchService.PullRequestWatchService)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(domainEvents),
              dispatch: (command) =>
                command.type === "thread.pull-request.unlink"
                  ? Queue.offer(unlinks, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const sweeper = yield* BotSweeper.BotSweeper;
          yield* sweeper.start();
          yield* TestClock.adjust(0);
          // Only live runs and their monitor wakes are read, never the whole Bot projection.
          assert.equal(getThreadRecords.mock.calls.length, 2);
          assert.deepEqual(getThreadRecords.mock.calls[0]?.[1], ["runs"]);
          assert.deepEqual(getThreadRecords.mock.calls[0]?.[2], {
            runStatuses: ["preparing", "queued", "starting", "running", "waiting"],
          });
          assert.deepEqual(getThreadRecords.mock.calls[1]?.[1], ["messages"]);
          assert.deepEqual(getThreadRecords.mock.calls[1]?.[2], {
            messageIds: [monitorMessageId],
            monitorNotificationsOnly: true,
          });
          assert.equal(yield* Queue.size(unlinks), 0);

          // The run ends; the queued merged notice is delivered before the link goes away.
          monitorRunStatus = "completed";
          yield* Queue.offer(domainEvents, {
            id: EventId.make("evt:bot-monitor-finished"),
            type: "run.updated",
            threadId: botThreadId,
            providerInstanceId: CODEX_INSTANCE_ID,
            occurredAt: NOW_UTC,
            payload: { status: "completed" } as never,
          });
          const unlink = yield* Queue.take(unlinks);
          assert.equal(unlink.threadId, botThreadId);
          assert.equal(unlink.number, 301);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prunes merged PRs on the periodic sweep with global supervision off", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-merged-pr-periodic-",
      });
      const botThreadId = ThreadId.make("thread:bot-periodic");
      const projectId = ProjectId.make("project:app");
      const monitorMessageId = MessageId.make("message:bot-periodic-monitor");
      let monitorRunStatus: "running" | "completed" = "running";
      const botShell: OrchestrationV2ThreadShell = {
        ...makeThreadShell({ id: botThreadId, projectId, title: "Bot" }),
        pullRequests: [makePullRequestLink(401, "merged", { endedWatch: true })],
      };
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const unlinks =
        yield* Queue.unbounded<
          Extract<OrchestrationV2Command, { readonly type: "thread.pull-request.unlink" }>
        >();

      const layer = BotSweeper.layer.pipe(
        Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            scratchRoot: Effect.succeedNone,
          }),
        ),
        Layer.provide(Layer.mock(BotService.BotService)({})),
        Layer.provide(
          ServerSettings.layerTest({
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: false,
          }),
        ),
        Layer.provide(
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunHostWork: Effect.succeed(true),
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (id) => Effect.succeed(id === botThreadId ? botShell : null),
            getShellSnapshot: () => Effect.succeed({ threads: [] } as never),
            getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) =>
              fields.includes("runs")
                ? Effect.succeed(
                    (monitorRunStatus === "running"
                      ? {
                          runs: [
                            {
                              id: RunId.make("run:bot-periodic-monitor"),
                              status: monitorRunStatus,
                              userMessageId: monitorMessageId,
                            },
                          ],
                        }
                      : { runs: [] }) as never,
                  )
                : Effect.succeed({
                    messages: [
                      {
                        id: monitorMessageId,
                        notification: {
                          source: {
                            kind: "monitor",
                            pullRequest: {
                              host: "github.com",
                              repository: "acme/app",
                              number: 401,
                              watchStartedAt: NOW_ISO,
                              headSha: null,
                            },
                          },
                          outcome: "updated",
                          summary: "Merged",
                        },
                      },
                    ],
                  } as never),
          }),
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
        Layer.provide(Layer.mock(PullRequestWatchService.PullRequestWatchService)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(domainEvents),
            dispatch: (command) =>
              command.type === "thread.pull-request.unlink"
                ? Queue.offer(unlinks, command).pipe(
                    Effect.as({ sequence: 1, storedEvents: [] } as never),
                  )
                : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(ENV_ID),
          }),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const sweeper = yield* BotSweeper.BotSweeper;
        yield* sweeper.start();
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(unlinks), 0);

        // The wake ended between sweeps; the periodic prune still removes the merged link.
        monitorRunStatus = "completed";
        yield* TestClock.adjust("10 minutes");
        const unlink = yield* Queue.take(unlinks);
        assert.equal(unlink.threadId, botThreadId);
        assert.equal(unlink.number, 401);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "auto-refreshes an outdated AGENTS.md at startup using the Bot worktree even when flags did not change",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-charter-auto-" });
        const scratchRootDir = path.join(baseDir, "scratch");
        const customWorktree = path.join(baseDir, "custom-bot");
        const agentsPath = path.join(customWorktree, "AGENTS.md");
        yield* fileSystem.makeDirectory(customWorktree, { recursive: true });
        yield* fileSystem.writeFileString(agentsPath, "# legacy charter\n");
        const botThreadId = ThreadId.make("bot:charter-auto");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "Bot",
          botGlobalSupervision: true,
          botAutoRemediate: true,
          botCustomInstructions: "",
        };
        const writes = yield* Queue.unbounded<string>();
        const notifyingFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          writeFileString: (targetPath, content, options) =>
            fileSystem
              .writeFileString(targetPath, content, options)
              .pipe(
                Effect.tap(() =>
                  targetPath === agentsPath
                    ? Queue.offer(writes, content).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
        });
        const layer = makeBotSweeperTestLayer({
          baseDir,
          scratchRootDir,
          settings,
          fileSystemLayer: notifyingFsLayer,
          botShell: makeThreadShell({
            id: botThreadId,
            projectId: ProjectId.make("project:scratch"),
            title: "Bot",
            worktreePath: customWorktree,
          }),
        });
        yield* Effect.gen(function* () {
          const sweeper = yield* BotSweeper.BotSweeper;
          yield* sweeper.start();
          const written = yield* Queue.take(writes);
          const expected = buildBotAgentsMd({
            botName: settings.botName,
            globalSupervision: settings.botGlobalSupervision,
            autoRemediate: settings.botAutoRemediate,
            customInstructions: settings.botCustomInstructions,
          });
          assert.equal(written, expected);
          assert.equal(yield* fileSystem.readFileString(agentsPath), expected);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not rewrite an identical AGENTS.md and never creates a missing one at startup",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const runCase = (input: {
          readonly label: "identical" | "missing";
          readonly baseDir: string;
          readonly scratchRootDir: string;
          readonly botThreadId: ThreadId;
          readonly settings: ServerSettingsType;
          readonly agentsPath: string;
        }) =>
          Effect.gen(function* () {
            const writes = yield* Queue.unbounded<string>();
            const reads = yield* Queue.unbounded<string>();
            const spyFsLayer = Layer.succeed(FileSystem.FileSystem, {
              ...fileSystem,
              readFileString: (targetPath, options) =>
                fileSystem
                  .readFileString(targetPath, options)
                  .pipe(
                    Effect.ensuring(
                      targetPath === input.agentsPath
                        ? Queue.offer(reads, targetPath).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                  ),
              writeFileString: (targetPath, content, options) =>
                fileSystem
                  .writeFileString(targetPath, content, options)
                  .pipe(
                    Effect.tap(() =>
                      targetPath === input.agentsPath
                        ? Queue.offer(writes, content).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                  ),
            });
            const layer = makeBotSweeperTestLayer({
              baseDir: input.baseDir,
              scratchRootDir: input.scratchRootDir,
              settings: input.settings,
              fileSystemLayer: spyFsLayer,
              botShell: makeThreadShell({
                id: input.botThreadId,
                projectId: ProjectId.make("project:scratch"),
                title: "Bot",
                worktreePath: path.dirname(input.agentsPath),
              }),
            });
            yield* Effect.gen(function* () {
              const sweeper = yield* BotSweeper.BotSweeper;
              yield* sweeper.start();
              assert.equal(yield* Queue.take(reads), input.agentsPath);
              yield* TestClock.adjust(0);
              assert.equal(yield* Queue.size(writes), 0, input.label);
              assert.equal(
                yield* fileSystem.exists(input.agentsPath),
                input.label === "identical",
                input.label,
              );
            }).pipe(Effect.provide(layer));
          });

        const identicalBase = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-charter-same-",
        });
        const identicalWorktree = path.join(identicalBase, "custom-bot");
        const identicalAgents = path.join(identicalWorktree, "AGENTS.md");
        yield* fileSystem.makeDirectory(identicalWorktree, { recursive: true });
        const identicalBotThreadId = ThreadId.make("bot:charter-same");
        const identicalSettings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId: identicalBotThreadId,
          botName: "Bot",
          botGlobalSupervision: false,
          botAutoRemediate: false,
          botCustomInstructions: "Keep it short.",
        };
        yield* fileSystem.writeFileString(
          identicalAgents,
          buildBotAgentsMd({
            botName: identicalSettings.botName,
            globalSupervision: identicalSettings.botGlobalSupervision,
            autoRemediate: identicalSettings.botAutoRemediate,
            customInstructions: identicalSettings.botCustomInstructions,
          }),
        );
        yield* runCase({
          label: "identical",
          baseDir: identicalBase,
          scratchRootDir: path.join(identicalBase, "scratch"),
          botThreadId: identicalBotThreadId,
          settings: identicalSettings,
          agentsPath: identicalAgents,
        });

        const missingBase = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-charter-missing-",
        });
        const missingWorktree = path.join(missingBase, "custom-bot");
        yield* fileSystem.makeDirectory(missingWorktree, { recursive: true });
        const missingBotThreadId = ThreadId.make("bot:charter-missing");
        const missingSettings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId: missingBotThreadId,
        };
        yield* runCase({
          label: "missing",
          baseDir: missingBase,
          scratchRootDir: path.join(missingBase, "scratch"),
          botThreadId: missingBotThreadId,
          settings: missingSettings,
          agentsPath: path.join(missingWorktree, "AGENTS.md"),
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps the newest settings charter when startup sync races an immediate settings change",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-charter-race-",
        });
        const worktree = path.join(baseDir, "custom-bot");
        const agentsPath = path.join(worktree, "AGENTS.md");
        yield* fileSystem.makeDirectory(worktree, { recursive: true });
        yield* fileSystem.writeFileString(agentsPath, "# legacy charter\n");
        const botThreadId = ThreadId.make("bot:charter-race");
        const initialSettings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "Old",
          botGlobalSupervision: true,
          botAutoRemediate: true,
          botCustomInstructions: "Old instructions",
        };
        const nextSettings: ServerSettingsType = {
          ...initialSettings,
          botName: "New",
          botCustomInstructions: "New instructions",
        };
        const settingsChanges = yield* Queue.unbounded<ServerSettingsType>();
        const readEntered = yield* Deferred.make<void>();
        const allowRead = yield* Deferred.make<void>();
        const writes = yield* Queue.unbounded<string>();
        const gatedFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (targetPath, options) =>
            targetPath === agentsPath
              ? Deferred.succeed(readEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(allowRead)),
                  Effect.andThen(fileSystem.readFileString(targetPath, options)),
                )
              : fileSystem.readFileString(targetPath, options),
          writeFileString: (targetPath, content, options) =>
            fileSystem
              .writeFileString(targetPath, content, options)
              .pipe(
                Effect.tap(() =>
                  targetPath === agentsPath
                    ? Queue.offer(writes, content).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
        });
        const layer = makeBotSweeperTestLayer({
          baseDir,
          scratchRootDir: path.join(baseDir, "scratch"),
          settings: initialSettings,
          settingsChanges: Stream.fromQueue(settingsChanges),
          fileSystemLayer: gatedFsLayer,
          botShell: makeThreadShell({
            id: botThreadId,
            projectId: ProjectId.make("project:scratch"),
            title: "Bot",
            worktreePath: worktree,
          }),
        });
        const expected = buildBotAgentsMd({
          botName: nextSettings.botName,
          globalSupervision: nextSettings.botGlobalSupervision,
          autoRemediate: nextSettings.botAutoRemediate,
          customInstructions: nextSettings.botCustomInstructions,
        });

        yield* Effect.gen(function* () {
          const sweeper = yield* BotSweeper.BotSweeper;
          yield* sweeper.start();
          yield* Deferred.await(readEntered);
          yield* Queue.offer(settingsChanges, nextSettings);
          yield* TestClock.adjust(0);
          yield* Effect.yieldNow;
          yield* Deferred.succeed(allowRead, undefined);
          const written = yield* Queue.take(writes);
          assert.equal(written, expected);
          assert.equal(yield* fileSystem.readFileString(agentsPath), expected);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "documents light Router routing and supervision-lane gate escalation in the charter",
    () =>
      Effect.sync(() => {
        const charter = buildBotAgentsMd({
          botName: "Bot",
          globalSupervision: true,
          autoRemediate: true,
          customInstructions: "",
        });
        assert.include(charter, "Stay lightweight and responsive");
        assert.include(charter, "delegate_task");
        assert.include(charter, 'isolation: "shared"');
        assert.include(charter, 'isolation: "worktree"');
        assert.include(charter, "Router light-routing discipline");
        assert.include(charter, "supervision lane");
        assert.include(charter, "watch_pull_request");
        assert.include(charter, "t3_bot_lane_escalate");
        assert.include(charter, "milestone_ready");
        assert.include(charter, "blocker");
      }),
  );
});

describe("t3_bot_status MCP tool", () => {
  it.effect("returns prioritized supervised threads and truncated MEMORY.md snapshot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-status-" });
      const botDir = path.join(baseDir, "scratch", "bot");
      const memoryPath = path.join(botDir, "MEMORY.md");
      yield* fileSystem.makeDirectory(botDir, { recursive: true });
      const longMemory = `# Memory\n${"a".repeat(9_000)}`;
      yield* fileSystem.writeFileString(memoryPath, longMemory);

      const botThreadId = ThreadId.make("bot:status-1");
      const projectId = ProjectId.make("project:app");
      const approvalThreadId = ThreadId.make("thread:approval");
      const runningThreadId = ThreadId.make("thread:running");
      const failedThreadId = ThreadId.make("thread:failed");
      const prThreadId = ThreadId.make("thread:pr-watch");
      const excludedThreadId = ThreadId.make("thread:excluded");
      const subagentThreadId = ThreadId.make("thread:subagent");

      const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "哈基米",
          worktreePath: botDir,
        }),
        makeThreadShell({
          id: prThreadId,
          projectId,
          title: "Watching PR",
          status: "completed",
          branch: "feat/pr-watch",
          pullRequests: [
            {
              host: TrimmedNonEmptyString.make("github.com"),
              repository: TrimmedNonEmptyString.make("acme/app"),
              number: PositiveInt.make(42),
              url: TrimmedNonEmptyString.make("https://github.com/acme/app/pull/42"),
              source: "agent",
              linkedAt: NOW_ISO,
              snapshot: null,
              stack: null,
              watch: {
                startedAt: NOW_ISO,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: NOW_ISO,
                remarkIds: [],
                conflicting: false,
                wakes: NonNegativeInt.make(0),
              },
            },
          ],
        }),
        makeThreadShell({
          id: failedThreadId,
          projectId,
          title: "Failed build",
          status: "failed",
        }),
        makeThreadShell({
          id: runningThreadId,
          projectId,
          title: "Active refactor",
          status: "running",
        }),
        makeThreadShell({
          id: botLaneThreadIdFor(runningThreadId),
          projectId,
          title: "Lane: Active refactor",
          status: "running",
        }),
        makeThreadShell({
          id: approvalThreadId,
          projectId,
          title: "Awaiting command approval",
          status: "running",
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req:1"),
            kind: "command",
            createdAt: NOW_UTC,
          },
        }),
        makeThreadShell({ id: excludedThreadId, projectId, title: "Muted thread" }),
        makeThreadShell({
          id: subagentThreadId,
          projectId,
          title: "Hidden scout",
          relationshipToParent: "subagent",
        }),
      ];

      const scope: McpInvocationScope = {
        environmentId: ENV_ID,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        requestNamespace: "bot-status-test",
        thread: {
          threadId: botThreadId,
          providerSessionId: "sess:bot",
          providerInstanceId: CODEX_INSTANCE_ID,
        },
        client: undefined,
      };
      const mcpClient = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "bot-test", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "bot-test", version: "1" },
        },
        getClient: Effect.die("unused"),
      });

      const deliveryBlocker = makeDeliveryWorkItem({ threadId: runningThreadId });
      const todoItem = makeTodoWorkItem({ id: "todo-status" });
      const layer = McpHttpServer.layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(
          Layer.mock(WorkItems.WorkItemService)({
            listActiveFull: () => Effect.succeed([deliveryBlocker, todoItem]),
          }),
        ),
        Layer.provide(
          ServerSettings.layerTest({
            botEnabled: true,
            botName: "哈基米",
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
            botExcludedThreadIds: [excludedThreadId],
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 1,
                threads: shells,
                archivedThreads: [],
              }),
          }),
        ),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const result = yield* server
          .callTool({ name: "t3_bot_status", arguments: {} })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );

        assert.notEqual(result.isError, true);
        const content = result.content[0];
        assert.equal(content?.type, "text");
        const parsed = JSON.parse(content?.type === "text" ? content.text : "{}") as {
          readonly enabled: boolean;
          readonly botName: string;
          readonly botThreadId: string | null;
          readonly globalSupervision: boolean;
          readonly autoRemediate: boolean;
          readonly excludedThreadIds: ReadonlyArray<string>;
          readonly supervisedThreads: ReadonlyArray<{
            readonly threadId: string;
            readonly hasPendingApprovals: boolean;
            readonly hasPendingUserInput: boolean;
            readonly watchedPullRequests: ReadonlyArray<{
              readonly repository: string;
              readonly number: number;
              readonly url: string;
            }>;
          }>;
          readonly memory: {
            readonly path: string;
            readonly exists: boolean;
            readonly content: string | null;
          };
          readonly deliveryBlockers?: ReadonlyArray<{
            readonly workItemId: string;
            readonly provider: string;
            readonly reason: string;
            readonly changedServices: number;
          }>;
          readonly todos?: ReadonlyArray<{
            readonly workItemId: string;
            readonly status: string;
          }>;
        };

        assert.isTrue(parsed.enabled);
        assert.equal(parsed.botName, "哈基米");
        assert.equal(parsed.botThreadId, botThreadId);
        assert.isTrue(parsed.globalSupervision);
        assert.isTrue(parsed.autoRemediate);
        assert.deepEqual(parsed.excludedThreadIds, [excludedThreadId]);
        assert.deepEqual(
          parsed.supervisedThreads.map((entry) => entry.threadId),
          [approvalThreadId, runningThreadId, failedThreadId, prThreadId],
        );
        assert.isTrue(parsed.supervisedThreads[0]?.hasPendingApprovals);
        assert.isFalse(parsed.supervisedThreads[0]?.hasPendingUserInput);
        assert.deepEqual(parsed.supervisedThreads[3]?.watchedPullRequests, [
          {
            repository: "acme/app",
            number: 42,
            url: "https://github.com/acme/app/pull/42",
          },
        ]);
        assert.equal(parsed.memory.path, memoryPath);
        assert.isTrue(parsed.memory.exists);
        assert.isTrue(parsed.memory.content?.startsWith("# Memory\n"));
        assert.isTrue(parsed.memory.content?.endsWith("\n...(truncated)"));
        assert.equal(parsed.memory.content?.length, 4_096 + "\n...(truncated)".length);
        assert.deepEqual(
          parsed.deliveryBlockers?.map((blocker) => [
            blocker.workItemId,
            blocker.provider,
            blocker.reason,
          ]),
          [["item", "github", "needs_confirmation"]],
        );
        assert.equal(parsed.deliveryBlockers?.[0]?.changedServices, 0);
        assert.deepEqual(
          parsed.todos?.map((todo) => [todo.workItemId, todo.status]),
          [["todo-status", "todo"]],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("caps supervised threads and slims watchdog and router overview snapshots", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-status-slim-" });
      const botDir = path.join(baseDir, "scratch", "bot");
      yield* fileSystem.makeDirectory(botDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(botDir, "MEMORY.md"),
        `# Memory\n${"a".repeat(5_000)}`,
      );
      const botThreadId = ThreadId.make("bot:status-slim");
      const projectId = ProjectId.make("project:app");
      const shells = [
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Bot",
          worktreePath: botDir,
        }),
        ...Array.from({ length: 25 }, (_, index) =>
          makeThreadShell({
            id: ThreadId.make(`thread:slim-${index}`),
            projectId,
            title: `Slim thread ${index}`,
            status: "running",
            updatedAt: DateTime.makeUnsafe(
              `2026-08-20T00:00:${String(index).padStart(2, "0")}.000Z`,
            ),
          }),
        ),
      ];
      const makeTarget = (
        threadId: ThreadId,
        patch: {
          readonly title?: string;
          readonly targetKind?: string;
          readonly healthStatus?: string;
          readonly circuitState?: "open" | "closed";
          readonly mutedUntil?: typeof NOW_ISO | null;
        } = {},
      ) => ({
        threadId,
        title: patch.title ?? `Target ${String(threadId)}`,
        targetKind: patch.targetKind ?? "supervised_thread",
        healthStatus: patch.healthStatus ?? "healthy",
        circuitState: patch.circuitState ?? "closed",
        faultKind: null,
        recoveryCount: NonNegativeInt.make(0),
        maxRecoveryAttempts: PositiveInt.make(3),
        lastErrorFingerprint: null,
        lastErrorSummary: null,
        nextRetryAt: null,
        mutedUntil: patch.mutedUntil ?? null,
        lastCheckedAt: null,
        lastRecoveredAt: null,
        lanePath: null,
        confirmationReason: null,
      });
      const mutedTargetId = ThreadId.make("target:muted");
      const degradedTargetId = ThreadId.make("target:degraded");
      const openTargetId = ThreadId.make("target:open");
      const watchdogSnapshot = {
        enabled: true,
        tier1IntervalSeconds: PositiveInt.make(45),
        botTarget: makeTarget(botThreadId, { title: "Bot", targetKind: "bot_router" }),
        targets: [
          makeTarget(ThreadId.make("target:healthy")),
          makeTarget(mutedTargetId, { healthStatus: "muted", mutedUntil: NOW_ISO }),
          makeTarget(degradedTargetId, { healthStatus: "degraded" }),
          makeTarget(openTargetId, { circuitState: "open" }),
        ],
        logs: Array.from({ length: 15 }, (_, index) => ({
          id: `log-${index}`,
          at: NOW_ISO,
          threadId: null,
          targetKind: "supervised_thread",
          action: "probe",
          faultKind: null,
          fingerprint: null,
          message: `log ${index}`,
        })),
        updatedAt: NOW_ISO,
        tier2Enabled: false,
      };
      const watchdogServiceLayer = Layer.succeed(
        BotWatchdogService.BotWatchdogService,
        BotWatchdogService.BotWatchdogService.of({
          start: () => Effect.void,
          probeOnce: () => Effect.void,
          handleThreadMilestone: () => Effect.void,
          getSnapshot: () => Effect.succeed(watchdogSnapshot as never),
          performAction: () => Effect.die("unused"),
          isCircuitOpen: () => Effect.succeed(false),
          isMuted: () => Effect.succeed(false),
        }),
      );
      const makeLaneSummary = (
        targetThreadId: string,
        patch: { readonly laneExists?: boolean; readonly laneStatus?: "failed" | null },
      ) => ({
        targetThreadId: ThreadId.make(targetThreadId),
        laneThreadId: botLaneThreadIdFor(ThreadId.make(targetThreadId)),
        targetTitle: targetThreadId,
        laneStatus: patch.laneStatus ?? "running",
        laneExists: patch.laneExists ?? false,
        bypassedEventCount: NonNegativeInt.make(0),
        escalatedEventCount: NonNegativeInt.make(0),
        lastEventAt: null,
        lastEventSummary: null,
        lanePath: null,
      });
      const makeInboxItem = (id: string, kind: string) => ({
        id,
        kind,
        targetThreadId: null,
        targetTitle: "Target",
        laneThreadId: null,
        summary: "Summary",
        detail: null,
        requestId: null,
        createdAt: NOW_ISO,
        resolvedAt: null,
      });
      const routerOverview = {
        enabled: true,
        botThreadId,
        routerContextTokens: null,
        routerContextWindowTokens: null,
        totalBypassedEventCount: NonNegativeInt.make(0),
        totalEscalatedEventCount: NonNegativeInt.make(0),
        inboxItems: [
          makeInboxItem("inbox:delivery", "delivery_attention"),
          makeInboxItem("inbox:milestone", "milestone_ready"),
        ],
        lanes: [
          makeLaneSummary("target:lane-exists", { laneExists: true }),
          makeLaneSummary("target:failed", { laneStatus: "failed" }),
          makeLaneSummary("target:healthy-no-lane", { laneExists: false, laneStatus: null }),
        ],
        updatedAt: NOW_ISO,
      } as unknown as BotRouterOverviewSnapshot;
      const laneServiceLayer = makeLaneMock({
        bypassRef: yield* Ref.make(0),
        dispatchesRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]),
        escalationsRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]),
        resolvedRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]),
        botThreadId,
        routerOverview,
      });
      const layer = Layer.mergeAll(
        ServerConfig.layerTest(baseDir, baseDir),
        ServerSettings.layerTest({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        }),
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: shells,
              archivedThreads: [],
            }),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
        watchdogServiceLayer,
        laneServiceLayer,
      );
      const status = yield* readBotStatus({ environmentId: ENV_ID, client: undefined }).pipe(
        Effect.provide(Layer.merge(layer, NodeServices.layer)),
      );
      assert.lengthOf(status.supervisedThreads, 20);
      assert.isTrue(status.memory.content?.endsWith("\n...(truncated)"));
      assert.equal(status.memory.content?.length, 4_096 + "\n...(truncated)".length);
      assert.equal(status.watchdog?.botTarget?.threadId, botThreadId);
      assert.deepEqual(
        status.watchdog?.targets.map((target) => target.threadId),
        [mutedTargetId, degradedTargetId, openTargetId],
      );
      assert.lengthOf(status.watchdog?.logs ?? [], 10);
      assert.equal(status.watchdog?.logs[0]?.id, "log-5");
      assert.deepEqual(
        status.routerOverview?.inboxItems.map((item) => item.kind),
        ["milestone_ready"],
      );
      assert.deepEqual(
        status.routerOverview?.lanes.map((lane) => lane.targetThreadId),
        [ThreadId.make("target:lane-exists"), ThreadId.make("target:failed")],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("resolveBotModelSelection", () => {
  const projectId = ProjectId.make("project:model");
  const codex = makeProvider(CODEX_INSTANCE_ID, "gpt-5.4");
  const claude = makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6");
  const codexSelection = { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" };
  const claudeSelection = { instanceId: CLAUDE_INSTANCE_ID, model: "claude-sonnet-4-6" };

  it("prefers a ready preferredSelection over the configured bot model and defaults", () => {
    assert.deepEqual(
      BotService.resolveBotModelSelection({
        settings: { ...DEFAULT_SERVER_SETTINGS, botModelSelection: codexSelection },
        providers: [codex, claude],
        projectId,
        now: DateTime.toEpochMillis(NOW_UTC),
        preferredSelection: claudeSelection,
      }),
      claudeSelection,
    );
    assert.deepEqual(
      BotService.resolveBotModelSelection({
        settings: { ...DEFAULT_SERVER_SETTINGS, botModelSelection: null },
        providers: [codex, claude],
        projectId,
        now: DateTime.toEpochMillis(NOW_UTC),
        preferredSelection: claudeSelection,
      }),
      claudeSelection,
    );
  });

  it("falls back when the preferredSelection is not ready or disabled for the project", () => {
    const settings: ServerSettingsType = {
      ...DEFAULT_SERVER_SETTINGS,
      botModelSelection: codexSelection,
    };
    assert.deepEqual(
      BotService.resolveBotModelSelection({
        settings,
        providers: [codex, { ...claude, status: "error" }],
        projectId,
        now: DateTime.toEpochMillis(NOW_UTC),
        preferredSelection: claudeSelection,
      }),
      codexSelection,
    );
    assert.deepEqual(
      BotService.resolveBotModelSelection({
        settings: {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [CLAUDE_INSTANCE_ID]: { enabled: false } },
            },
          },
        },
        providers: [codex, claude],
        projectId,
        now: DateTime.toEpochMillis(NOW_UTC),
        preferredSelection: claudeSelection,
      }),
      codexSelection,
    );
  });
});

const WATCHDOG_NOW = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");
const WATCHDOG_NOW_MS = DateTime.toEpochMillis(WATCHDOG_NOW);

interface WatchdogThreadRecords {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
}

function makeWatchdogRecords(
  shell: OrchestrationV2ThreadShell,
  overrides: Partial<Omit<WatchdogThreadRecords, "thread">> = {},
): WatchdogThreadRecords {
  return {
    thread: shell as unknown as OrchestrationV2AppThread,
    runs: overrides.runs ?? [],
    messages: overrides.messages ?? [],
    turnItems: overrides.turnItems ?? [],
    subagents: overrides.subagents ?? [],
    providerTurns: overrides.providerTurns ?? [],
    runtimeRequests: overrides.runtimeRequests ?? [],
  };
}

function makeWatchdogProviderTurn(input: {
  readonly id: string;
  readonly attemptId: RunAttemptId | null;
  readonly ordinal?: number;
}): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(input.id),
    providerThreadId: ProviderThreadId.make("provider-thread:watchdog"),
    nodeId: NodeId.make("node:watchdog"),
    runAttemptId: input.attemptId,
    nativeTurnRef: null,
    ordinal: input.ordinal ?? 1,
    status: "interrupted",
    startedAt: WATCHDOG_NOW,
    completedAt: null,
  } as unknown as OrchestrationV2ProviderTurn;
}

function makeNotResumableRuntimeRequest(input: {
  readonly id: string;
  readonly providerTurnId: ProviderTurnId;
}): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(input.id),
    nodeId: NodeId.make("node:watchdog"),
    providerTurnId: input.providerTurnId,
    nativeRequestRef: null,
    kind: "permission",
    status: "cancelled",
    responseCapability: { type: "not_resumable", reason: "session ended" },
    createdAt: WATCHDOG_NOW,
    resolvedAt: WATCHDOG_NOW,
  } as unknown as OrchestrationV2RuntimeRequest;
}

function makeSettledMilestone(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly outcome: "completed" | "failed" | "interrupted" | "cancelled";
}): MilestoneEvent {
  return {
    id: MilestoneId.make(`milestone:${input.threadId}:${input.runId}:${input.outcome}`),
    occurredAt: IsoDateTime.make(DateTime.formatIso(WATCHDOG_NOW)),
    projectId: input.projectId,
    threadId: input.threadId,
    parentThreadId: null,
    actor: { type: "system" },
    isSubagentChild: false,
    type: "thread.run_settled",
    runId: input.runId,
    outcome: input.outcome,
  } as MilestoneEvent;
}

function makeWatchdogTestLayer(input: {
  readonly baseDir: string;
  readonly settings: ServerSettingsType;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly recordsByThread?: ReadonlyMap<ThreadId, WatchdogThreadRecords> | undefined;
  readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent> | undefined;
  readonly ensureCounter?: { value: number } | undefined;
  /** Mutable so a test can simulate a transient snapshot read failure. */
  readonly shellSnapshotState?: { value: unknown } | undefined;
  readonly shellSnapshotCounter?: { value: number } | undefined;
  readonly shellReadCounter?: { value: number } | undefined;
  readonly shellSnapshotOptions?:
    | Array<ProjectionStore.ShellSnapshotOptions | undefined>
    | undefined;
  readonly threadShellReads?: Array<ThreadId> | undefined;
  readonly failThreadShellRead?: { value: boolean } | undefined;
  /** Per-thread count of `getThreadRecords` reads, so cheap Tier-2 short-circuits are observable. */
  readonly recordsReadCounts?: Map<ThreadId, number> | undefined;
  readonly laneServiceLayer?:
    | Layer.Layer<BotSupervisionLaneService.BotSupervisionLaneService>
    | undefined;
  readonly semanticInspectorLayer?:
    | Layer.Layer<BotSemanticInspector.BotSemanticInspector>
    | undefined;
}) {
  const commands: Array<OrchestrationV2Command> = [];
  const shells = new Map(input.shells.map((shell) => [shell.id, shell]));
  const recordsByThread = input.recordsByThread ?? new Map<ThreadId, WatchdogThreadRecords>();
  const scratchRoot = `${input.baseDir}/scratch`;
  const layer = BotWatchdogService.layer.pipe(
    Layer.provide(BotLaneStateStore.layer),
    Layer.provide(ServerConfig.ServerConfig.layerTest(input.baseDir, input.baseDir)),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        scratchRoot: Effect.succeedSome(scratchRoot),
      }),
    ),
    // provideMerge so a test can change Bot thread settings through the same service instance.
    Layer.provideMerge(ServerSettings.layerTest(input.settings)),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: (threadId) => {
          if (input.shellReadCounter !== undefined) input.shellReadCounter.value += 1;
          input.threadShellReads?.push(threadId);
          if (input.failThreadShellRead?.value === true) {
            return Effect.fail(new Error("transient shell read error") as never);
          }
          return Effect.succeed(shells.get(threadId) ?? null);
        },
        getShellSnapshot: (options?: ProjectionStore.ShellSnapshotOptions) => {
          input.shellSnapshotOptions?.push(options);
          if (options?.threadIds !== undefined) {
            if (input.shellReadCounter !== undefined) input.shellReadCounter.value += 1;
            if (input.failThreadShellRead?.value === true) {
              return Effect.fail(new Error("transient shell read error") as never);
            }
            const requestedIds = new Set(options.threadIds);
            const matching = [...shells.values()].filter(
              (shell) => requestedIds.has(shell.id) && shell.deletedAt === null,
            );
            return Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: matching.filter((shell) => shell.archivedAt === null),
              archivedThreads: matching.filter((shell) => shell.archivedAt !== null),
            });
          }
          if (input.shellSnapshotCounter !== undefined) input.shellSnapshotCounter.value += 1;
          if (input.shellSnapshotState !== undefined) {
            const snapshot = input.shellSnapshotState.value;
            return Effect.succeed(snapshot as never);
          }
          const matching = [...shells.values()].filter((shell) => {
            if (shell.deletedAt !== null) return false;
            if (options?.location === "active" && shell.archivedAt !== null) return false;
            if (options?.location === "archive" && shell.archivedAt === null) return false;
            if (
              options?.listedOnly === true &&
              (shell.lineage.relationshipToParent === "subagent" || shell.lineage.sideChat === true)
            ) {
              return false;
            }
            return true;
          });
          return Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 1,
            threads: matching,
            archivedThreads: [],
          });
        },
        getThreadRecords: (threadId, _fields, filter) => {
          if (input.recordsReadCounts !== undefined) {
            input.recordsReadCounts.set(threadId, (input.recordsReadCounts.get(threadId) ?? 0) + 1);
          }
          const records =
            recordsByThread.get(threadId) ??
            (() => {
              const shell = shells.get(threadId);
              return shell === undefined ? null : makeWatchdogRecords(shell);
            })();
          if (records === null) return Effect.succeed(null as never);
          const subagentRunIds = (filter as { subagentRunIds?: ReadonlyArray<RunId> } | undefined)
            ?.subagentRunIds;
          if (subagentRunIds === undefined) return Effect.succeed(records as never);
          // Mirror the projection's run filter so history from earlier runs cannot leak in.
          return Effect.succeed({
            ...records,
            subagents: records.subagents.filter(
              (subagent) => subagent.runId !== null && subagentRunIds.includes(subagent.runId),
            ),
          } as never);
        },
        getThread: (threadId) =>
          Effect.succeed((recordsByThread.get(threadId)?.thread ?? shells.get(threadId)) as never),
        getMessagesById: () => Effect.succeed(new Map()),
      }),
    ),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: input.domainEvents ?? Stream.empty,
        dispatch: (command) => {
          commands.push(command as OrchestrationV2Command);
          return Effect.succeed({ sequence: 1, storedEvents: [] } as never);
        },
      }),
    ),
    Layer.provide(
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunHostWork: Effect.succeed(false),
      }),
    ),
    Layer.provide(
      Layer.mock(BotService.BotService)({
        ensure: () => {
          if (input.ensureCounter !== undefined) input.ensureCounter.value += 1;
          return Effect.succeed({
            projectId: ProjectId.make("project:bot-watchdog"),
            threadId: input.settings.botThreadId ?? ThreadId.make("bot:ensured"),
            created: true,
          });
        },
      }),
    ),
    Layer.provide(input.laneServiceLayer ?? Layer.empty),
    Layer.provide(input.semanticInspectorLayer ?? Layer.empty),
    Layer.provide(NodeCrypto.layer),
  );
  return { layer, commands, shells };
}

function makeLaneStateStoreLayer(input: {
  readonly baseDir: string;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly recordsByThread: ReadonlyMap<ThreadId, WatchdogThreadRecords>;
}) {
  const shells = new Map(input.shells.map((shell) => [shell.id, shell]));
  return BotLaneStateStore.layer.pipe(
    Layer.provide(ServerConfig.ServerConfig.layerTest(input.baseDir, input.baseDir)),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        scratchRoot: Effect.succeedSome(`${input.baseDir}/scratch`),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
        getThreadRecords: (threadId) =>
          Effect.succeed((input.recordsByThread.get(threadId) ?? null) as never),
      }),
    ),
    Layer.provide(NodeCrypto.layer),
  );
}

describe("BotWatchdogService", () => {
  it.effect(
    "keeps one recovery episode across runs, backs off 30s/2m/5m, and opens the circuit only after the third resume",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-watchdog-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:watchdog");
        const projectId = ProjectId.make("project:watchdog");
        const orphanId = ThreadId.make("thread:orphan");
        const run1 = RunId.make("run:orphan-1");
        const run2 = RunId.make("run:orphan-2");
        const run3 = RunId.make("run:orphan-3");
        const run4 = RunId.make("run:orphan-4");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const orphanShell = makeThreadShell({
          id: orphanId,
          projectId,
          title: "Restart orphan",
          status: "interrupted",
          latestRunId: run1,
          updatedAt: WATCHDOG_NOW,
        });
        const runs: Array<OrchestrationV2Run> = [];
        const addRun = (id: RunId, ordinal: number, parent: RunId | null): void => {
          runs.push({
            id,
            threadId: orphanId,
            ordinal,
            providerInstanceId: CODEX_INSTANCE_ID,
            modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
            providerThreadId: null,
            userMessageId: MessageId.make(`message:${id}`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "interrupted",
            requestedAt: WATCHDOG_NOW,
            startedAt: WATCHDOG_NOW,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
            ...(parent === null ? {} : { manualContinuationOfRunId: parent }),
          } as unknown as OrchestrationV2Run);
        };
        addRun(run1, 1, null);
        const records = makeWatchdogRecords(orphanShell, { runs });
        const harness = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [botShell, orphanShell],
          recordsByThread: new Map([[orphanId, records]]),
        });
        const resumes = () =>
          harness.commands.filter(
            (command) =>
              command.type === "message.dispatch" &&
              command.manualContinuationOfRunId !== undefined,
          );
        const interrupt = (runId: RunId): void => {
          Object.assign(orphanShell, {
            status: "interrupted",
            latestRunId: runId,
            updatedAt: WATCHDOG_NOW,
          });
        };
        const progress = (runId: RunId): void => {
          Object.assign(orphanShell, {
            status: "running",
            activityRunStatus: "running",
            latestRunId: runId,
            updatedAt: WATCHDOG_NOW,
          });
        };

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          yield* watchdog.probeOnce();
          assert.lengthOf(resumes(), 0);

          yield* TestClock.adjust("29 seconds");
          yield* watchdog.probeOnce();
          assert.lengthOf(resumes(), 0);

          yield* TestClock.adjust("1 second");
          yield* watchdog.probeOnce();
          assert.lengthOf(resumes(), 1);
          const first = resumes()[0]!;
          assert.equal(first.type, "message.dispatch");
          if (first.type === "message.dispatch") {
            assert.equal(first.manualContinuationOfRunId, run1);
            assert.include(first.text, "<lane_state_anchor>");
            assert.include(first.text, "Before repeating any action with side effects");
            assert.equal(
              first.commandId,
              "server:bot-watchdog-resume:thread:orphan:run:orphan-1:1",
            );
          }

          // One successful resume per run: a second probe at the same run dispatches nothing.
          yield* TestClock.adjust("2 minutes");
          yield* watchdog.probeOnce();
          assert.lengthOf(resumes(), 1);

          // run-2 makes progress, then gets interrupted: the episode continues at the 2m step.
          addRun(run2, 2, run1);
          progress(run2);
          yield* watchdog.probeOnce();
          interrupt(run2);
          yield* watchdog.probeOnce();
          yield* TestClock.adjust("2 minutes");
          yield* watchdog.probeOnce();
          assert.lengthOf(resumes(), 2);
          const second = resumes()[1]!;
          if (second.type === "message.dispatch") {
            assert.equal(second.manualContinuationOfRunId, run2);
            assert.equal(
              second.commandId,
              "server:bot-watchdog-resume:thread:orphan:run:orphan-2:2",
            );
          }

          addRun(run3, 3, run2);
          progress(run3);
          yield* watchdog.probeOnce();
          interrupt(run3);
          yield* watchdog.probeOnce();
          yield* TestClock.adjust("5 minutes");
          yield* watchdog.probeOnce();
          assert.lengthOf(resumes(), 3);
          const third = resumes()[2]!;
          if (third.type === "message.dispatch") {
            assert.equal(third.manualContinuationOfRunId, run3);
            assert.equal(
              third.commandId,
              "server:bot-watchdog-resume:thread:orphan:run:orphan-3:3",
            );
          }

          // Dispatching the third resume is not yet a circuit: it still gets to run.
          // A probe that lands before the continuation starts sees the same run again; it must not
          // count the just-dispatched resume as a fourth attempt and open the circuit early.
          yield* watchdog.probeOnce();
          let target = (yield* watchdog.getSnapshot()).targets.find(
            (entry) => entry.threadId === orphanId,
          );
          assert.equal(target?.recoveryCount, 3);
          assert.equal(target?.circuitState, "closed");

          // Only the next interrupted run opens the circuit, and no fourth resume is dispatched.
          addRun(run4, 4, run3);
          interrupt(run4);
          yield* watchdog.probeOnce();
          assert.lengthOf(resumes(), 3);
          target = (yield* watchdog.getSnapshot()).targets.find(
            (entry) => entry.threadId === orphanId,
          );
          assert.equal(target?.circuitState, "open");

          yield* TestClock.adjust("10 minutes");
          yield* watchdog.probeOnce();
          assert.lengthOf(resumes(), 3);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never auto-resumes a run the user stopped", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-watchdog-stop-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:stop");
      const projectId = ProjectId.make("project:stop");
      const stoppedId = ThreadId.make("thread:stopped");
      const requestedId = ThreadId.make("thread:stop-requested");
      const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
      const stoppedShell = makeThreadShell({
        id: stoppedId,
        projectId,
        title: "Stopped by user",
        status: "interrupted",
        latestRunId: RunId.make("run:stopped"),
        latestRunStopRequested: true,
        updatedAt: WATCHDOG_NOW,
      });
      const requestedShell = makeThreadShell({
        id: requestedId,
        projectId,
        title: "Stop requested",
        status: "interrupted",
        latestRunId: RunId.make("run:requested"),
        updatedAt: WATCHDOG_NOW,
      });
      const harness = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: true,
        },
        shells: [botShell, stoppedShell, requestedShell],
        recordsByThread: new Map([
          [
            requestedId,
            makeWatchdogRecords(requestedShell, {
              turnItems: [
                {
                  kind: "run_interrupt_request",
                  id: "item:stop",
                  threadId: requestedId,
                  runId: RunId.make("run:requested"),
                  type: "run_interrupt_request",
                  status: "completed",
                  message: "Stopping",
                } as unknown as OrchestrationV2TurnItem,
              ],
            }),
          ],
        ]),
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        yield* TestClock.adjust("10 minutes");
        yield* watchdog.probeOnce();
        assert.lengthOf(harness.commands, 0);
        const snapshot = yield* watchdog.getSnapshot();
        assert.equal(
          snapshot.targets.find((entry) => entry.threadId === stoppedId)?.healthStatus,
          "degraded",
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "withholds auto-resume at a high-risk boundary and requires force for manual recovery",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-watchdog-risk-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:risk");
        const projectId = ProjectId.make("project:risk");
        const orphanId = ThreadId.make("thread:risky");
        const runId = RunId.make("run:risky");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const orphanShell = makeThreadShell({
          id: orphanId,
          projectId,
          title: "Destructive command",
          status: "interrupted",
          latestRunId: runId,
          updatedAt: WATCHDOG_NOW,
        });
        const harness = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [botShell, orphanShell],
          recordsByThread: new Map([
            [
              orphanId,
              makeWatchdogRecords(orphanShell, {
                turnItems: [
                  {
                    id: "item:push",
                    threadId: orphanId,
                    runId,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    type: "command_execution",
                    status: "completed",
                    title: null,
                    startedAt: null,
                    completedAt: null,
                    updatedAt: WATCHDOG_NOW,
                    input: "git push --force origin main",
                  } as unknown as OrchestrationV2TurnItem,
                ],
              }),
            ],
          ]),
        });
        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          yield* watchdog.probeOnce();
          yield* TestClock.adjust("10 minutes");
          yield* watchdog.probeOnce();

          // One alert to the Bot, no resume to the risky thread.
          assert.lengthOf(harness.commands, 1);
          assert.equal(harness.commands[0]?.type, "message.dispatch");
          if (harness.commands[0]?.type === "message.dispatch") {
            assert.equal(harness.commands[0].threadId, botThreadId);
          }
          const snapshot = yield* watchdog.getSnapshot();
          const target = snapshot.targets.find((entry) => entry.threadId === orphanId);
          assert.equal(target?.healthStatus, "awaiting_confirmation");
          assert.include(target?.confirmationReason ?? "", "git push --force");

          const withoutForce = yield* watchdog
            .performAction({ threadId: orphanId, action: "recover_now" })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(withoutForce));
          if (Result.isFailure(withoutForce)) {
            assert.equal(withoutForce.failure._tag, "BotWatchdogError");
            if (withoutForce.failure._tag === "BotWatchdogError") {
              assert.equal(withoutForce.failure.reason, "confirmation_required");
            }
          }

          const forced = yield* watchdog.performAction({
            threadId: orphanId,
            action: "recover_now",
            force: true,
          });
          assert.isTrue(forced.ok);
          assert.lengthOf(harness.commands, 2);
          if (harness.commands[1]?.type === "message.dispatch") {
            assert.equal(harness.commands[1].manualContinuationOfRunId, runId);
          }
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resumes past a not_resumable runtime request that belongs to an earlier run", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-watchdog-stale-request-",
      });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:stale-request");
      const projectId = ProjectId.make("project:stale-request");
      const orphanId = ThreadId.make("thread:stale-request");
      const currentRunId = RunId.make("run:stale-request-current");
      const currentAttemptId = RunAttemptId.make("attempt:current");
      const oldAttemptId = RunAttemptId.make("attempt:old");
      const currentTurn = makeWatchdogProviderTurn({
        id: "turn:current",
        attemptId: currentAttemptId,
      });
      const oldTurn = makeWatchdogProviderTurn({ id: "turn:old", attemptId: oldAttemptId });
      const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
      const orphanShell = makeThreadShell({
        id: orphanId,
        projectId,
        title: "Stale runtime request",
        status: "interrupted",
        latestRunId: currentRunId,
      });
      const harness = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: true,
        },
        shells: [botShell, orphanShell],
        recordsByThread: new Map([
          [
            orphanId,
            makeWatchdogRecords(orphanShell, {
              runs: [
                {
                  id: currentRunId,
                  threadId: orphanId,
                  ordinal: 2,
                  providerInstanceId: CODEX_INSTANCE_ID,
                  modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
                  providerThreadId: null,
                  userMessageId: MessageId.make("message:current"),
                  activeAttemptId: currentAttemptId,
                  status: "interrupted",
                } as unknown as OrchestrationV2Run,
              ],
              providerTurns: [oldTurn, currentTurn],
              runtimeRequests: [
                makeNotResumableRuntimeRequest({
                  id: "request:old",
                  providerTurnId: oldTurn.id,
                }),
              ],
            }),
          ],
        ]),
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        yield* TestClock.adjust("30 seconds");
        yield* watchdog.probeOnce();

        // The earlier run's stale request must not withhold the current run's automatic resume.
        assert.lengthOf(harness.commands, 1);
        const first = harness.commands[0]!;
        assert.equal(first.type, "message.dispatch");
        if (first.type === "message.dispatch") {
          assert.equal(first.manualContinuationOfRunId, currentRunId);
        }

        const recovered = yield* watchdog.performAction({
          threadId: orphanId,
          action: "recover_now",
        });
        assert.isTrue(recovered.ok);
        assert.lengthOf(harness.commands, 2);
        const manual = harness.commands[1]!;
        if (manual.type === "message.dispatch") {
          assert.equal(manual.manualContinuationOfRunId, currentRunId);
          assert.include(manual.commandId, "manual:");
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "withholds resume when a not_resumable runtime request belongs to the interrupted provider turn",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-live-request-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:live-request");
        const projectId = ProjectId.make("project:live-request");
        const orphanId = ThreadId.make("thread:live-request");
        const currentRunId = RunId.make("run:live-request-current");
        const currentAttemptId = RunAttemptId.make("attempt:current");
        const currentTurn = makeWatchdogProviderTurn({
          id: "turn:current",
          attemptId: currentAttemptId,
        });
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const orphanShell = makeThreadShell({
          id: orphanId,
          projectId,
          title: "Unrecoverable request",
          status: "interrupted",
          latestRunId: currentRunId,
        });
        const harness = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [botShell, orphanShell],
          recordsByThread: new Map([
            [
              orphanId,
              makeWatchdogRecords(orphanShell, {
                runs: [
                  {
                    id: currentRunId,
                    threadId: orphanId,
                    ordinal: 1,
                    providerInstanceId: CODEX_INSTANCE_ID,
                    modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
                    providerThreadId: null,
                    userMessageId: MessageId.make("message:current"),
                    activeAttemptId: currentAttemptId,
                    status: "interrupted",
                  } as unknown as OrchestrationV2Run,
                ],
                providerTurns: [currentTurn],
                runtimeRequests: [
                  makeNotResumableRuntimeRequest({
                    id: "request:current",
                    providerTurnId: currentTurn.id,
                  }),
                ],
              }),
            ],
          ]),
        });
        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          yield* watchdog.probeOnce();
          yield* TestClock.adjust("30 seconds");
          yield* watchdog.probeOnce();

          // The only command is the alert to the Bot; no resume reaches the thread.
          assert.lengthOf(harness.commands, 1);
          assert.equal(harness.commands[0]?.type, "message.dispatch");
          if (harness.commands[0]?.type === "message.dispatch") {
            assert.equal(harness.commands[0].threadId, botThreadId);
          }
          const target = (yield* watchdog.getSnapshot()).targets.find(
            (entry) => entry.threadId === orphanId,
          );
          assert.equal(target?.healthStatus, "awaiting_confirmation");
          assert.include(target?.confirmationReason ?? "", "unrecoverable provider request");

          const withoutForce = yield* watchdog
            .performAction({ threadId: orphanId, action: "recover_now" })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(withoutForce));
          if (Result.isFailure(withoutForce)) {
            assert.equal(withoutForce.failure._tag, "BotWatchdogError");
            if (withoutForce.failure._tag === "BotWatchdogError") {
              assert.equal(withoutForce.failure.reason, "confirmation_required");
            }
          }
          assert.lengthOf(harness.commands, 1);

          const forced = yield* watchdog.performAction({
            threadId: orphanId,
            action: "recover_now",
            force: true,
          });
          assert.isTrue(forced.ok);
          assert.lengthOf(harness.commands, 2);
          if (harness.commands[1]?.type === "message.dispatch") {
            assert.equal(harness.commands[1].manualContinuationOfRunId, currentRunId);
          }
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "breaks zombie waits on failed, silent, or opaque child work without false positives",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const projectId = ProjectId.make("project:zombie");
        const botThreadId = ThreadId.make("bot:zombie");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const parentId = ThreadId.make("thread:parent");
        const failedChildId = ThreadId.make("thread:child-failed");
        const silentChildId = ThreadId.make("thread:child-silent");
        const healthyChildId = ThreadId.make("thread:child-healthy");
        const parentShell = makeThreadShell({
          id: parentId,
          projectId,
          title: "Parent waiting",
          status: "running",
          blockedOnThreadWait: true,
          updatedAt: WATCHDOG_NOW,
        });
        const failedChild = makeThreadShell({
          id: failedChildId,
          projectId,
          title: "Failed child",
          status: "failed",
          updatedAt: WATCHDOG_NOW,
        });
        const silentChild = makeThreadShell({
          id: silentChildId,
          projectId,
          title: "Silent child",
          status: "running",
          updatedAt: DateTime.makeUnsafe(WATCHDOG_NOW_MS - 21 * 60_000),
        });
        const healthyChild = makeThreadShell({
          id: healthyChildId,
          projectId,
          title: "Healthy child",
          status: "running",
          updatedAt: WATCHDOG_NOW,
        });
        const subagent = (childThreadId: ThreadId, status: string, runId: RunId | null = null) =>
          ({
            id: NodeId.make(`subagent:${childThreadId}`),
            threadId: parentId,
            runId,
            parentNodeId: NodeId.make("node:parent"),
            origin: "app_owned",
            createdBy: "agent",
            driver: CODEX_DRIVER,
            providerInstanceId: CODEX_INSTANCE_ID,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: "child",
            title: null,
            model: null,
            status,
            result: null,
            startedAt: WATCHDOG_NOW,
            completedAt: null,
            updatedAt: WATCHDOG_NOW,
          }) as unknown as OrchestrationV2Subagent;

        const runCase = (
          name: string,
          inputShells: ReadonlyArray<OrchestrationV2ThreadShell>,
          parentRecords: WatchdogThreadRecords,
          expectation: (
            target: { faultKind: string | null; healthStatus: string } | undefined,
          ) => void,
        ) =>
          Effect.gen(function* () {
            const baseDir = yield* fileSystem.makeTempDirectoryScoped({
              prefix: `bot-watchdog-${name}-`,
            });
            yield* TestClock.setTime(WATCHDOG_NOW_MS);
            const harness = makeWatchdogTestLayer({
              baseDir,
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                botEnabled: true,
                botThreadId,
                botGlobalSupervision: true,
                botAutoRemediate: true,
              },
              shells: [botShell, ...inputShells],
              recordsByThread: new Map([[parentId, parentRecords]]),
            });
            yield* Effect.gen(function* () {
              const watchdog = yield* BotWatchdogService.BotWatchdogService;
              yield* watchdog.probeOnce();
              const snapshot = yield* watchdog.getSnapshot();
              expectation(snapshot.targets.find((entry) => entry.threadId === parentId));
            }).pipe(Effect.provide(harness.layer));
          });

        yield* runCase(
          "failed-child",
          [parentShell, failedChild],
          makeWatchdogRecords(parentShell, {
            subagents: [subagent(failedChildId, "failed")],
          }),
          (target) => assert.equal(target?.faultKind, "zombie_subagent"),
        );
        yield* runCase(
          "silent-child",
          [parentShell, silentChild],
          makeWatchdogRecords(parentShell, {
            subagents: [subagent(silentChildId, "running")],
          }),
          (target) => assert.equal(target?.faultKind, "zombie_subagent"),
        );
        yield* runCase(
          "healthy-child",
          [parentShell, healthyChild],
          makeWatchdogRecords(parentShell, {
            subagents: [subagent(healthyChildId, "running")],
          }),
          (target) => {
            assert.notEqual(target?.faultKind, "zombie_subagent");
            // Healthy waiting is normal work, not degradation.
            assert.equal(target?.healthStatus, "healthy");
          },
        );

        // A failed subagent from an earlier run is history: it must not report the current wait.
        const currentRunId = RunId.make("run:parent-current");
        const historyParent = makeThreadShell({
          id: parentId,
          projectId,
          title: "Waiting on a healthy current child",
          status: "running",
          activeRunId: currentRunId,
          latestRunId: currentRunId,
          blockedOnThreadWait: true,
          updatedAt: WATCHDOG_NOW,
        });
        yield* runCase(
          "historical-failed-child",
          [historyParent, healthyChild],
          makeWatchdogRecords(historyParent, {
            subagents: [
              subagent(failedChildId, "failed", RunId.make("run:parent-old")),
              subagent(healthyChildId, "running", currentRunId),
            ],
          }),
          (target) => {
            assert.notEqual(target?.faultKind, "zombie_subagent");
            assert.equal(target?.healthStatus, "healthy");
          },
        );

        // Passive PR watch tasks never count as zombie waits.
        const prParent = makeThreadShell({
          id: parentId,
          projectId,
          title: "Watching a PR",
          status: "completed",
          pendingBackgroundTasks: [
            { kind: "monitor", taskId: "pull-request-watch:1", description: "CI" },
          ],
          updatedAt: DateTime.makeUnsafe(WATCHDOG_NOW_MS - 40 * 60_000),
        });
        yield* runCase("pr-watch", [prParent], makeWatchdogRecords(prParent), (target) =>
          assert.notEqual(target?.faultKind, "zombie_subagent"),
        );

        // An opaque wait with no child breaks after 30 minutes.
        const opaqueParent = makeThreadShell({
          id: parentId,
          projectId,
          title: "Opaque wait",
          status: "running",
          blockedOnThreadWait: true,
          updatedAt: DateTime.makeUnsafe(WATCHDOG_NOW_MS - 31 * 60_000),
        });
        yield* runCase("opaque", [opaqueParent], makeWatchdogRecords(opaqueParent), (target) =>
          assert.equal(target?.faultKind, "zombie_subagent"),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("self-checks the Bot thread without waking itself into a loop", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const projectId = ProjectId.make("project:self");
      const botThreadId = ThreadId.make("bot:self");
      const interruptedBot = makeThreadShell({
        id: botThreadId,
        projectId,
        title: "Bot",
        status: "interrupted",
        latestRunId: RunId.make("run:bot-self"),
        updatedAt: WATCHDOG_NOW,
      });
      const runSelfHeal = (shell: OrchestrationV2ThreadShell | null) =>
        Effect.gen(function* () {
          const baseDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "bot-watchdog-self-",
          });
          yield* TestClock.setTime(WATCHDOG_NOW_MS);
          const ensureCounter = { value: 0 };
          const harness = makeWatchdogTestLayer({
            baseDir,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
            },
            shells: shell === null ? [] : [shell],
            recordsByThread:
              shell === null ? new Map() : new Map([[botThreadId, makeWatchdogRecords(shell)]]),
            ensureCounter,
          });
          return yield* Effect.gen(function* () {
            const watchdog = yield* BotWatchdogService.BotWatchdogService;
            yield* watchdog.probeOnce();
            yield* TestClock.adjust("20 minutes");
            yield* watchdog.probeOnce();
            const snapshot = yield* watchdog.getSnapshot();
            return { snapshot, commands: harness.commands, ensureCounter };
          }).pipe(Effect.provide(harness.layer));
        });

      const interrupted = yield* runSelfHeal(interruptedBot);
      const interruptedTarget = interrupted.snapshot.botTarget;
      assert.equal(interruptedTarget?.targetKind, "bot_router");
      assert.isAtMost(interrupted.commands.length, 3);
      for (const command of interrupted.commands) {
        assert.equal(command.type, "message.dispatch");
        if (command.type === "message.dispatch") assert.equal(command.threadId, botThreadId);
      }

      const missing = yield* runSelfHeal(null);
      assert.equal(missing.snapshot.botTarget?.faultKind, "bot_self_unhealthy");
      assert.lengthOf(missing.commands, 0);
      assert.isAtLeast(missing.ensureCounter.value, 1);

      const stuckBot = makeThreadShell({
        id: botThreadId,
        projectId,
        title: "Bot",
        status: "queued",
        updatedAt: DateTime.makeUnsafe(WATCHDOG_NOW_MS - 6 * 60_000),
      });
      const stuck = yield* runSelfHeal(stuckBot);
      assert.equal(stuck.snapshot.botTarget?.faultKind, "queue_stuck");
      assert.lengthOf(stuck.commands, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "counts one failed run once across probes, opens the circuit on three distinct failed runs, and honors manual controls",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-circuit-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:circuit");
        const projectId = ProjectId.make("project:circuit");
        const failingId = ThreadId.make("thread:failing");
        const snoozedId = ThreadId.make("thread:snoozed");
        const runId = RunId.make("run:failing");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const failingShell = makeThreadShell({
          id: failingId,
          projectId,
          title: "Repeated failure",
          status: "failed",
          latestRunId: runId,
          lastError:
            "Provider failed for run run-123e4567-e89b-12d3-a456-426614174000 at 2026-08-20T00:00:00.000Z",
          updatedAt: WATCHDOG_NOW,
        });
        const snoozedShell = makeThreadShell({
          id: snoozedId,
          projectId,
          title: "Snoozed failure",
          status: "failed",
          latestRunId: RunId.make("run:snoozed"),
          lastError: "Provider failed",
          updatedAt: WATCHDOG_NOW,
          snoozedUntil: DateTime.makeUnsafe(WATCHDOG_NOW_MS + 60 * 60_000),
        });
        const harness = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [botShell, failingShell, snoozedShell],
          recordsByThread: new Map([
            [failingId, makeWatchdogRecords(failingShell)],
            [snoozedId, makeWatchdogRecords(snoozedShell)],
          ]),
        });

        const first = BotWatchdogService.normalizeErrorFingerprint({
          faultKind: "repeated_failure",
          errorMessage:
            "run run-123e4567-e89b-12d3-a456-426614174000 failed at 2026-08-20T00:00:00.000Z",
        });
        const second = BotWatchdogService.normalizeErrorFingerprint({
          faultKind: "repeated_failure",
          errorMessage:
            "run run-987e6543-e21b-12d3-a456-426614174999 failed at 2027-01-01T05:06:07.000Z",
        });
        assert.equal(first, second);

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          // The same settled failed run observed by the 45s probe counts exactly once.
          for (let probe = 0; probe < 4; probe += 1) {
            yield* watchdog.probeOnce();
            yield* TestClock.adjust("45 seconds");
          }
          let snapshot = yield* watchdog.getSnapshot();
          let target = snapshot.targets.find((entry) => entry.threadId === failingId);
          assert.equal(target?.circuitState, "closed");
          assert.equal(target?.recoveryCount, 0);

          // The snoozed thread never accrues failures.
          assert.equal(
            snapshot.targets.find((entry) => entry.threadId === snoozedId)?.circuitState,
            "closed",
          );

          // The probed run plus two more distinct failed runs share the fingerprint: three opens it.
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const attemptRunId = RunId.make(`run:failing-${attempt + 2}`);
            Object.assign(failingShell, { latestRunId: attemptRunId });
            yield* watchdog.handleThreadMilestone(
              makeSettledMilestone({
                threadId: failingId,
                projectId,
                runId: attemptRunId,
                outcome: "failed",
              }),
            );
          }
          snapshot = yield* watchdog.getSnapshot();
          target = snapshot.targets.find((entry) => entry.threadId === failingId);
          assert.equal(target?.circuitState, "open");

          const reset = yield* watchdog.performAction({
            threadId: failingId,
            action: "reset_circuit",
          });
          assert.isTrue(reset.ok);
          snapshot = yield* watchdog.getSnapshot();
          target = snapshot.targets.find((entry) => entry.threadId === failingId);
          assert.equal(target?.circuitState, "closed");
          assert.equal(target?.recoveryCount, 0);

          yield* watchdog.performAction({
            threadId: failingId,
            action: "mute",
            durationMinutes: 30,
          });
          assert.isTrue(yield* watchdog.isMuted(failingId));
          yield* watchdog.probeOnce();
          snapshot = yield* watchdog.getSnapshot();
          assert.equal(
            snapshot.targets.find((entry) => entry.threadId === failingId)?.healthStatus,
            "muted",
          );
          yield* watchdog.performAction({ threadId: failingId, action: "unmute" });
          assert.isFalse(yield* watchdog.isMuted(failingId));
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "opens the watchdog circuit across distinct consecutive failing run fingerprints and resets on a completed run",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-distinct-fingerprints-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:distinct-fingerprints");
        const projectId = ProjectId.make("project:distinct-fingerprints");
        const failingId = ThreadId.make("thread:distinct-fingerprints");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const failingShell = makeThreadShell({
          id: failingId,
          projectId,
          title: "Distinct failures",
          status: "failed",
          latestRunId: RunId.make("run:distinct-init"),
          lastError: "Provider failed fp-a",
          updatedAt: WATCHDOG_NOW,
        });
        const harness = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [botShell, failingShell],
          recordsByThread: new Map([[failingId, makeWatchdogRecords(failingShell)]]),
        });

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          const target = () =>
            watchdog
              .getSnapshot()
              .pipe(
                Effect.map((snapshot) =>
                  snapshot.targets.find((entry) => entry.threadId === failingId),
                ),
              );
          const failRun = (runId: string, message: string) =>
            Effect.gen(function* () {
              Object.assign(failingShell, {
                latestRunId: RunId.make(runId),
                status: "failed",
                lastError: message,
              });
              yield* watchdog.handleThreadMilestone(
                makeSettledMilestone({
                  threadId: failingId,
                  projectId,
                  runId: RunId.make(runId),
                  outcome: "failed",
                }),
              );
            });

          yield* failRun("run:distinct-a", "Provider failed fp-a");
          yield* failRun("run:distinct-b", "Provider failed fp-b");
          assert.equal((yield* target())?.circuitState, "closed");

          Object.assign(failingShell, {
            latestRunId: RunId.make("run:distinct-ok"),
            status: "completed",
            lastError: null,
          });
          yield* watchdog.handleThreadMilestone(
            makeSettledMilestone({
              threadId: failingId,
              projectId,
              runId: RunId.make("run:distinct-ok"),
              outcome: "completed",
            }),
          );
          assert.equal((yield* target())?.circuitState, "closed");
          assert.equal((yield* target())?.healthStatus, "healthy");

          yield* failRun("run:distinct-c", "Provider failed fp-c");
          yield* failRun("run:distinct-d", "Provider failed fp-d");
          assert.equal((yield* target())?.circuitState, "closed");
          yield* failRun("run:distinct-e", "Provider failed fp-e");
          assert.equal((yield* target())?.circuitState, "open");
          assert.equal((yield* target())?.healthStatus, "circuit_open");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "dispatches distinct watchdog alert command ids when the same fingerprint repeats across runs",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-alert-ids-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:alert-ids");
        const projectId = ProjectId.make("project:alert-ids");
        const failingId = ThreadId.make("thread:alert-ids");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const failingShell = makeThreadShell({
          id: failingId,
          projectId,
          title: "Repeated failure",
          status: "failed",
          latestRunId: RunId.make("run:alert-a1"),
          lastError: "Provider failed",
          updatedAt: WATCHDOG_NOW,
        });
        const harness = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [botShell, failingShell],
          recordsByThread: new Map([[failingId, makeWatchdogRecords(failingShell)]]),
        });

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          const failRun = (runId: RunId) =>
            Effect.gen(function* () {
              Object.assign(failingShell, { latestRunId: runId, status: "failed" });
              yield* watchdog.handleThreadMilestone(
                makeSettledMilestone({ threadId: failingId, projectId, runId, outcome: "failed" }),
              );
            });
          for (const runId of ["run:alert-a1", "run:alert-a2", "run:alert-a3"]) {
            yield* failRun(RunId.make(runId));
          }
          const reset = yield* watchdog.performAction({
            threadId: failingId,
            action: "reset_circuit",
          });
          assert.isTrue(reset.ok);
          for (const runId of ["run:alert-b1", "run:alert-b2", "run:alert-b3"]) {
            yield* failRun(RunId.make(runId));
          }
          const alerts = harness.commands.filter(
            (
              command,
            ): command is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> =>
              command.type === "message.dispatch" &&
              command.text.includes("watchdog circuit opened after repeated failures"),
          );
          assert.lengthOf(alerts, 2);
          assert.notEqual(alerts[0]?.commandId, alerts[1]?.commandId);
          assert.notEqual(alerts[0]?.messageId, alerts[1]?.messageId);
          assert.include(String(alerts[0]?.commandId), "run:alert-a3:circuit_open");
          assert.include(String(alerts[1]?.commandId), "run:alert-b3:circuit_open");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "coalesces multiple restart-orphan alerts from one watchdog scan into one Router wake",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-alert-batch-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:alert-batch");
        const projectId = ProjectId.make("project:alert-batch");
        const orphanA = ThreadId.make("thread:orphan-a");
        const orphanB = ThreadId.make("thread:orphan-b");
        const orphanC = ThreadId.make("thread:orphan-c");
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
          >([]),
          escalationsRef,
          resolvedRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
          >([]),
          botThreadId,
        });
        const fixture = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: false,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Bot" }),
            makeThreadShell({
              id: orphanA,
              projectId,
              title: "Restart orphan A",
              status: "interrupted",
              latestRunId: RunId.make("run:orphan-a"),
              updatedAt: WATCHDOG_NOW,
            }),
            makeThreadShell({
              id: orphanB,
              projectId,
              title: "Restart orphan B",
              status: "interrupted",
              latestRunId: RunId.make("run:orphan-b"),
              updatedAt: WATCHDOG_NOW,
            }),
          ],
          laneServiceLayer,
        });

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          yield* watchdog.probeOnce();
          let alerts = fixture.commands.filter(
            (
              command,
            ): command is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> =>
              command.type === "message.dispatch" &&
              command.text.includes("watchdog withheld automatic recovery"),
          );
          assert.lengthOf(alerts, 1);
          const firstAlert = alerts[0]!;
          assert.include(firstAlert.text, "Restart orphan A");
          assert.include(firstAlert.text, "Restart orphan B");
          assert.equal(String(firstAlert.notification?.summary), "2 Bot watchdog alerts");
          const escalations = yield* Ref.get(escalationsRef);
          assert.deepEqual(
            escalations
              .filter((entry) => entry.kind === "watchdog_confirmation")
              .map((entry) => entry.targetThreadId)
              .toSorted(),
            [orphanA, orphanB].toSorted(),
          );

          // A later scan with a single alert keeps the original single-thread text.
          fixture.shells.set(
            orphanC,
            makeThreadShell({
              id: orphanC,
              projectId,
              title: "Restart orphan C",
              status: "interrupted",
              latestRunId: RunId.make("run:orphan-c"),
              updatedAt: WATCHDOG_NOW,
            }),
          );
          yield* watchdog.probeOnce();
          alerts = fixture.commands.filter(
            (
              command,
            ): command is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> =>
              command.type === "message.dispatch" &&
              command.text.includes("watchdog withheld automatic recovery"),
          );
          assert.lengthOf(alerts, 2);
          const secondAlert = alerts[1]!;
          assert.include(secondAlert.text, "Restart orphan C");
          assert.notInclude(secondAlert.text, "Restart orphan A");
          assert.equal(
            String(secondAlert.notification?.summary),
            'Bot watchdog withheld auto-resume on "Restart orphan C"',
          );
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores streaming deltas before any settings or projection read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-watchdog-delta-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:delta");
      const projectId = ProjectId.make("project:delta");
      const threadId = ThreadId.make("thread:delta");
      const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
      const threadShell = makeThreadShell({
        id: threadId,
        projectId,
        title: "Streaming",
        status: "running",
        updatedAt: WATCHDOG_NOW,
      });
      const shellReadCounter = { value: 0 };
      const done = yield* Deferred.make<void>();
      const events = Array.from({ length: 50 }, (_, index) =>
        makeUserMessageEvent({
          id: MessageId.make(`message:delta-${index}`),
          threadId,
          text: `delta ${index}`,
          streaming: true,
        }),
      );
      const harness = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: true,
        },
        shells: [botShell, threadShell],
        shellReadCounter,
        domainEvents: Stream.fromIterable(events).pipe(
          Stream.concat(Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain)),
        ),
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* watchdog.start();
            yield* Deferred.await(done);
          }),
        );
      }).pipe(Effect.provide(harness.layer));
      assert.equal(shellReadCounter.value, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resets the watchdog on human messages and completed runs from domain events", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-watchdog-events-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:events");
      const projectId = ProjectId.make("project:events");

      const runCase = (label: string, event: OrchestrationV2DomainEvent) =>
        Effect.gen(function* () {
          const failingId = ThreadId.make(`thread:events-${label}`);
          const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
          const failingShell = makeThreadShell({
            id: failingId,
            projectId,
            title: "Failing",
            status: "failed",
            latestRunId: RunId.make(`run:events-${label}-0`),
            lastError: "Provider failed",
            updatedAt: WATCHDOG_NOW,
          });
          const done = yield* Deferred.make<void>();
          const harness = makeWatchdogTestLayer({
            baseDir: `${baseDir}/${label}`,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
            },
            shells: [botShell, failingShell],
            recordsByThread: new Map([[failingId, makeWatchdogRecords(failingShell)]]),
            domainEvents: Stream.fromIterable([event]).pipe(
              Stream.concat(
                Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
              ),
            ),
          });
          yield* Effect.gen(function* () {
            const watchdog = yield* BotWatchdogService.BotWatchdogService;
            for (let attempt = 0; attempt < 3; attempt += 1) {
              const runId = RunId.make(`run:events-${label}-${attempt}`);
              yield* watchdog.handleThreadMilestone(
                makeSettledMilestone({
                  threadId: failingId,
                  projectId,
                  runId,
                  outcome: "failed",
                }),
              );
            }
            let target = (yield* watchdog.getSnapshot()).targets.find(
              (entry) => entry.threadId === failingId,
            );
            assert.equal(target?.circuitState, "open");

            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* watchdog.start();
                yield* Deferred.await(done);
              }),
            );

            target = (yield* watchdog.getSnapshot()).targets.find(
              (entry) => entry.threadId === failingId,
            );
            assert.equal(target?.circuitState, "closed");
            assert.equal(target?.recoveryCount, 0);
          }).pipe(Effect.provide(harness.layer));
        });

      yield* runCase(
        "human",
        makeUserMessageEvent({
          id: MessageId.make("message:events-human"),
          threadId: ThreadId.make("thread:events-human"),
          text: "I fixed it, continue",
        }),
      );
      yield* runCase(
        "completed",
        makeRunUpdatedEvent({
          threadId: ThreadId.make("thread:events-completed"),
          status: "completed",
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "flushes before compaction without erasing watchdog state and survives a lane write failure",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-flush-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:flush");
        const projectId = ProjectId.make("project:flush");
        const threadId = ThreadId.make("thread:flush");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const threadShell = makeThreadShell({
          id: threadId,
          projectId,
          title: "Flush",
          status: "running",
          updatedAt: WATCHDOG_NOW,
        });
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: true,
        };

        const runStream = (input: {
          readonly dir: string;
          readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
          readonly shell: OrchestrationV2ThreadShell;
          readonly prepare?: (
            watchdog: BotWatchdogService.BotWatchdogService["Service"],
          ) => Effect.Effect<void>;
          readonly after?: (
            watchdog: BotWatchdogService.BotWatchdogService["Service"],
          ) => Effect.Effect<void>;
        }) =>
          Effect.gen(function* () {
            const done = yield* Deferred.make<void>();
            const harness = makeWatchdogTestLayer({
              baseDir: input.dir,
              settings,
              shells: [botShell, input.shell],
              recordsByThread: new Map([[input.shell.id, makeWatchdogRecords(input.shell)]]),
              domainEvents: Stream.fromIterable(input.events).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
                ),
              ),
            });
            yield* Effect.gen(function* () {
              const watchdog = yield* BotWatchdogService.BotWatchdogService;
              if (input.prepare !== undefined) yield* input.prepare(watchdog);
              yield* Effect.scoped(
                Effect.gen(function* () {
                  yield* watchdog.start();
                  yield* Deferred.await(done);
                }),
              );
              if (input.after !== undefined) yield* input.after(watchdog);
            }).pipe(Effect.provide(harness.layer));
          });

        // A provider compaction flush keeps the mirrored health/circuit/recovery lines.
        const lanePath = path.join(
          baseDir,
          "scratch",
          "bot",
          "lanes",
          BotLaneStateStore.safeLaneFileName(String(threadId)),
        );
        yield* fileSystem.makeDirectory(path.dirname(lanePath), { recursive: true });
        yield* fileSystem.writeFileString(
          lanePath,
          [
            `# Bot Lane: Flush`,
            "",
            `- Thread ID: ${threadId}`,
            `- Project ID: ${projectId}`,
            `- Branch: -`,
            `- Status: running`,
            "",
            "## Goal",
            "",
            "Ship the flush",
            "",
            "## User Constraints",
            "",
            "- (none)",
            "",
            "## Watchdog State",
            "",
            "- Health: degraded",
            "- Circuit: closed",
            "- Recovery: 2/3",
            "- Last fault: restart_orphan",
            "- Last error fingerprint: restart_orphan:unknown",
            "- Last error summary: interrupted",
            "- Next retry at: -",
            "- Muted until: -",
            "- Last flush at: 2026-08-20T00:00:00.000Z",
            "- Last flush reason: old",
            "",
          ].join("\n"),
        );
        yield* runStream({
          dir: baseDir,
          events: [makeCompactionTurnItemEvent({ threadId })],
          shell: threadShell,
        });
        const flushed = yield* fileSystem.readFileString(lanePath);
        assert.include(flushed, "Health: degraded");
        assert.include(flushed, "Recovery: 2/3");
        assert.include(flushed, "Last flush reason: provider_compaction");
        assert.notInclude(flushed, "Last flush reason: old");

        // A failing disk write is logged and swallowed: later events still run on the same fiber.
        const blockedBase = `${baseDir}/blocked`;
        yield* fileSystem.makeDirectory(path.join(blockedBase, "scratch"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(blockedBase, "scratch", "bot"), "not a dir");
        const failingId = ThreadId.make("thread:flush-blocked");
        const failingShell = makeThreadShell({
          id: failingId,
          projectId,
          title: "Blocked lane",
          status: "failed",
          latestRunId: RunId.make("run:flush-blocked"),
          lastError: "Provider failed",
          updatedAt: WATCHDOG_NOW,
        });
        yield* runStream({
          dir: blockedBase,
          events: [
            makeCompactionTurnItemEvent({ threadId: failingId, suffix: "blocked" }),
            makeUserMessageEvent({
              id: MessageId.make("message:flush-blocked"),
              threadId: failingId,
              text: "continue",
            }),
          ],
          shell: failingShell,
          prepare: (watchdog) =>
            Effect.gen(function* () {
              for (let attempt = 0; attempt < 3; attempt += 1) {
                yield* watchdog.handleThreadMilestone(
                  makeSettledMilestone({
                    threadId: failingId,
                    projectId,
                    runId: RunId.make(`run:flush-blocked-${attempt}`),
                    outcome: "failed",
                  }),
                );
              }
            }),
          after: (watchdog) =>
            Effect.gen(function* () {
              // The human message still reset the circuit, so the event stream survived the write.
              const target = (yield* watchdog.getSnapshot()).targets.find(
                (entry) => entry.threadId === failingId,
              );
              assert.equal(target?.circuitState, "closed");
            }),
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("applies mute, circuit, settled, and thread-status guards to milestones", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-watchdog-guards-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:guards");
      const projectId = ProjectId.make("project:guards");
      const mutedId = ThreadId.make("thread:guards-muted");
      const settledId = ThreadId.make("thread:guards-settled");
      const runningId = ThreadId.make("thread:guards-running");
      const circuitId = ThreadId.make("thread:guards-circuit");
      const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
      const mutedShell = makeThreadShell({
        id: mutedId,
        projectId,
        title: "Muted",
        status: "failed",
        latestRunId: RunId.make("run:guards-muted"),
        lastError: "Provider failed",
        updatedAt: WATCHDOG_NOW,
      });
      const settledShell = makeThreadShell({
        id: settledId,
        projectId,
        title: "Settled",
        status: "failed",
        latestRunId: RunId.make("run:guards-settled"),
        lastError: "Provider failed",
        updatedAt: WATCHDOG_NOW,
        settledAt: NOW_UTC,
      });
      const runningShell = makeThreadShell({
        id: runningId,
        projectId,
        title: "Already running again",
        status: "running",
        latestRunId: RunId.make("run:guards-running"),
        updatedAt: WATCHDOG_NOW,
      });
      const circuitShell = makeThreadShell({
        id: circuitId,
        projectId,
        title: "Circuit",
        status: "failed",
        latestRunId: RunId.make("run:guards-circuit-0"),
        lastError: "Provider failed",
        updatedAt: WATCHDOG_NOW,
      });
      const harness = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: true,
        },
        shells: [botShell, mutedShell, settledShell, runningShell, circuitShell],
        recordsByThread: new Map([
          [mutedId, makeWatchdogRecords(mutedShell)],
          [settledId, makeWatchdogRecords(settledShell)],
          [runningId, makeWatchdogRecords(runningShell)],
          [circuitId, makeWatchdogRecords(circuitShell)],
        ]),
      });

      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.performAction({ threadId: mutedId, action: "mute", durationMinutes: 30 });
        yield* watchdog.handleThreadMilestone(
          makeSettledMilestone({
            threadId: mutedId,
            projectId,
            runId: RunId.make("run:guards-muted"),
            outcome: "failed",
          }),
        );
        yield* watchdog.handleThreadMilestone(
          makeSettledMilestone({
            threadId: settledId,
            projectId,
            runId: RunId.make("run:guards-settled"),
            outcome: "failed",
          }),
        );
        yield* watchdog.handleThreadMilestone(
          makeSettledMilestone({
            threadId: runningId,
            projectId,
            runId: RunId.make("run:guards-running"),
            outcome: "interrupted",
          }),
        );

        let snapshot = yield* watchdog.getSnapshot();
        const muted = snapshot.targets.find((entry) => entry.threadId === mutedId);
        assert.equal(muted?.recoveryCount, 0);
        assert.equal(muted?.circuitState, "closed");
        const settled = snapshot.targets.find((entry) => entry.threadId === settledId);
        assert.equal(settled?.recoveryCount, 0);
        // The milestone named an interrupted run, but the shell already moved on to a new run.
        assert.lengthOf(harness.commands, 0);

        for (let attempt = 0; attempt < 3; attempt += 1) {
          const runId = RunId.make(`run:guards-circuit-${attempt}`);
          Object.assign(circuitShell, { latestRunId: runId });
          yield* watchdog.handleThreadMilestone(
            makeSettledMilestone({ threadId: circuitId, projectId, runId, outcome: "failed" }),
          );
        }
        snapshot = yield* watchdog.getSnapshot();
        const circuit = snapshot.targets.find((entry) => entry.threadId === circuitId);
        assert.equal(circuit?.circuitState, "open");
        const commandsAfterOpen = harness.commands.length;
        assert.isAtLeast(commandsAfterOpen, 1);

        Object.assign(circuitShell, { latestRunId: RunId.make("run:guards-circuit-3") });
        yield* watchdog.handleThreadMilestone(
          makeSettledMilestone({
            threadId: circuitId,
            projectId,
            runId: RunId.make("run:guards-circuit-3"),
            outcome: "failed",
          }),
        );
        const after = (yield* watchdog.getSnapshot()).targets.find(
          (entry) => entry.threadId === circuitId,
        );
        assert.equal(after?.circuitState, "open");
        assert.lengthOf(harness.commands, commandsAfterOpen);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rebuilds the Bot target when the Bot thread changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-watchdog-rebot-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const projectId = ProjectId.make("project:rebot");
      const firstBotId = ThreadId.make("bot:rebot-first");
      const secondBotId = ThreadId.make("bot:rebot-second");
      const firstBot = makeThreadShell({ id: firstBotId, projectId, title: "Bot old" });
      const secondBot = makeThreadShell({ id: secondBotId, projectId, title: "Bot new" });
      const harness = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId: firstBotId,
          botGlobalSupervision: true,
          botAutoRemediate: true,
        },
        shells: [firstBot, secondBot],
      });

      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        assert.equal((yield* watchdog.getSnapshot()).botTarget?.threadId, firstBotId);

        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* settingsService.updateSettings({ botThreadId: secondBotId });
        yield* watchdog.probeOnce();
        assert.equal((yield* watchdog.getSnapshot()).botTarget?.threadId, secondBotId);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps existing targets when a snapshot read returns null", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-watchdog-null-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:null");
      const projectId = ProjectId.make("project:null");
      const failingId = ThreadId.make("thread:null-failing");
      const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
      const failingShell = makeThreadShell({
        id: failingId,
        projectId,
        title: "Failing",
        status: "failed",
        latestRunId: RunId.make("run:null-0"),
        lastError: "Provider failed",
        updatedAt: WATCHDOG_NOW,
      });
      const shellSnapshotState = {
        value: {
          schemaVersion: 1,
          snapshotSequence: 1,
          threads: [botShell, failingShell],
          archivedThreads: [],
        } as unknown,
      };
      const harness = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: true,
        },
        shells: [botShell, failingShell],
        recordsByThread: new Map([[failingId, makeWatchdogRecords(failingShell)]]),
        shellSnapshotState,
      });

      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          yield* watchdog.handleThreadMilestone(
            makeSettledMilestone({
              threadId: failingId,
              projectId,
              runId: RunId.make(`run:null-${attempt}`),
              outcome: "failed",
            }),
          );
        }
        const before = (yield* watchdog.getSnapshot()).targets.find(
          (entry) => entry.threadId === failingId,
        );
        assert.equal(before?.circuitState, "open");

        shellSnapshotState.value = null;
        yield* watchdog.probeOnce();

        const after = (yield* watchdog.getSnapshot()).targets.find(
          (entry) => entry.threadId === failingId,
        );
        assert.equal(after?.circuitState, "open");
        assert.equal(after?.lastErrorFingerprint, before?.lastErrorFingerprint);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "checks the high-risk boundary on manual recovery before the first probe and uses a unique command id",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-manual-risk-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:manual-risk");
        const projectId = ProjectId.make("project:manual-risk");
        const orphanId = ThreadId.make("thread:manual-risk");
        const runId = RunId.make("run:manual-risk");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const orphanShell = makeThreadShell({
          id: orphanId,
          projectId,
          title: "Risky manual recovery",
          status: "interrupted",
          latestRunId: runId,
          updatedAt: WATCHDOG_NOW,
        });
        const harness = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [botShell, orphanShell],
          recordsByThread: new Map([
            [
              orphanId,
              makeWatchdogRecords(orphanShell, {
                turnItems: [
                  {
                    id: "item:manual-risk",
                    threadId: orphanId,
                    runId,
                    type: "command_execution",
                    status: "completed",
                    input: "git reset --hard origin/main",
                  } as unknown as OrchestrationV2TurnItem,
                ],
              }),
            ],
          ]),
        });

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          const blocked = yield* watchdog
            .performAction({ threadId: orphanId, action: "recover_now" })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(blocked));
          if (Result.isFailure(blocked) && blocked.failure._tag === "BotWatchdogError") {
            assert.equal(blocked.failure.reason, "confirmation_required");
          }
          assert.lengthOf(harness.commands, 0);

          yield* watchdog.performAction({
            threadId: orphanId,
            action: "recover_now",
            force: true,
          });
          assert.lengthOf(harness.commands, 1);
          const command = harness.commands[0]!;
          assert.equal(command.type, "message.dispatch");
          if (command.type === "message.dispatch") {
            assert.match(command.commandId, /:manual:/u);
            assert.notEqual(
              command.commandId,
              "server:bot-watchdog-resume:thread:manual-risk:run:manual-risk:1",
            );
          }
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads only watched threads and lanes without scanning all shells when global supervision is off",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-targeted-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:targeted");
        const projectId = ProjectId.make("project:targeted");
        const watchedId = ThreadId.make("thread:targeted-watched");
        const watchedLaneId = botLaneThreadIdFor(watchedId);
        const excludedId = ThreadId.make("thread:targeted-excluded");
        const unwatchedId = ThreadId.make("thread:targeted-unwatched");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const watchedShell = makeThreadShell({
          id: watchedId,
          projectId,
          title: "Watched",
          status: "failed",
          latestRunId: RunId.make("run:targeted-watched-0"),
          lastError: "Provider failed",
          updatedAt: WATCHDOG_NOW,
        });
        const watchedLaneShell = makeThreadShell({
          id: watchedLaneId,
          projectId,
          title: "Watched lane",
          status: "failed",
          latestRunId: RunId.make("run:targeted-lane-0"),
          lastError: "Lane failed",
          updatedAt: WATCHDOG_NOW,
        });
        const excludedShell = makeThreadShell({
          id: excludedId,
          projectId,
          title: "Excluded",
          status: "failed",
          latestRunId: RunId.make("run:targeted-excluded"),
          lastError: "Provider failed",
          updatedAt: WATCHDOG_NOW,
        });
        const unwatchedShell = makeThreadShell({
          id: unwatchedId,
          projectId,
          title: "Unwatched",
          status: "failed",
          latestRunId: RunId.make("run:targeted-unwatched"),
          lastError: "Provider failed",
          updatedAt: WATCHDOG_NOW,
        });
        const shellSnapshotCounter = { value: 0 };
        const shellReadCounter = { value: 0 };
        const failThreadShellRead = { value: false };
        const harness = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: false,
            botWatchedThreadIds: [watchedId],
            botExcludedThreadIds: [excludedId],
            botAutoRemediate: true,
          },
          shells: [botShell, watchedShell, watchedLaneShell, excludedShell, unwatchedShell],
          recordsByThread: new Map([
            [watchedId, makeWatchdogRecords(watchedShell)],
            [watchedLaneId, makeWatchdogRecords(watchedLaneShell)],
          ]),
          shellSnapshotCounter,
          shellReadCounter,
          failThreadShellRead,
        });

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          yield* watchdog.probeOnce();
          assert.equal(shellSnapshotCounter.value, 0);
          assert.equal(shellReadCounter.value, 1);

          const initial = yield* watchdog.getSnapshot();
          assert.equal(initial.botTarget?.threadId, botThreadId);
          assert.deepEqual(
            initial.targets.map((entry) => entry.threadId),
            [watchedLaneId, watchedId],
          );

          for (let attempt = 1; attempt <= 2; attempt += 1) {
            yield* watchdog.handleThreadMilestone(
              makeSettledMilestone({
                threadId: watchedId,
                projectId,
                runId: RunId.make(`run:targeted-watched-${attempt}`),
                outcome: "failed",
              }),
            );
          }
          yield* watchdog.performAction({
            threadId: watchedLaneId,
            action: "mute",
            durationMinutes: 30,
          });

          const beforeTransientFailure = yield* watchdog.getSnapshot();
          const watchedBefore = beforeTransientFailure.targets.find(
            (entry) => entry.threadId === watchedId,
          );
          const laneBefore = beforeTransientFailure.targets.find(
            (entry) => entry.threadId === watchedLaneId,
          );
          assert.equal(watchedBefore?.circuitState, "open");
          assert.equal(laneBefore?.healthStatus, "muted");

          failThreadShellRead.value = true;
          yield* watchdog.probeOnce();
          assert.equal(shellSnapshotCounter.value, 0);

          const afterTransientFailure = yield* watchdog.getSnapshot();
          const watchedAfter = afterTransientFailure.targets.find(
            (entry) => entry.threadId === watchedId,
          );
          const laneAfter = afterTransientFailure.targets.find(
            (entry) => entry.threadId === watchedLaneId,
          );
          assert.equal(watchedAfter?.circuitState, "open");
          assert.equal(watchedAfter?.lastErrorFingerprint, watchedBefore?.lastErrorFingerprint);
          assert.equal(laneAfter?.healthStatus, "muted");
          assert.equal(laneAfter?.mutedUntil, laneBefore?.mutedUntil);

          failThreadShellRead.value = false;
          const readsBeforeNullBot = shellReadCounter.value;
          const settingsService = yield* ServerSettings.ServerSettingsService;
          yield* settingsService.updateSettings({ botThreadId: null });
          yield* watchdog.probeOnce();
          assert.equal(shellSnapshotCounter.value, 0);
          assert.equal(shellReadCounter.value, readsBeforeNullBot);
          assert.isEmpty((yield* watchdog.getSnapshot()).targets);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips getThreadShell fallbacks for leftover lanes and requests listedOnly snapshots in probeOnce",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-leftover-lanes-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:leftover-lanes");
        const projectId = ProjectId.make("project:leftover-lanes");
        const activeId = ThreadId.make("thread:leftover-active");
        const activeLaneId = botLaneThreadIdFor(activeId);
        const archivedTargetId = ThreadId.make("thread:leftover-archived");
        const archivedLaneId = botLaneThreadIdFor(archivedTargetId);
        const missingTargetId = ThreadId.make("thread:leftover-missing");
        const missingLaneId = botLaneThreadIdFor(missingTargetId);
        const subagentId = ThreadId.make("thread:leftover-subagent");
        const sideChatId = ThreadId.make("thread:leftover-side-chat");

        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const activeShell = makeThreadShell({
          id: activeId,
          projectId,
          title: "Active",
          updatedAt: WATCHDOG_NOW,
        });
        const activeLaneShell = makeThreadShell({
          id: activeLaneId,
          projectId,
          title: "Active lane",
          updatedAt: WATCHDOG_NOW,
        });
        const archivedTargetShell = makeThreadShell({
          id: archivedTargetId,
          projectId,
          title: "Archived target",
          archivedAt: WATCHDOG_NOW,
          updatedAt: WATCHDOG_NOW,
        });
        const archivedLaneShell = makeThreadShell({
          id: archivedLaneId,
          projectId,
          title: "Archived target lane",
          updatedAt: WATCHDOG_NOW,
        });
        const missingLaneShell = makeThreadShell({
          id: missingLaneId,
          projectId,
          title: "Missing target lane",
          updatedAt: WATCHDOG_NOW,
        });
        const subagentShell = makeThreadShell({
          id: subagentId,
          projectId,
          title: "Subagent",
          relationshipToParent: "subagent",
          updatedAt: WATCHDOG_NOW,
        });
        const sideChatShell = makeThreadShell({
          id: sideChatId,
          projectId,
          title: "Side chat",
          sideChat: true,
          updatedAt: WATCHDOG_NOW,
        });
        const allShells = [
          botShell,
          activeShell,
          activeLaneShell,
          archivedTargetShell,
          archivedLaneShell,
          missingLaneShell,
          subagentShell,
          sideChatShell,
        ];

        const globalSnapshotOptions: Array<ProjectionStore.ShellSnapshotOptions | undefined> = [];
        const globalThreadShellReads: Array<ThreadId> = [];
        const globalHarness = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: allShells,
          shellSnapshotOptions: globalSnapshotOptions,
          threadShellReads: globalThreadShellReads,
        });

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          yield* watchdog.probeOnce();
          assert.deepEqual(globalSnapshotOptions, [{ location: "active", listedOnly: true }]);
          assert.deepEqual(globalThreadShellReads, []);
          const snapshot = yield* watchdog.getSnapshot();
          assert.deepEqual(
            snapshot.targets.map((target) => target.threadId).toSorted(),
            [activeId, activeLaneId].toSorted(),
          );
        }).pipe(Effect.provide(globalHarness.layer));

        const targetedBaseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-leftover-targeted-",
        });
        const targetedReadCounter = { value: 0 };
        const targetedThreadShellReads: Array<ThreadId> = [];
        const targetedHarness = makeWatchdogTestLayer({
          baseDir: targetedBaseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: false,
            botWatchedThreadIds: [activeId, archivedTargetId, missingTargetId],
            botAutoRemediate: true,
          },
          shells: allShells,
          shellReadCounter: targetedReadCounter,
          threadShellReads: targetedThreadShellReads,
        });

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          yield* watchdog.probeOnce();
          assert.equal(targetedReadCounter.value, 1);
          assert.deepEqual(targetedThreadShellReads, []);
          const snapshot = yield* watchdog.getSnapshot();
          assert.deepEqual(
            snapshot.targets.map((target) => target.threadId).toSorted(),
            [activeId, activeLaneId].toSorted(),
          );
        }).pipe(Effect.provide(targetedHarness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not rewrite watchdog-state.json on steady-state interrupted probes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-watchdog-steady-interrupted-",
      });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:steady-interrupted");
      const projectId = ProjectId.make("project:steady-interrupted");
      const orphanId = ThreadId.make("thread:steady-interrupted");
      const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
      const orphanShell = makeThreadShell({
        id: orphanId,
        projectId,
        title: "Steady interrupted",
        status: "interrupted",
        latestRunId: RunId.make("run:steady-1"),
        updatedAt: WATCHDOG_NOW,
      });
      const harness = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: false,
        },
        shells: [botShell, orphanShell],
        recordsByThread: new Map([[orphanId, makeWatchdogRecords(orphanShell)]]),
      });
      const stateWrites: Array<string> = [];
      const trackingFsLayer = Layer.succeed(FileSystem.FileSystem, {
        ...fileSystem,
        rename: (from, to) =>
          fileSystem.rename(from, to).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (to.endsWith("watchdog-state.json")) stateWrites.push(to);
              }),
            ),
          ),
      });

      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        assert.equal(stateWrites.length, 1);
        const first = (yield* watchdog.getSnapshot()).targets.find(
          (entry) => entry.threadId === orphanId,
        );
        assert.equal(first?.healthStatus, "awaiting_confirmation");

        yield* TestClock.adjust("45 seconds");
        yield* watchdog.probeOnce();
        assert.equal(stateWrites.length, 1);

        yield* TestClock.adjust("45 seconds");
        yield* watchdog.probeOnce();
        assert.equal(stateWrites.length, 1);
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provideMerge(trackingFsLayer))));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotLaneStateStore", () => {
  it.effect(
    "writes structured lanes, preserves human sections, blocks traversal, and builds anchors",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const projectId = ProjectId.make("project:lane");
        const threadId = ThreadId.make("123e4567-e89b-12d3-a456-426614174000");
        const shell = makeThreadShell({
          id: threadId,
          projectId,
          title: "Lane thread",
          status: "running",
          branch: "feat/lane",
          updatedAt: WATCHDOG_NOW,
          pullRequests: [makePullRequestLink(7, "open")],
        });
        const records = makeWatchdogRecords(shell, {
          runs: [
            {
              id: RunId.make("run:lane"),
              threadId,
              ordinal: 1,
              providerInstanceId: CODEX_INSTANCE_ID,
              modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
              providerThreadId: null,
              userMessageId: MessageId.make("message:lane-user"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "running",
              requestedAt: WATCHDOG_NOW,
              startedAt: WATCHDOG_NOW,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          messages: [
            {
              id: MessageId.make("message:lane-user"),
              threadId,
              runId: RunId.make("run:lane"),
              nodeId: null,
              role: "user",
              text: "Please ship the lane feature",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: WATCHDOG_NOW,
              updatedAt: WATCHDOG_NOW,
            },
            {
              id: MessageId.make("message:lane-assistant"),
              threadId,
              runId: RunId.make("run:lane"),
              nodeId: null,
              role: "assistant",
              text: "Implementing the lane store",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: WATCHDOG_NOW,
              updatedAt: WATCHDOG_NOW,
            },
          ],
        });
        const layer = makeLaneStateStoreLayer({
          baseDir,
          shells: [shell],
          recordsByThread: new Map([[threadId, records]]),
        });

        yield* Effect.gen(function* () {
          const laneStore = yield* BotLaneStateStore.BotLaneStateStore;
          const lanePath = yield* laneStore.lanePathFor(threadId);
          assert.equal(path.basename(lanePath), `${threadId}.md`);

          const created = yield* laneStore.syncLane({
            threadId,
            shell,
            flushReason: "test",
            watchdog: {
              healthStatus: "degraded",
              circuitState: "closed",
              recoveryCount: 1,
              maxRecoveryAttempts: 3,
              faultKind: "restart_orphan",
              lastErrorFingerprint: "restart_orphan:unknown",
              lastErrorSummary: "interrupted",
              nextRetryAt: null,
              mutedUntil: null,
            },
          });
          assert.isTrue(created.exists);
          assert.include(created.content ?? "", "## Goal");
          assert.include(created.content ?? "", "Please ship the lane feature");
          assert.include(created.content ?? "", "acme/app#7");
          assert.include(created.content ?? "", "## Watchdog State");
          assert.include(created.content ?? "", "Health: degraded");

          // Hand-maintained sections survive a later sync.
          const manual = (created.content ?? "")
            .replace(
              /## Goal\n\n[\s\S]*?\n\n## User Constraints/u,
              "## Goal\n\nHUMAN GOAL\n\n## User Constraints",
            )
            .replace("## User Constraints\n\n- (none)", "## User Constraints\n\n- Keep it small");
          yield* fileSystem.writeFileString(lanePath, manual);
          const synced = yield* laneStore.syncLane({ threadId, shell, flushReason: "again" });
          assert.include(synced.content ?? "", "HUMAN GOAL");
          assert.include(synced.content ?? "", "Keep it small");

          const anchor = yield* laneStore.buildRecoveryAnchor(threadId);
          assert.include(anchor ?? "", "<lane_state_anchor>");
          assert.include(anchor ?? "", "HUMAN GOAL");

          const flushed = yield* laneStore.flushBeforeCompaction(threadId, "idle_compaction");
          assert.equal(flushed?.threadId, threadId);

          const escaped = BotLaneStateStore.safeLaneFileName("../../etc/passwd");
          assert.notInclude(escaped, "/");
          assert.notInclude(escaped, "..");
          const traversalPath = yield* laneStore.lanePathFor(ThreadId.make("../../etc/passwd"));
          assert.isTrue(traversalPath.startsWith(path.dirname(lanePath)));
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves existing watchdog state on a watchdog-less sync and bounds anchors without losing the closing tag",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-anchor-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const projectId = ProjectId.make("project:lane-anchor");
        const threadId = ThreadId.make("thread:lane-anchor");
        const shell = makeThreadShell({
          id: threadId,
          projectId,
          title: "Anchor thread",
          status: "running",
          updatedAt: WATCHDOG_NOW,
        });
        const hugeGoal = "goal ".repeat(4_000).trim();
        const layer = makeLaneStateStoreLayer({
          baseDir,
          shells: [shell],
          recordsByThread: new Map([[threadId, makeWatchdogRecords(shell)]]),
        });

        yield* Effect.gen(function* () {
          const laneStore = yield* BotLaneStateStore.BotLaneStateStore;
          const lanePath = yield* laneStore.lanePathFor(threadId);
          yield* fileSystem.makeDirectory(path.dirname(lanePath), { recursive: true });
          yield* fileSystem.writeFileString(
            lanePath,
            [
              "# Bot Lane: Anchor thread",
              "",
              `- Thread ID: ${threadId}`,
              `- Project ID: ${projectId}`,
              `- Branch: -`,
              `- Status: running`,
              "",
              "## Goal",
              "",
              hugeGoal,
              "",
              "## User Constraints",
              "",
              "- Keep the recovery anchor bounded",
              "",
              "## Watchdog State",
              "",
              "- Health: degraded",
              "- Circuit: closed",
              "- Recovery: 2/3",
              "- Last fault: restart_orphan",
              "- Last error fingerprint: restart_orphan:unknown",
              "- Last error summary: interrupted",
              "- Next retry at: -",
              "- Muted until: -",
              "- Last flush at: 2026-08-20T00:00:00.000Z",
              "- Last flush reason: old",
              "",
            ].join("\n"),
          );
          // A compaction-style sync without watchdog details must keep the health history.
          const synced = yield* laneStore.syncLane({
            threadId,
            shell,
            flushReason: "provider_compaction",
          });
          assert.include(synced.content ?? "", "Health: degraded");
          assert.include(synced.content ?? "", "Recovery: 2/3");
          assert.include(synced.content ?? "", "Last flush reason: provider_compaction");
          assert.notInclude(synced.content ?? "", "Last flush reason: old");

          const anchor = yield* laneStore.buildRecoveryAnchor(threadId);
          assert.isNotNull(anchor);
          assert.isAtMost(anchor!.length, 2_400);
          assert.include(anchor!, "<lane_state_anchor>");
          assert.include(anchor!, "</lane_state_anchor>");
          assert.include(anchor!, "Watchdog:");
          assert.include(anchor!, "Health: degraded");
          assert.isTrue(anchor!.endsWith("</lane_state_anchor>"));
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

function makeSupervisionRun(input: {
  readonly threadId: ThreadId;
  readonly id: string;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly queueHeld?: boolean;
}): OrchestrationV2Run {
  const queued = input.status === "queued";
  return {
    id: RunId.make(input.id),
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: input.providerInstanceId,
    modelSelection: {
      instanceId: input.providerInstanceId,
      model: input.providerInstanceId === CLAUDE_INSTANCE_ID ? "claude-sonnet-4-6" : "gpt-5.4",
    },
    status: input.status,
    startedAt: queued ? null : WATCHDOG_NOW,
    completedAt: queued ? null : WATCHDOG_NOW,
    ...(input.queueHeld === true ? { queueHeld: true } : {}),
  } as unknown as OrchestrationV2Run;
}

function makeSupervisionLaneTestLayer(input: {
  readonly baseDir: string;
  readonly settings: ServerSettingsType;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly triage?: BotIssueTriageService["Service"];
  readonly laneStoreLayer?: Layer.Layer<BotLaneStateStore.BotLaneStateStore>;
  readonly onLaneEvent?: ((event: "launch" | "dispatch") => Effect.Effect<void>) | undefined;
  readonly dispatchFailure?: { value: boolean } | undefined;
  readonly dispatchDelay?: boolean | undefined;
  readonly dispatchStarted?: Deferred.Deferred<void> | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly recordsByThread?:
    | ReadonlyMap<ThreadId, Partial<Omit<WatchdogThreadRecords, "thread">>>
    | undefined;
  readonly dispatchFailureFor?: ((command: OrchestrationV2Command) => boolean) | undefined;
  readonly shellSnapshotOptions?:
    | Array<ProjectionStore.ShellSnapshotOptions | undefined>
    | undefined;
}) {
  const shells = new Map(input.shells.map((shell) => [shell.id, shell]));
  const launchCalls: Array<ThreadLaunchService.ThreadLaunchInput> = [];
  const dispatches: Array<ThreadManagementService.ThreadManagementSendInput> = [];
  const commands: Array<OrchestrationV2Command> = [];
  const projectionLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
    getThreadRecords: (threadId) => {
      const shell = shells.get(threadId);
      return Effect.succeed(
        (shell === undefined
          ? null
          : makeWatchdogRecords(shell, input.recordsByThread?.get(threadId))) as never,
      );
    },
    getShellSnapshot: (options?: ProjectionStore.ShellSnapshotOptions) => {
      input.shellSnapshotOptions?.push(options);
      if (options?.threadIds !== undefined) {
        const requestedIds = new Set(options.threadIds);
        const matching = [...shells.values()].filter((shell) => {
          if (!requestedIds.has(shell.id) || shell.deletedAt !== null) return false;
          if (options.location === "active" && shell.archivedAt !== null) return false;
          if (options.location === "archive" && shell.archivedAt === null) return false;
          return true;
        });
        return Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 1,
          threads: matching.filter((shell) => shell.archivedAt === null),
          archivedThreads: matching.filter((shell) => shell.archivedAt !== null),
        });
      }
      const matching = [...shells.values()].filter((shell) => {
        if (shell.deletedAt !== null) return false;
        if (options?.location === "active" && shell.archivedAt !== null) return false;
        if (options?.location === "archive" && shell.archivedAt === null) return false;
        if (
          options?.listedOnly === true &&
          (shell.lineage.relationshipToParent === "subagent" || shell.lineage.sideChat === true)
        ) {
          return false;
        }
        if (
          options?.unsettledOnly === true &&
          (shell.settledOverride === "settled" ||
            (shell.settledOverride !== "active" && shell.settledAt !== null))
        ) {
          return false;
        }
        return true;
      });
      return Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 1,
        threads: matching,
        archivedThreads: [],
      });
    },
  });
  const managedFoldersLayer = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    scratchRoot: Effect.succeedSome(`${input.baseDir}/scratch`),
  });
  const laneStoreLayer =
    input.laneStoreLayer ??
    BotLaneStateStore.layer.pipe(
      Layer.provide(ServerConfig.ServerConfig.layerTest(input.baseDir, input.baseDir)),
      Layer.provide(managedFoldersLayer),
      Layer.provide(projectionLayer),
      Layer.provide(NodeCrypto.layer),
    );
  const layer = BotSupervisionLaneService.layer.pipe(
    Layer.provideMerge(laneStoreLayer),
    Layer.provide(ServerConfig.ServerConfig.layerTest(input.baseDir, input.baseDir)),
    Layer.provide(managedFoldersLayer),
    Layer.provide(projectionLayer),
    Layer.provideMerge(ServerSettings.layerTest(input.settings)),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed(input.providers ?? [makeProvider()]),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (launchInput) =>
          Effect.sync(() => {
            launchCalls.push(launchInput);
            const threadId = launchInput.threadId ?? ThreadId.make("launched:unexpected");
            shells.set(
              threadId,
              makeThreadShell({
                id: threadId,
                projectId: launchInput.projectId,
                title: launchInput.title,
                worktreePath: `${input.baseDir}/scratch/bot`,
              }),
            );
            return { threadId, projection: {}, resumed: false } as never;
          }).pipe(Effect.tap(() => input.onLaneEvent?.("launch") ?? Effect.void)),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) =>
          Effect.gen(function* () {
            const typedCommand = command as OrchestrationV2Command;
            if (
              input.dispatchFailure?.value === true ||
              input.dispatchFailureFor?.(typedCommand) === true
            ) {
              return yield* Effect.fail(new Error("dispatch failed") as never);
            }
            if (input.dispatchDelay === true) {
              if (input.dispatchStarted !== undefined) {
                yield* Deferred.succeed(input.dispatchStarted, undefined);
              }
              yield* Effect.sleep("1 millis");
            }
            commands.push(typedCommand);
            return { sequence: 1, storedEvents: [] } as never;
          }),
        sendToThread: (sendInput) =>
          Effect.sync(() => {
            dispatches.push(sendInput);
            return {
              dispatch: { sequence: 1, storedEvents: [] },
              message: {},
              run: {},
              turnItem: null,
              delivery: "queued",
            } as never;
          }).pipe(Effect.tap(() => input.onLaneEvent?.("dispatch") ?? Effect.void)),
      }),
    ),
    Layer.provide(
      input.triage === undefined
        ? Layer.empty
        : Layer.succeed(BotIssueTriageService, BotIssueTriageService.of(input.triage)),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  return { layer, launchCalls, dispatches, commands, shells };
}

describe("BotSupervisionLaneService triage forwarding", () => {
  it.effect("forwards a triage card dismissal to the permanent ignore", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-triage-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router");
      const ignored: Array<string> = [];
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId: ProjectId.make("project:app"),
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({
            id: ThreadId.make("thread:batch"),
            projectId: ProjectId.make("project:app"),
            title: "Sync upstream",
            worktreePath: `${baseDir}/project`,
          }),
        ],
        triage: {
          syncSettings: () => Effect.void,
          sweepNewIssues: () => Effect.succeed(0),
          listPendingInboxItems: () => Effect.succeed([]),
          ignoreProposal: (itemId) =>
            itemId === "triage:boom"
              ? Effect.die(new Error("triage storage failed"))
              : Effect.sync(() => {
                  ignored.push(itemId);
                  return { ok: true };
                }),
          actOnProposal: () => Effect.die("actOnProposal is not used by this test"),
        },
      });

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const result = yield* lane.dismissInboxItem("triage:abc");
        assert.isTrue(result.ok);
        assert.deepEqual(ignored, ["triage:abc"]);

        const threadId = ThreadId.make("thread:batch");
        yield* lane.recordEscalation({
          targetThreadId: threadId,
          targetTitle: "Sync upstream",
          kind: "milestone_ready",
          summary: "Run completed",
        });
        yield* lane.recordEscalation({
          targetThreadId: threadId,
          targetTitle: "Sync upstream",
          kind: "mention",
          summary: "Mentioned",
          dedupeKey: "thread:batch:m1",
        });
        const before = yield* lane.getRouterOverview();
        const ids = before.inboxItems.map((entry) => entry.id);
        assert.equal(ids.length, 2);

        const batch = yield* lane.dismissInboxItems([...ids, ids[0]!]);
        assert.isTrue(batch.ok);
        assert.equal(batch.dismissedCount, 2);
        assert.deepEqual(batch.dismissedIds, ids);
        assert.isUndefined(batch.failedIds);
        const after = yield* lane.getRouterOverview();
        assert.equal(after.inboxItems.length, 0);

        // Partial batch failure: ordinary entries still report as dismissed alongside failed triage IDs.
        yield* lane.recordEscalation({
          targetThreadId: threadId,
          targetTitle: "Sync upstream",
          kind: "mention",
          summary: "Mentioned again",
          dedupeKey: "thread:batch:m2",
        });
        const nextOverview = yield* lane.getRouterOverview();
        const nextId = nextOverview.inboxItems[0]!.id;
        const partial = yield* lane.dismissInboxItems([nextId, "triage:boom"]);
        assert.isFalse(partial.ok);
        assert.equal(partial.dismissedCount, 1);
        assert.deepEqual(partial.dismissedIds, [nextId]);
        assert.deepEqual(partial.failedIds, ["triage:boom"]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("binds a supervision lane after a triage start_lane", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-start-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router");
      const target = ThreadId.make("thread:triage-target");
      const projectId = ProjectId.make("project:app");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({ id: target, projectId, title: "Triaged task" }),
        ],
        triage: {
          syncSettings: () => Effect.void,
          sweepNewIssues: () => Effect.succeed(0),
          listPendingInboxItems: () => Effect.succeed([]),
          ignoreProposal: () => Effect.succeed({ ok: false }),
          actOnProposal: () =>
            Effect.succeed({
              ok: true,
              action: "start_lane",
              threadId: target,
              laneThreadId: null,
              workItemId: null,
              clarificationPrompt: null,
              message: null,
            }),
        },
      });

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const result = yield* lane.actOnTriageProposal({
          itemId: TrimmedNonEmptyString.make("triage:xyz"),
          action: "start_lane",
        });
        assert.isTrue(result.ok);
        assert.equal(result.laneThreadId, botLaneThreadIdFor(target));
        assert.deepEqual(
          fixture.launchCalls.map((call) => String(call.threadId)),
          [String(botLaneThreadIdFor(target))],
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("forwards project and thread choices and binds a lane after continue_thread", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-continue-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router");
      const target = ThreadId.make("thread:triage-continue-target");
      const projectId = ProjectId.make("project:app");
      const passed: Array<{
        readonly itemId: string;
        readonly action: string;
        readonly options: unknown;
      }> = [];
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({ id: target, projectId, title: "Existing task" }),
        ],
        triage: {
          syncSettings: () => Effect.void,
          sweepNewIssues: () => Effect.succeed(0),
          listPendingInboxItems: () => Effect.succeed([]),
          ignoreProposal: () => Effect.succeed({ ok: false }),
          actOnProposal: (itemId, action, options) => {
            passed.push({ itemId, action, options });
            return Effect.succeed({
              ok: true,
              action: "continue_thread",
              threadId: target,
              laneThreadId: null,
              workItemId: null,
              clarificationPrompt: null,
              message: "Sent issue to the existing thread.",
            });
          },
        },
      });

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const result = yield* lane.actOnTriageProposal({
          itemId: TrimmedNonEmptyString.make("triage:continue"),
          action: "continue_thread",
          projectId,
          threadId: target,
        });
        assert.isTrue(result.ok);
        assert.equal(result.action, "continue_thread");
        assert.equal(result.laneThreadId, botLaneThreadIdFor(target));
        assert.deepEqual(passed, [
          {
            itemId: "triage:continue",
            action: "continue_thread",
            options: { projectId, threadId: target },
          },
        ]);
        assert.deepEqual(
          fixture.launchCalls.map((call) => String(call.threadId)),
          [String(botLaneThreadIdFor(target))],
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

function makeLaneMock(input: {
  readonly bypassRef: Ref.Ref<number>;
  readonly dispatchesRef: Ref.Ref<
    ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
  >;
  readonly escalationsRef: Ref.Ref<
    ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
  >;
  readonly resolvedRef: Ref.Ref<
    ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
  >;
  readonly botThreadId: ThreadId;
  readonly syncLaneModelsRef?: Ref.Ref<ReadonlyArray<ThreadId | undefined>> | undefined;
  readonly syncLaneModelsQueue?: Queue.Queue<ThreadId | undefined> | undefined;
  readonly notifyOverviewChangedRef?: Ref.Ref<number> | undefined;
  readonly overviewEvents?: Queue.Queue<string> | undefined;
  /** Set to false to simulate a lane that cannot accept a dispatch. Defaults to delivering. */
  readonly dispatchSucceedsRef?: Ref.Ref<boolean> | undefined;
  readonly dispatchDiesRef?: Ref.Ref<boolean> | undefined;
  readonly dispatchGate?:
    | {
        readonly enabled: Ref.Ref<boolean>;
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      }
    | undefined;
  readonly routerOverview?: BotRouterOverviewSnapshot | undefined;
}) {
  const service = BotSupervisionLaneService.BotSupervisionLaneService.of({
    ensureLane: () => Effect.die("ensureLane is not used by this mock"),
    dispatchToLane: (dispatch) =>
      Effect.gen(function* () {
        const succeeds =
          input.dispatchSucceedsRef === undefined
            ? true
            : yield* Ref.get(input.dispatchSucceedsRef);
        if (!succeeds) return false;
        if (input.dispatchGate !== undefined && (yield* Ref.get(input.dispatchGate.enabled))) {
          yield* Deferred.succeed(input.dispatchGate.started, undefined);
          yield* Deferred.await(input.dispatchGate.release);
        }
        if (input.dispatchDiesRef !== undefined && (yield* Ref.get(input.dispatchDiesRef))) {
          return yield* Effect.die(new Error("simulated lane dispatch failure"));
        }
        yield* Ref.update(input.bypassRef, (count) => count + 1);
        yield* Ref.update(input.dispatchesRef, (items) => [...items, dispatch]);
        return true;
      }),
    escalateFromLane: () =>
      Effect.succeed({
        escalated: false,
        reason: "invalid_lane",
        targetThreadId: null,
        message: "escalateFromLane is not used by this mock",
      }),
    recordBypassedEvent: () =>
      Ref.update(input.bypassRef, (count) => count + 1).pipe(Effect.asVoid),
    recordEscalation: (escalation) =>
      Ref.update(input.escalationsRef, (items) => [...items, escalation]).pipe(Effect.asVoid),
    resolveInboxItems: (resolution) =>
      Ref.update(input.resolvedRef, (items) => [...items, resolution]).pipe(Effect.asVoid),
    dismissInboxItem: () => Effect.succeed({ ok: false }),
    dismissInboxItems: () =>
      Effect.succeed({ ok: false, dismissedCount: NonNegativeInt.make(0), dismissedIds: [] }),
    proposeIssueCreate: () => Effect.die("proposeIssueCreate is not used by this mock"),
    confirmIssueCreate: () => Effect.die("confirmIssueCreate is not used by this mock"),
    executeIssueCreateProposal: () =>
      Effect.die("executeIssueCreateProposal is not used by this mock"),
    actOnTriageProposal: () => Effect.die("actOnTriageProposal is not used by this mock"),
    syncLaneModels: (targetThreadId) =>
      Effect.gen(function* () {
        if (input.syncLaneModelsRef !== undefined) {
          yield* Ref.update(input.syncLaneModelsRef, (calls) => [...calls, targetThreadId]);
        }
        if (input.syncLaneModelsQueue !== undefined) {
          yield* Queue.offer(input.syncLaneModelsQueue, targetThreadId);
        }
      }),
    getRouterOverview: () =>
      Effect.gen(function* () {
        if (input.routerOverview !== undefined) return input.routerOverview;
        const total = yield* Ref.get(input.bypassRef);
        return {
          enabled: true,
          botThreadId: input.botThreadId,
          routerContextTokens: null,
          routerContextWindowTokens: null,
          totalBypassedEventCount: NonNegativeInt.make(total),
          totalEscalatedEventCount: NonNegativeInt.make(0),
          inboxItems: [] as Array<BotRouterInboxItem>,
          lanes: [],
          updatedAt: NOW_ISO,
        };
      }),
    notifyOverviewChanged: () =>
      Effect.gen(function* () {
        if (input.notifyOverviewChangedRef !== undefined) {
          yield* Ref.update(input.notifyOverviewChangedRef, (count) => count + 1);
        }
        if (input.overviewEvents !== undefined) {
          yield* Queue.offer(input.overviewEvents, "notify");
        }
      }),
    subscribeOverviewRefreshes: Stream.empty,
  } satisfies BotSupervisionLaneService.BotSupervisionLaneService["Service"]);
  return Layer.succeed(BotSupervisionLaneService.BotSupervisionLaneService, service);
}

describe("BotSupervisionLaneService", () => {
  it.effect(
    "creates one isolated lane per supervised thread, writes lane files, and counts bypassed events",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router");
        const projectId = ProjectId.make("project:app");
        const targetA = ThreadId.make("thread:lane-a");
        const targetB = ThreadId.make("thread:lane-b");
        const shells = [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({ id: targetA, projectId, title: "Fix A", status: "running" }),
          makeThreadShell({ id: targetB, projectId, title: "Fix B", status: "running" }),
        ];
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botWatchedThreadIds: [],
          botExcludedThreadIds: [],
        };
        const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const store = yield* BotLaneStateStore.BotLaneStateStore;
          const resultA = yield* lane.ensureLane({ targetThreadId: targetA });
          const resultB = yield* lane.ensureLane({ targetThreadId: targetB });
          assert.equal(resultA.laneThreadId, botLaneThreadIdFor(targetA));
          assert.equal(resultB.laneThreadId, botLaneThreadIdFor(targetB));
          assert.isTrue(resultA.created);
          assert.isTrue(resultB.created);
          assert.equal(fixture.launchCalls.length, 2);
          assert.deepEqual(
            fixture.launchCalls.map((call) => String(call.threadId)),
            [String(botLaneThreadIdFor(targetA)), String(botLaneThreadIdFor(targetB))],
          );

          const laneAFile = yield* store.readLane(targetA);
          const laneBFile = yield* store.readLane(targetB);
          assert.include(laneAFile.content ?? "", `Lane Thread ID: ${botLaneThreadIdFor(targetA)}`);
          assert.include(laneBFile.content ?? "", `Lane Thread ID: ${botLaneThreadIdFor(targetB)}`);

          yield* lane.dispatchToLane({
            targetThreadId: targetA,
            text: "diagnose A only",
            summary: "A failed",
            outcome: "failed",
          });
          yield* lane.dispatchToLane({
            targetThreadId: targetB,
            text: "diagnose B only",
            summary: "B failed",
            outcome: "failed",
          });
          assert.equal(fixture.dispatches.length, 2);
          assert.equal(fixture.dispatches[0]?.threadId, botLaneThreadIdFor(targetA));
          assert.include(fixture.dispatches[0]?.text ?? "", "diagnose A only");
          assert.notInclude(fixture.dispatches[0]?.text ?? "", "diagnose B only");
          assert.equal(fixture.dispatches[1]?.threadId, botLaneThreadIdFor(targetB));
          assert.include(fixture.dispatches[1]?.text ?? "", "diagnose B only");
          assert.notInclude(fixture.dispatches[1]?.text ?? "", "diagnose A only");

          const overview = yield* lane.getRouterOverview();
          assert.equal(overview.totalBypassedEventCount, 2);
          assert.equal(overview.lanes.length, 2);
          assert.isTrue(overview.lanes.every((entry) => entry.laneExists));
          assert.isTrue(overview.lanes.every((entry) => entry.bypassedEventCount === 1));
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ensureLane is idempotent under concurrent calls", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-idem-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-idem");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:lane-idem");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({ id: target, projectId, title: "Fix", status: "running" }),
        ],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const [first, second] = yield* Effect.all(
          [
            lane.ensureLane({ targetThreadId: target }),
            lane.ensureLane({ targetThreadId: target }),
          ],
          { concurrency: 2 },
        );
        assert.equal(fixture.launchCalls.length, 1);
        assert.equal(first.laneThreadId, second.laneThreadId);
        assert.deepEqual([first.created, second.created].sort(), [false, true]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "creates a lane on the Bot thread's model selection even when settings point elsewhere",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-model-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-lane-model");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-model");
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botModelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
          },
          providers: [
            makeProvider(CODEX_INSTANCE_ID, "gpt-5.4"),
            makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6"),
          ],
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${baseDir}/scratch/bot`,
              providerInstanceId: CLAUDE_INSTANCE_ID,
              modelSlug: "claude-sonnet-4-6",
            }),
            makeThreadShell({ id: target, projectId, title: "Fix", status: "running" }),
          ],
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.ensureLane({ targetThreadId: target });
          assert.equal(fixture.launchCalls.length, 1);
          assert.deepEqual(fixture.launchCalls[0]?.modelSelection, {
            instanceId: CLAUDE_INSTANCE_ID,
            model: "claude-sonnet-4-6",
          });
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("aligns idle lanes to the Bot thread model and skips lanes with an active run", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-align-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-align");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:lane-align");
      const laneThreadId = botLaneThreadIdFor(target);
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botModelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
        },
        providers: [
          makeProvider(CODEX_INSTANCE_ID, "gpt-5.4"),
          makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6"),
        ],
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
            providerInstanceId: CLAUDE_INSTANCE_ID,
            modelSlug: "claude-sonnet-4-6",
          }),
          makeThreadShell({ id: target, projectId, title: "Fix" }),
          makeThreadShell({
            id: laneThreadId,
            projectId,
            title: "Lane: Fix",
            providerInstanceId: CODEX_INSTANCE_ID,
            modelSlug: "gpt-5.4",
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        yield* lane.syncLaneModels(target);
        assert.isTrue(
          fixture.commands.some(
            (command) =>
              command.type === "provider.switch" &&
              command.threadId === laneThreadId &&
              command.modelSelection.instanceId === CLAUDE_INSTANCE_ID &&
              command.modelSelection.model === "claude-sonnet-4-6",
          ),
        );

        fixture.commands.length = 0;
        fixture.shells.set(
          laneThreadId,
          makeThreadShell({
            id: laneThreadId,
            projectId,
            title: "Lane: Fix",
            providerInstanceId: CODEX_INSTANCE_ID,
            modelSlug: "gpt-5.4",
            activeRunId: RunId.make("run:lane-active"),
            status: "running",
          }),
        );
        yield* lane.syncLaneModels(target);
        assert.equal(fixture.commands.length, 0);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resumes a held lane queue only when switching off a failed provider, not on the same provider",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-queue-resume-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-queue-resume");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-queue-resume");
        const laneThreadId = botLaneThreadIdFor(target);
        const modelSlugFor = (instanceId: ProviderInstanceId) =>
          instanceId === CLAUDE_INSTANCE_ID ? "claude-sonnet-4-6" : "gpt-5.4";
        const makeFixture = (input: {
          readonly healthy: ProviderInstanceId;
          readonly lane: ProviderInstanceId;
          readonly failed: ProviderInstanceId;
        }) =>
          makeSupervisionLaneTestLayer({
            baseDir,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botModelSelection: {
                instanceId: input.healthy,
                model: modelSlugFor(input.healthy),
              },
            },
            providers: [
              makeProvider(CODEX_INSTANCE_ID, "gpt-5.4"),
              makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6"),
            ],
            shells: [
              makeThreadShell({
                id: botThreadId,
                projectId,
                title: "Router",
                worktreePath: `${baseDir}/scratch/bot`,
                providerInstanceId: input.healthy,
                modelSlug: modelSlugFor(input.healthy),
              }),
              makeThreadShell({ id: target, projectId, title: "Fix" }),
              makeThreadShell({
                id: laneThreadId,
                projectId,
                title: "Lane: Fix",
                providerInstanceId: input.lane,
                modelSlug: modelSlugFor(input.lane),
                status: "idle",
              }),
            ],
            recordsByThread: new Map([
              [
                laneThreadId,
                {
                  runs: [
                    makeSupervisionRun({
                      threadId: laneThreadId,
                      id: "run:failed",
                      ordinal: 1,
                      status: "failed",
                      providerInstanceId: input.failed,
                    }),
                    makeSupervisionRun({
                      threadId: laneThreadId,
                      id: "run:queued",
                      ordinal: 2,
                      status: "queued",
                      providerInstanceId: input.lane,
                      queueHeld: true,
                    }),
                  ],
                },
              ],
            ]),
          });

        // Healthy selection differs from the failed provider: switch and resume the held queue.
        const switched = makeFixture({
          healthy: CLAUDE_INSTANCE_ID,
          lane: CODEX_INSTANCE_ID,
          failed: CODEX_INSTANCE_ID,
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.syncLaneModels(target);
          assert.isTrue(
            switched.commands.some(
              (command) => command.type === "provider.switch" && command.threadId === laneThreadId,
            ),
          );
          assert.isTrue(
            switched.commands.some(
              (command) => command.type === "queue.resume" && command.threadId === laneThreadId,
            ),
          );
        }).pipe(Effect.provide(switched.layer));

        // Still on the same failed provider: no model switch and no resume retry storm.
        const unchanged = makeFixture({
          healthy: CODEX_INSTANCE_ID,
          lane: CODEX_INSTANCE_ID,
          failed: CODEX_INSTANCE_ID,
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.syncLaneModels(target);
          assert.isFalse(unchanged.commands.some((command) => command.type === "queue.resume"));
        }).pipe(Effect.provide(unchanged.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reports a missing lane after deletion and uses activity status for an existing lane",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-status-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-lane-status");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-status");
        const laneThreadId = botLaneThreadIdFor(target);
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: target, projectId, title: "Fix", status: "running" }),
            makeThreadShell({
              id: laneThreadId,
              projectId,
              title: "Lane: Fix",
              status: "failed",
              deletedAt: NOW_UTC,
            }),
          ],
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          let overview = yield* lane.getRouterOverview();
          assert.equal(overview.lanes.length, 1);
          assert.isFalse(overview.lanes[0]?.laneExists);
          assert.isNull(overview.lanes[0]?.laneStatus);

          fixture.shells.set(
            laneThreadId,
            makeThreadShell({
              id: laneThreadId,
              projectId,
              title: "Lane: Fix",
              status: "completed",
              activityRunStatus: "running",
            }),
          );
          overview = yield* lane.getRouterOverview();
          assert.isTrue(overview.lanes[0]?.laneExists);
          assert.equal(overview.lanes[0]?.laneStatus, "running");
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "aborts lane model alignment when provider.switch fails and keeps switch -> runtime-mode -> resume order",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-switch-order-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-switch-order");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-switch-order");
        const laneThreadId = botLaneThreadIdFor(target);
        const makeFixture = (dispatchFailureFor?: (command: OrchestrationV2Command) => boolean) =>
          makeSupervisionLaneTestLayer({
            baseDir,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botModelSelection: { instanceId: CLAUDE_INSTANCE_ID, model: "claude-sonnet-4-6" },
            },
            providers: [
              makeProvider(CODEX_INSTANCE_ID, "gpt-5.4"),
              makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6"),
            ],
            shells: [
              makeThreadShell({
                id: botThreadId,
                projectId,
                title: "Router",
                worktreePath: `${baseDir}/scratch/bot`,
                providerInstanceId: CLAUDE_INSTANCE_ID,
                modelSlug: "claude-sonnet-4-6",
              }),
              makeThreadShell({ id: target, projectId, title: "Fix" }),
              makeThreadShell({
                id: laneThreadId,
                projectId,
                title: "Lane: Fix",
                providerInstanceId: CODEX_INSTANCE_ID,
                modelSlug: "gpt-5.4",
                runtimeMode: "auto-accept-edits",
                status: "idle",
              }),
            ],
            recordsByThread: new Map([
              [
                laneThreadId,
                {
                  runs: [
                    makeSupervisionRun({
                      threadId: laneThreadId,
                      id: "run:switch-failed",
                      ordinal: 1,
                      status: "failed",
                      providerInstanceId: CODEX_INSTANCE_ID,
                    }),
                    makeSupervisionRun({
                      threadId: laneThreadId,
                      id: "run:switch-queued",
                      ordinal: 2,
                      status: "queued",
                      providerInstanceId: CODEX_INSTANCE_ID,
                      queueHeld: true,
                    }),
                  ],
                },
              ],
            ]),
            ...(dispatchFailureFor === undefined ? {} : { dispatchFailureFor }),
          });

        const failing = makeFixture((command) => command.type === "provider.switch");
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.syncLaneModels(target);
          assert.equal(failing.commands.length, 0);
        }).pipe(Effect.provide(failing.layer));

        const succeeding = makeFixture();
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.syncLaneModels(target);
          assert.deepEqual(
            succeeding.commands.map((command) => command.type),
            ["provider.switch", "thread.runtime-mode.set", "queue.resume"],
          );
        }).pipe(Effect.provide(succeeding.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not resume a user-stopped lane queue when the Bot switches models", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-lane-interrupted-",
      });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-interrupted");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:lane-interrupted");
      const laneThreadId = botLaneThreadIdFor(target);
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botModelSelection: { instanceId: CLAUDE_INSTANCE_ID, model: "claude-sonnet-4-6" },
        },
        providers: [
          makeProvider(CODEX_INSTANCE_ID, "gpt-5.4"),
          makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6"),
        ],
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
            providerInstanceId: CLAUDE_INSTANCE_ID,
            modelSlug: "claude-sonnet-4-6",
          }),
          makeThreadShell({ id: target, projectId, title: "Fix" }),
          makeThreadShell({
            id: laneThreadId,
            projectId,
            title: "Lane: Fix",
            providerInstanceId: CODEX_INSTANCE_ID,
            modelSlug: "gpt-5.4",
            status: "idle",
          }),
        ],
        recordsByThread: new Map([
          [
            laneThreadId,
            {
              runs: [
                makeSupervisionRun({
                  threadId: laneThreadId,
                  id: "run:interrupted",
                  ordinal: 1,
                  status: "interrupted",
                  providerInstanceId: CODEX_INSTANCE_ID,
                }),
                makeSupervisionRun({
                  threadId: laneThreadId,
                  id: "run:interrupted-queued",
                  ordinal: 2,
                  status: "queued",
                  providerInstanceId: CODEX_INSTANCE_ID,
                  queueHeld: true,
                }),
              ],
            },
          ],
        ]),
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        yield* lane.syncLaneModels(target);
        assert.isTrue(
          fixture.commands.some(
            (command) => command.type === "provider.switch" && command.threadId === laneThreadId,
          ),
        );
        assert.isFalse(fixture.commands.some((command) => command.type === "queue.resume"));
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips settled targets and settled lanes during model sync", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-lane-settled-sync-",
      });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-settled-sync");
      const projectId = ProjectId.make("project:app");
      const settledTarget = ThreadId.make("thread:settled-sync-target");
      const settledLaneTarget = ThreadId.make("thread:settled-sync-lane");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botModelSelection: { instanceId: CLAUDE_INSTANCE_ID, model: "claude-sonnet-4-6" },
        },
        providers: [
          makeProvider(CODEX_INSTANCE_ID, "gpt-5.4"),
          makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6"),
        ],
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
            providerInstanceId: CLAUDE_INSTANCE_ID,
            modelSlug: "claude-sonnet-4-6",
          }),
          makeThreadShell({
            id: settledTarget,
            projectId,
            title: "Settled target",
            settledOverride: "settled",
          }),
          makeThreadShell({
            id: botLaneThreadIdFor(settledTarget),
            projectId,
            title: "Lane: Settled target",
            providerInstanceId: CODEX_INSTANCE_ID,
            modelSlug: "gpt-5.4",
            status: "idle",
          }),
          makeThreadShell({ id: settledLaneTarget, projectId, title: "Settled lane target" }),
          makeThreadShell({
            id: botLaneThreadIdFor(settledLaneTarget),
            projectId,
            title: "Lane: Settled lane target",
            providerInstanceId: CODEX_INSTANCE_ID,
            modelSlug: "gpt-5.4",
            status: "idle",
            settledOverride: "settled",
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        yield* lane.syncLaneModels(settledTarget);
        assert.equal(fixture.commands.length, 0);
        yield* lane.syncLaneModels(settledLaneTarget);
        assert.equal(fixture.commands.length, 0);
        yield* lane.syncLaneModels();
        assert.equal(fixture.commands.length, 0);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the lane charter and anchor before a caller prompt", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-prompt-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-prompt");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:lane-prompt");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({ id: target, projectId, title: "Fix", status: "running" }),
        ],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        yield* lane.ensureLane({
          targetThreadId: target,
          prompt: TrimmedNonEmptyString.make("investigate the failing CI"),
        });
        assert.equal(fixture.launchCalls.length, 1);
        const text = fixture.launchCalls[0]?.initialMessage?.text ?? "";
        assert.include(text, "You are the dedicated supervision lane for exactly one thread.");
        assert.include(text, String(target));
        assert.include(text, "<lane_state_anchor>");
        assert.include(text, "investigate the failing CI");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves the follow-up anchor and completed run when concurrent lane creation races",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-create-race-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-create-race");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-create-race");
        const runId = RunId.make("run:create-race-1");
        const launchStarted = yield* Deferred.make<void>();
        const releaseLaunch = yield* Deferred.make<void>();
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${baseDir}/scratch/bot`,
            }),
            makeThreadShell({ id: target, projectId, title: "Fix", latestRunId: runId }),
          ],
          onLaneEvent: (event) =>
            event === "launch"
              ? Deferred.succeed(launchStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseLaunch)),
                )
              : Effect.void,
        });

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const firstFiber = yield* lane
            .dispatchToLane({
              targetThreadId: target,
              text: "first failure",
              summary: "first failure",
              outcome: "failed",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(launchStarted);
          const secondFiber = yield* lane
            .dispatchToLane({
              targetThreadId: target,
              text: "second completion",
              summary: "second completion",
              outcome: "completed",
              completedRun: { threadId: target, runId },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.succeed(releaseLaunch, undefined);
          const [first, second] = yield* Effect.all([
            Fiber.join(firstFiber),
            Fiber.join(secondFiber),
          ]);
          assert.isTrue(first);
          assert.isTrue(second);
          assert.equal(fixture.launchCalls.length, 1);
          assert.equal(fixture.dispatches.length, 1);
          const followUp = fixture.dispatches[0]!;
          assert.equal(followUp.threadId, botLaneThreadIdFor(target));
          assert.notInclude(followUp.text, "<lane_state_anchor>");
          assert.include(followUp.text, "second completion");
          assert.deepEqual(followUp.notification?.source, {
            kind: "monitor",
            completedRuns: [{ threadId: target, runId }],
          });
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("delivers the first event with the lane launch and later events as follow-ups", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-dispatch-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-dispatch");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:lane-dispatch");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({ id: target, projectId, title: "Fix", status: "running" }),
        ],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const first = yield* lane.dispatchToLane({
          targetThreadId: target,
          text: "first failure body",
          summary: "first failure",
          outcome: "failed",
        });
        assert.isTrue(first);
        // One launch, no second queued message: the first event rode along with creation.
        assert.equal(fixture.launchCalls.length, 1);
        assert.equal(fixture.dispatches.length, 0);
        const initialText = fixture.launchCalls[0]?.initialMessage?.text ?? "";
        assert.include(initialText, "You are the dedicated supervision lane");
        assert.include(initialText, "first failure body");
        assert.include(initialText, "<lane_state_anchor>");

        const second = yield* lane.dispatchToLane({
          targetThreadId: target,
          text: "second failure body",
          summary: "second failure",
          outcome: "failed",
        });
        assert.isTrue(second);
        assert.equal(fixture.launchCalls.length, 1);
        assert.equal(fixture.dispatches.length, 1);
        const followUp = fixture.dispatches[0]!;
        assert.equal(followUp.threadId, botLaneThreadIdFor(target));
        assert.include(followUp.text, "second failure body");
        assert.notInclude(followUp.text, "<lane_state_anchor>");

        const overview = yield* lane.getRouterOverview();
        assert.equal(overview.totalBypassedEventCount, 2);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "clears stale lane_dispatch_failed cards when dispatchToLane succeeds for a new or existing lane",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-dispatch-clear-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-dispatch-clear");
        const projectId = ProjectId.make("project:app");
        const createdTarget = ThreadId.make("thread:lane-dispatch-clear-created");
        const existingTarget = ThreadId.make("thread:lane-dispatch-clear-existing");
        const existingLane = botLaneThreadIdFor(existingTarget);
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${baseDir}/scratch/bot`,
            }),
            makeThreadShell({ id: createdTarget, projectId, title: "Created" }),
            makeThreadShell({ id: existingTarget, projectId, title: "Existing" }),
            makeThreadShell({ id: existingLane, projectId, title: "Lane: Existing" }),
          ],
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          for (const target of [createdTarget, existingTarget]) {
            yield* lane.recordEscalation({
              kind: "lane_attention",
              targetThreadId: target,
              targetTitle: "Target",
              summary: `Supervision lane unavailable for "${String(target)}"`,
              detail: "The lane dispatch failed; events were forwarded to the global Bot router.",
              dedupeKey: `${String(target)}\0lane_dispatch_failed`,
            });
          }
          let overview = yield* lane.getRouterOverview();
          assert.equal(
            overview.inboxItems.filter((item) => item.kind === "lane_attention").length,
            2,
          );
          for (const target of [createdTarget, existingTarget]) {
            const delivered = yield* lane.dispatchToLane({
              targetThreadId: target,
              text: "run completed",
              summary: "Run completed",
              outcome: "completed",
            });
            assert.isTrue(delivered);
          }
          overview = yield* lane.getRouterOverview();
          assert.equal(
            overview.inboxItems.filter((item) => item.kind === "lane_attention").length,
            0,
          );
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes overview refreshes for real inbox changes and stays silent for no-ops", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-overview-refreshes-",
      });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-overview-refresh");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:overview-refresh");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({ id: target, projectId, title: "Fix" }),
        ],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const revisions = yield* Ref.make<ReadonlyArray<number>>([]);
        yield* lane.subscribeOverviewRefreshes.pipe(
          Stream.runForEach((revision) =>
            Ref.update(revisions, (items) => [...items, Number(revision)]),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const flush = Effect.gen(function* () {
          yield* TestClock.adjust(0);
          yield* Effect.yieldNow;
        });
        const readRevisions = () => Ref.get(revisions);
        const dismissNoop = yield* lane.dismissInboxItem("missing");
        assert.isFalse(dismissNoop.ok);
        yield* lane.resolveInboxItems({
          targetThreadId: target,
          kinds: ["watchdog_circuit_open"],
        });
        yield* flush;
        assert.deepEqual(yield* readRevisions(), []);

        yield* lane.recordEscalation({
          kind: "milestone_ready",
          targetThreadId: target,
          targetTitle: "Fix",
          summary: 'Run completed on "Fix"',
          detail: "run:overview-1",
          dedupeKey: `${String(target)}\0milestone_ready`,
        });
        yield* flush;
        assert.deepEqual(yield* readRevisions(), [1]);

        yield* lane.recordEscalation({
          kind: "milestone_ready",
          targetThreadId: target,
          targetTitle: "Fix",
          summary: 'Run completed on "Fix"',
          detail: "run:overview-1",
          dedupeKey: `${String(target)}\0milestone_ready`,
        });
        yield* flush;
        assert.deepEqual(yield* readRevisions(), [1]);

        yield* lane.resolveInboxItems({ targetThreadId: target, kinds: ["milestone_ready"] });
        yield* flush;
        assert.deepEqual(yield* readRevisions(), [1, 2]);

        yield* lane.resolveInboxItems({ targetThreadId: target, kinds: ["milestone_ready"] });
        yield* flush;
        assert.deepEqual(yield* readRevisions(), [1, 2]);

        yield* lane.recordEscalation({
          kind: "mention",
          targetThreadId: target,
          targetTitle: "Fix",
          summary: "Mentioned",
          dedupeKey: `${String(target)}\0mention\0m1`,
        });
        yield* flush;
        assert.deepEqual(yield* readRevisions(), [1, 2, 3]);
        const overview = yield* lane.getRouterOverview();
        const item = overview.inboxItems.find((candidate) => candidate.kind === "mention");
        assert.isDefined(item);
        const dismissed = yield* lane.dismissInboxItem(item!.id);
        assert.isTrue(dismissed.ok);
        yield* flush;
        assert.deepEqual(yield* readRevisions(), [1, 2, 3, 4]);
        const dismissedAgain = yield* lane.dismissInboxItem(item!.id);
        assert.isFalse(dismissedAgain.ok);
        yield* flush;
        assert.deepEqual(yield* readRevisions(), [1, 2, 3, 4]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "dispatches to an existing idle lane through the real send path when the message carries a notification",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-real-send-",
        });
        const botThreadId = ThreadId.make("bot:router-real-send");
        const targetThreadId = ThreadId.make("thread:real-send-target");
        const laneThreadId = botLaneThreadIdFor(targetThreadId);
        const projectId = ProjectId.make("project:app");
        const modelSelection = { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.1-codex" };
        const adapter = {
          instanceId: CODEX_INSTANCE_ID,
          driver: CODEX_DRIVER,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die(new Error("No provider process needed")),
        } as ProviderAdapter.ProviderAdapter["Service"];
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          providerInstances: {
            [CODEX_INSTANCE_ID]: { driver: CODEX_DRIVER, enabled: true },
          },
        };
        const replayLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "bot-lane-real-send" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          {
            runEffectWorker: false,
            settings,
          },
        );
        const layer = BotSupervisionLaneService.layer.pipe(
          Layer.provideMerge(BotLaneStateStore.layer),
          Layer.provide(
            Layer.succeed(
              ManagedProjectFolders.ManagedProjectFolders,
              ManagedProjectFolders.ManagedProjectFolders.of({
                scratchRoot: Effect.succeedSome(`${baseDir}/scratch`),
              } as never),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ThreadLaunchService.ThreadLaunchService,
              ThreadLaunchService.ThreadLaunchService.of({
                launch: () => Effect.die(new Error("unexpected lane launch")),
              } as never),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ProviderRegistry.ProviderRegistry,
              ProviderRegistry.ProviderRegistry.of({
                getProviders: Effect.succeed([makeProvider(CODEX_INSTANCE_ID, "gpt-5.1-codex")]),
              } as never),
            ),
          ),
          Layer.provideMerge(replayLayer),
          Layer.provide(NodeCrypto.layer),
          Layer.provideMerge(ServerSettings.layerTest(settings)),
          Layer.provideMerge(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const createThread = (threadId: ThreadId, title: string) =>
            orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${String(threadId)}`),
              threadId,
              projectId,
              title,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
          yield* createThread(botThreadId, "Router");
          yield* createThread(targetThreadId, "Target");
          yield* createThread(laneThreadId, "Lane: Target");
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const delivered = yield* lane.dispatchToLane({
            targetThreadId,
            text: "run completed",
            summary: "Run completed",
            outcome: "completed",
          });
          assert.isTrue(delivered);
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const projection = yield* projections.getThreadProjection(laneThreadId);
          assert.isTrue(projection.turnItems.some((item) => item.type === "notification"));
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports failure without counting or delivering when no lane can be ensured", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-ensure-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-missing");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:lane-ensure");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        // The Bot thread is gone, so ensureLane fails with `unavailable`.
        shells: [makeThreadShell({ id: target, projectId, title: "Fix", status: "running" })],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const delivered = yield* lane.dispatchToLane({
          targetThreadId: target,
          text: "failure body",
          summary: "failure",
          outcome: "failed",
        });
        assert.isFalse(delivered);
        assert.equal(fixture.launchCalls.length, 0);
        assert.equal(fixture.dispatches.length, 0);
        const overview = yield* lane.getRouterOverview();
        assert.equal(overview.totalBypassedEventCount, 0);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prunes in-memory lanes for targets that stop being supervised", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-prune-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-prune");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:lane-prune");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
          makeThreadShell({ id: target, projectId, title: "Fix", status: "running" }),
        ],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* lane.recordBypassedEvent({ targetThreadId: target, summary: "a failure" });
        let overview = yield* lane.getRouterOverview();
        assert.equal(overview.lanes.length, 1);

        yield* settings.updateSettings({ botExcludedThreadIds: [target] });
        overview = yield* lane.getRouterOverview();
        assert.equal(overview.lanes.length, 0);
        // Lifetime counters survive pruning.
        assert.equal(overview.totalBypassedEventCount, 1);

        // Re-watching the thread finds a pruned state, not the stale in-memory counters.
        yield* settings.updateSettings({ botExcludedThreadIds: [] });
        overview = yield* lane.getRouterOverview();
        assert.equal(overview.lanes.length, 1);
        assert.equal(overview.lanes[0]?.bypassedEventCount, 0);
        assert.equal(overview.totalBypassedEventCount, 1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("excludes settled targets while keeping an explicit active override", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-settled-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-settled");
      const projectId = ProjectId.make("project:app");
      const settledAt = ThreadId.make("thread:settled-at");
      const settledByOverride = ThreadId.make("thread:settled-override");
      const activeOverride = ThreadId.make("thread:active-override");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({
            id: settledAt,
            projectId,
            title: "Settled at",
            settledAt: NOW_UTC,
            status: "completed",
          }),
          makeThreadShell({
            id: settledByOverride,
            projectId,
            title: "Settled override",
            settledAt: NOW_UTC,
            settledOverride: "settled",
            status: "completed",
          }),
          makeThreadShell({
            id: activeOverride,
            projectId,
            title: "Active override",
            settledAt: NOW_UTC,
            settledOverride: "active",
            status: "completed",
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const overview = yield* lane.getRouterOverview();
        assert.deepEqual(
          overview.lanes.map((entry) => entry.targetThreadId),
          [activeOverride],
        );
        const summary = overview.lanes[0];
        assert.equal(summary?.targetStatus, "completed");
        assert.equal(summary?.targetHasPendingApprovals, false);
        assert.equal(summary?.targetHasPendingUserInput, false);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "clears supervision cards for a settled target while keeping issue proposals, Bot self-health cards, and lane dispatch",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-settled-card-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-settled-card");
        const projectId = ProjectId.make("project:app");
        const targetThreadId = ThreadId.make("thread:settled-card");
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${baseDir}/scratch/bot`,
            }),
            makeThreadShell({
              id: targetThreadId,
              projectId,
              title: "Merged PR",
              status: "completed",
            }),
          ],
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId,
            targetTitle: "Merged PR",
            summary: 'Run completed on "Merged PR"',
            detail: "run:settled",
            dedupeKey: `${String(targetThreadId)}\0milestone_ready`,
          });
          yield* lane.recordEscalation({
            kind: "mention",
            targetThreadId,
            targetTitle: "Merged PR",
            summary: '[Bot Mentioned] in "Merged PR"',
            dedupeKey: `${String(targetThreadId)}\0mention\0msg-1`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId,
            targetTitle: "Merged PR",
            summary: "Blocked",
            dedupeKey: `${String(targetThreadId)}\0lane_blocker\0run:settled`,
          });
          yield* lane.proposeIssueCreate({
            projectId,
            tracker: IssueTrackerKind.make("github"),
            title: "Proposed issue title",
            sourceThreadId: targetThreadId,
          });
          yield* lane.recordEscalation({
            kind: "watchdog_circuit_open",
            targetThreadId: botThreadId,
            targetTitle: "Router",
            summary: "Bot self-heal reached the retry limit",
            detail: "bot_self_unhealthy",
            dedupeKey: `${String(botThreadId)}\0watchdog_circuit_open\0bot_self_unhealthy`,
          });

          // The run then settles (e.g. its PR merged) after the milestone card was recorded.
          fixture.shells.set(
            targetThreadId,
            makeThreadShell({
              id: targetThreadId,
              projectId,
              title: "Merged PR",
              status: "completed",
              settledAt: NOW_UTC,
            }),
          );

          const overview = yield* lane.getRouterOverview();
          // Settled targets are hidden from lanes and their supervision cards are pruned by the
          // overview sweep, while issue_create_confirm and Bot self-health cards survive.
          assert.deepEqual(overview.lanes, []);
          assert.deepEqual(overview.inboxItems.map((item) => item.kind).toSorted(), [
            "issue_create_confirm",
            "watchdog_circuit_open",
          ]);
          const issueCard = overview.inboxItems.find(
            (item) => item.kind === "issue_create_confirm",
          );
          assert.equal(issueCard?.targetTitle, "Proposed issue title");
          const selfHealthCard = overview.inboxItems.find(
            (item) => item.kind === "watchdog_circuit_open",
          );
          assert.equal(selfHealthCard?.targetThreadId, botThreadId);

          // Lane ensure/dispatch must not degrade to `not_supervised` for a settled target.
          const ensured = yield* Effect.result(lane.ensureLane({ targetThreadId }));
          assert.isTrue(Result.isSuccess(ensured));
          const delivered = yield* lane.dispatchToLane({
            targetThreadId,
            text: "failure body",
            summary: "failure",
            outcome: "failed",
          });
          assert.isTrue(delivered);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports target status and pending approval or input flags on lane summaries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-target-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-target");
      const projectId = ProjectId.make("project:app");
      const approvalThread = ThreadId.make("thread:approval");
      const userInputThread = ThreadId.make("thread:user-input");
      const authRefreshThread = ThreadId.make("thread:auth-refresh");
      const heldThread = ThreadId.make("thread:held");
      const needsActionThread = ThreadId.make("thread:needs-action");
      const failedHeldThread = ThreadId.make("thread:failed-held");
      const activityThread = ThreadId.make("thread:activity");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({
            id: approvalThread,
            projectId,
            title: "Approval",
            status: "running",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req:approval"),
              kind: "command",
              createdAt: NOW_UTC,
            },
          }),
          makeThreadShell({
            id: userInputThread,
            projectId,
            title: "Input",
            status: "running",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req:input"),
              kind: "user_input",
              createdAt: NOW_UTC,
            },
          }),
          makeThreadShell({
            id: authRefreshThread,
            projectId,
            title: "Auth",
            status: "running",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req:auth"),
              kind: "auth_refresh",
              createdAt: NOW_UTC,
            },
          }),
          makeThreadShell({
            id: heldThread,
            projectId,
            title: "Held",
            status: "completed",
            pendingBackgroundTasks: [
              { taskId: TrimmedNonEmptyString.make("sub:held"), kind: "subagent" },
            ],
          }),
          makeThreadShell({
            id: needsActionThread,
            projectId,
            title: "Needs action",
            status: "completed",
            pendingBackgroundTasks: [
              {
                taskId: TrimmedNonEmptyString.make("cmd:signin"),
                kind: "command",
                awaited: true,
                needsUserAction: true,
              },
            ],
          }),
          makeThreadShell({
            id: failedHeldThread,
            projectId,
            title: "Failed held",
            status: "failed",
            pendingBackgroundTasks: [
              { taskId: TrimmedNonEmptyString.make("sub:failed"), kind: "subagent" },
            ],
          }),
          makeThreadShell({
            id: activityThread,
            projectId,
            title: "Activity",
            status: "completed",
            activityRunStatus: "running",
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const overview = yield* lane.getRouterOverview();
        const byTarget = new Map(
          overview.lanes.map((entry) => [entry.targetThreadId, entry] as const),
        );
        const expectSummary = (
          threadId: ThreadId,
          expected: {
            readonly targetStatus?: string;
            readonly approvals: boolean;
            readonly input: boolean;
          },
        ) => {
          const summary = byTarget.get(threadId);
          assert.equal(summary?.targetStatus, expected.targetStatus);
          assert.equal(summary?.targetHasPendingApprovals, expected.approvals);
          assert.equal(summary?.targetHasPendingUserInput, expected.input);
        };
        expectSummary(approvalThread, { targetStatus: "running", approvals: true, input: false });
        expectSummary(userInputThread, { targetStatus: "running", approvals: false, input: true });
        expectSummary(authRefreshThread, {
          targetStatus: "running",
          approvals: false,
          input: false,
        });
        expectSummary(heldThread, { targetStatus: "waiting", approvals: false, input: false });
        expectSummary(needsActionThread, {
          targetStatus: "waiting",
          approvals: false,
          input: true,
        });
        expectSummary(failedHeldThread, {
          targetStatus: "failed",
          approvals: false,
          input: false,
        });
        expectSummary(activityThread, { targetStatus: "running", approvals: false, input: false });
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refreshes deduped escalations in place, preserves bot_router watchdog alerts, and avoids TOCTOU pruning on overview",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-inbox-dedupe-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-dedupe");
        const projectId = ProjectId.make("project:app");
        const threadA = ThreadId.make("thread:dedupe-a");
        const threadB = ThreadId.make("thread:dedupe-b");
        const threadC = ThreadId.make("thread:dedupe-c");
        const syncCalls: Array<ThreadId> = [];
        let pauseNextLanePath = false;
        const lanePathEntered = yield* Deferred.make<void>();
        const releaseLanePath = yield* Deferred.make<void>();
        const laneStoreLayer = Layer.mock(BotLaneStateStore.BotLaneStateStore)({
          lanePathFor: (threadId) =>
            Effect.gen(function* () {
              if (pauseNextLanePath && threadId === threadB) {
                pauseNextLanePath = false;
                yield* Deferred.succeed(lanePathEntered, undefined);
                yield* Deferred.await(releaseLanePath);
              }
              return `${baseDir}/lanes/${String(threadId)}.md`;
            }),
          syncLane: (syncInput) =>
            Effect.sync(() => {
              syncCalls.push(syncInput.threadId);
              return {
                threadId: syncInput.threadId,
                path: `${baseDir}/lanes/${String(syncInput.threadId)}.md`,
                exists: false,
                content: null,
                updatedAt: null,
              };
            }),
          buildRecoveryAnchor: () => Effect.succeed(null),
        });
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: threadA, projectId, title: "Alpha" }),
            makeThreadShell({ id: threadB, projectId, title: "Beta" }),
          ],
          laneStoreLayer,
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: threadA,
            targetTitle: "Alpha",
            summary: 'Run completed on "Alpha"',
            detail: "run:1",
            dedupeKey: `${String(threadA)}\0milestone_ready`,
          });
          yield* TestClock.adjust("1 second");
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: threadB,
            targetTitle: "Beta",
            summary: 'Run completed on "Beta"',
            detail: "run:b1",
            dedupeKey: `${String(threadB)}\0milestone_ready`,
          });
          yield* TestClock.adjust("1 second");
          fixture.shells.set(
            threadA,
            makeThreadShell({ id: threadA, projectId, title: "Alpha renamed" }),
          );
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: threadA,
            targetTitle: "Alpha renamed",
            summary: 'Run completed on "Alpha renamed"',
            detail: "run:2",
            dedupeKey: `${String(threadA)}\0milestone_ready`,
          });

          let overview = yield* lane.getRouterOverview();
          const milestones = overview.inboxItems.filter((item) => item.kind === "milestone_ready");
          assert.equal(milestones.length, 2);
          assert.equal(milestones[0]?.targetThreadId, threadA);
          assert.equal(milestones[0]?.targetTitle, "Alpha renamed");
          assert.equal(milestones[0]?.summary, 'Run completed on "Alpha renamed"');
          assert.equal(milestones[0]?.detail, "run:2");
          assert.equal(milestones[1]?.targetThreadId, threadB);
          assert.equal(syncCalls.length, 3);
          const refreshedCreatedAt = milestones[0]?.createdAt;
          const escalatedAfterRefresh = overview.totalEscalatedEventCount;

          // An identical replay must not double-count, re-sort, or flush laneStore again.
          yield* TestClock.adjust("5 seconds");
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: threadA,
            targetTitle: "Alpha renamed",
            summary: 'Run completed on "Alpha renamed"',
            detail: "run:2",
            dedupeKey: `${String(threadA)}\0milestone_ready`,
          });
          overview = yield* lane.getRouterOverview();
          assert.equal(overview.totalEscalatedEventCount, escalatedAfterRefresh);
          assert.equal(syncCalls.length, 3);
          assert.equal(
            overview.inboxItems.find((item) => item.targetThreadId === threadA)?.createdAt,
            refreshedCreatedAt,
          );

          // Bot Router's own watchdog alerts survive getRouterOverview even when botThreadId is
          // excluded from isSupervisedTarget or absent from the active shell snapshot.
          yield* lane.recordEscalation({
            kind: "watchdog_circuit_open",
            targetThreadId: botThreadId,
            targetTitle: "Router",
            summary: "Bot self-heal reached the retry limit",
            detail: "bot_self_unhealthy",
            dedupeKey: `${String(botThreadId)}\0watchdog_circuit_open\0bot_self_unhealthy`,
          });
          fixture.shells.delete(botThreadId);

          // An issue_create_confirm card stays even if its source thread is excluded; supervision cards prune.
          const proposal = yield* lane.proposeIssueCreate({
            projectId,
            tracker: IssueTrackerKind.make("meituan"),
            title: "Keep user confirmation",
            sourceThreadId: threadA,
          });
          yield* settings.updateSettings({ botExcludedThreadIds: [threadA] });
          overview = yield* lane.getRouterOverview();
          assert.isFalse(
            overview.inboxItems.some(
              (item) => item.targetThreadId === threadA && item.kind === "milestone_ready",
            ),
          );
          assert.isTrue(overview.inboxItems.some((item) => item.id === proposal.id));
          assert.isTrue(overview.inboxItems.some((item) => item.targetThreadId === threadB));
          assert.isTrue(
            overview.inboxItems.some(
              (item) =>
                item.targetThreadId === botThreadId && item.kind === "watchdog_circuit_open",
            ),
          );

          // TOCTOU: an escalation recorded after getRouterOverview captured its shell snapshot
          // must not be pruned against the stale activeTargetIds set.
          pauseNextLanePath = true;
          const overviewFiber = yield* Effect.forkChild(lane.getRouterOverview());
          yield* Deferred.await(lanePathEntered);
          fixture.shells.set(threadC, makeThreadShell({ id: threadC, projectId, title: "Gamma" }));
          yield* lane.recordEscalation({
            kind: "mention",
            targetThreadId: threadC,
            targetTitle: "Gamma",
            summary: '[Bot Mentioned] in "Gamma"',
            dedupeKey: `${String(threadC)}\0mention\0msg-1`,
          });
          yield* Deferred.succeed(releaseLanePath, undefined);
          overview = yield* Fiber.join(overviewFiber);
          assert.isTrue(
            overview.inboxItems.some(
              (item) => item.targetThreadId === threadC && item.kind === "mention",
            ),
          );
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "escalates verified milestones and blockers from a lane with dedupe and supersession guards",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-escalate-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-escalate");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-escalate");
        const laneThreadId = botLaneThreadIdFor(target);
        const run1 = RunId.make("run:escalate-1");
        const run2 = RunId.make("run:escalate-2");
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${baseDir}/scratch/bot`,
            }),
            makeThreadShell({
              id: target,
              projectId,
              title: "Fix CI",
              status: "completed",
              latestRunId: run1,
            }),
          ],
        });

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: target,
            targetTitle: "Fix CI",
            summary: "Supervision lane unavailable",
            detail: "The lane dispatch failed; events were forwarded to the global Bot router.",
            dedupeKey: `${String(target)}\0lane_dispatch_failed\0m1`,
          });
          const milestone = yield* lane.escalateFromLane({
            laneThreadId,
            kind: "milestone_ready",
            summary: "CI is green",
            detail: "All checks passed",
            sourceRunId: run1,
          });
          assert.isTrue(milestone.escalated);
          assert.equal(milestone.reason, "escalated");
          assert.equal(milestone.targetThreadId, target);
          // A verified milestone records an inbox card silently without waking the Router LLM.
          assert.equal(fixture.commands.length, 0);
          let overview = yield* lane.getRouterOverview();
          const milestones = overview.inboxItems.filter((item) => item.kind === "milestone_ready");
          assert.lengthOf(milestones, 1);
          assert.equal(milestones[0]?.targetThreadId, target);
          assert.equal(milestones[0]?.targetTitle, "Fix CI");
          assert.equal(milestones[0]?.detail, "run:escalate-1");
          assert.lengthOf(
            overview.inboxItems.filter((item) => item.kind === "lane_attention"),
            0,
          );

          const duplicate = yield* lane.escalateFromLane({
            laneThreadId,
            kind: "milestone_ready",
            summary: "CI is green",
            detail: "All checks passed",
            sourceRunId: run1,
          });
          assert.isFalse(duplicate.escalated);
          assert.equal(duplicate.reason, "duplicate");
          assert.equal(duplicate.targetThreadId, target);
          assert.equal(fixture.commands.length, 0);

          fixture.shells.set(
            target,
            makeThreadShell({
              id: target,
              projectId,
              title: "Fix CI",
              status: "running",
              latestRunId: run2,
            }),
          );
          const superseded = yield* lane.escalateFromLane({
            laneThreadId,
            kind: "milestone_ready",
            summary: "Old run done",
            sourceRunId: run1,
          });
          assert.isFalse(superseded.escalated);
          assert.equal(superseded.reason, "superseded");
          assert.equal(superseded.targetThreadId, target);
          assert.equal(fixture.commands.length, 0);
          overview = yield* lane.getRouterOverview();
          assert.equal(
            overview.inboxItems.filter((item) => item.kind === "milestone_ready").length,
            1,
          );

          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: target,
            targetTitle: "Fix CI",
            summary: "Supervision lane unavailable",
            detail: "The lane dispatch failed; events were forwarded to the global Bot router.",
            dedupeKey: `${String(target)}\0lane_dispatch_failed\0legacy`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: target,
            targetTitle: "Fix CI",
            summary: "Supervision lane unavailable",
            detail: "The lane dispatch failed; events were forwarded to the global Bot router.",
            dedupeKey: `${String(target)}\0lane_dispatch_failed`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: target,
            targetTitle: "Fix CI",
            summary: "Lane cycle limit",
            detail: "cycle-1",
            dedupeKey: `${String(target)}\0lane_cycle_limit\0cycle-1`,
          });
          const blockerInput = {
            laneThreadId,
            kind: "blocker" as const,
            summary: "Force push needs approval",
            detail: "Pushing to main requires confirmation",
            sourceRunId: run2,
          };
          const blocker = yield* lane.escalateFromLane(blockerInput);
          assert.isTrue(blocker.escalated);
          assert.equal(blocker.reason, "escalated");
          assert.equal(blocker.targetThreadId, target);
          assert.equal(fixture.commands.length, 1);
          const blockerWake = fixture.commands[0]!;
          assert.equal(blockerWake.type, "message.dispatch");
          if (blockerWake.type === "message.dispatch") {
            assert.equal(blockerWake.threadId, botThreadId);
            assert.include(blockerWake.text, "Force push needs approval");
            assert.include(blockerWake.text, "Pushing to main requires confirmation");
            assert.include(blockerWake.text, "ask for direction");
            assert.deepEqual(blockerWake.notification?.source, { kind: "monitor" });
            assert.equal(blockerWake.notification?.outcome, "failed");
          }
          overview = yield* lane.getRouterOverview();
          const blockers = overview.inboxItems.filter((item) => item.kind === "lane_attention");
          assert.lengthOf(blockers, 2);
          assert.isFalse(
            blockers.some(
              (item) =>
                item.detail ===
                "The lane dispatch failed; events were forwarded to the global Bot router.",
            ),
          );
          const blockerCard = blockers.find(
            (item) => item.detail === "Pushing to main requires confirmation",
          );
          assert.equal(blockerCard?.targetThreadId, target);
          assert.include(blockerCard?.summary ?? "", "Force push needs approval");
          assert.isTrue(blockers.some((item) => item.detail === "cycle-1"));
          const duplicateBlocker = yield* lane.escalateFromLane(blockerInput);
          assert.isFalse(duplicateBlocker.escalated);
          assert.equal(duplicateBlocker.reason, "duplicate");
          assert.equal(fixture.commands.length, 1);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reports invalid, disabled, unsupervised, and unavailable lane escalations without recording them",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-escalate-reject-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-reject");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-reject");
        const laneThreadId = botLaneThreadIdFor(target);
        const runId = RunId.make("run:reject-1");
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${baseDir}/scratch/bot`,
            }),
            makeThreadShell({
              id: target,
              projectId,
              title: "Fix",
              latestRunId: runId,
            }),
          ],
        });

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const settings = yield* ServerSettings.ServerSettingsService;
          const invalid = yield* lane.escalateFromLane({
            laneThreadId: ThreadId.make("thread:not-a-lane"),
            kind: "milestone_ready",
            summary: "Not a lane",
          });
          assert.isFalse(invalid.escalated);
          assert.equal(invalid.reason, "invalid_lane");
          assert.isNull(invalid.targetThreadId);

          yield* settings.updateSettings({ botEnabled: false });
          const disabled = yield* lane.escalateFromLane({
            laneThreadId,
            kind: "milestone_ready",
            summary: "Bot off",
            sourceRunId: runId,
          });
          assert.isFalse(disabled.escalated);
          assert.equal(disabled.reason, "disabled");
          assert.equal(disabled.targetThreadId, target);
          yield* settings.updateSettings({ botEnabled: true });

          yield* settings.updateSettings({
            botGlobalSupervision: false,
            botWatchedThreadIds: [],
          });
          const notSupervised = yield* lane.escalateFromLane({
            laneThreadId,
            kind: "milestone_ready",
            summary: "Not watched",
            sourceRunId: runId,
          });
          assert.isFalse(notSupervised.escalated);
          assert.equal(notSupervised.reason, "not_supervised");
          assert.equal(notSupervised.targetThreadId, target);
          yield* settings.updateSettings({ botGlobalSupervision: true });

          yield* settings.updateSettings({ botThreadId: null });
          const unavailable = yield* lane.escalateFromLane({
            laneThreadId,
            kind: "milestone_ready",
            summary: "No router",
            sourceRunId: runId,
          });
          assert.isFalse(unavailable.escalated);
          assert.equal(unavailable.reason, "unavailable");
          assert.equal(unavailable.targetThreadId, target);
          yield* settings.updateSettings({ botThreadId });
          fixture.shells.delete(botThreadId);
          const missingRouter = yield* lane.escalateFromLane({
            laneThreadId,
            kind: "milestone_ready",
            summary: "Missing router",
            sourceRunId: runId,
          });
          assert.isFalse(missingRouter.escalated);
          assert.equal(missingRouter.reason, "unavailable");

          assert.equal(fixture.commands.length, 0);
          const overview = yield* lane.getRouterOverview();
          assert.equal(overview.inboxItems.length, 0);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "returns dispatch_failed without poisoning dedupe so a lane escalation can be retried",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-escalate-fail-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-dispatch-fail");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-dispatch-fail");
        const laneThreadId = botLaneThreadIdFor(target);
        const runId = RunId.make("run:dispatch-fail-1");
        const dispatchFailure = { value: true };
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${baseDir}/scratch/bot`,
            }),
            makeThreadShell({
              id: target,
              projectId,
              title: "Fix",
              latestRunId: runId,
            }),
          ],
          dispatchFailure,
        });

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const input = {
            laneThreadId,
            kind: "blocker" as const,
            summary: "Ready to report",
            sourceRunId: runId,
          };
          const failed = yield* lane.escalateFromLane(input);
          assert.isFalse(failed.escalated);
          assert.equal(failed.reason, "dispatch_failed");
          assert.equal(failed.targetThreadId, target);
          assert.equal(fixture.commands.length, 0);
          let overview = yield* lane.getRouterOverview();
          assert.equal(overview.inboxItems.length, 0);
          assert.equal(overview.totalEscalatedEventCount, 0);

          dispatchFailure.value = false;
          const retried = yield* lane.escalateFromLane(input);
          assert.isTrue(retried.escalated);
          assert.equal(retried.reason, "escalated");
          assert.equal(fixture.commands.length, 1);
          overview = yield* lane.getRouterOverview();
          assert.equal(overview.inboxItems.length, 1);
          assert.equal(overview.totalEscalatedEventCount, 1);
          const duplicate = yield* lane.escalateFromLane(input);
          assert.isFalse(duplicate.escalated);
          assert.equal(duplicate.reason, "duplicate");
          assert.equal(fixture.commands.length, 1);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("clears stale lane blocker and cycle limit cards when a milestone is reported", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-lane-milestone-clear-",
      });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-milestone-clear");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:lane-milestone-clear");
      const laneThreadId = botLaneThreadIdFor(target);
      const runId = RunId.make("run:milestone-clear-1");
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({ id: target, projectId, title: "Fix", latestRunId: runId }),
        ],
      });

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        yield* lane.recordEscalation({
          kind: "lane_attention",
          targetThreadId: target,
          targetTitle: "Fix",
          summary: "Cycle limit card",
          detail: String(runId),
          dedupeKey: `${String(target)}\0lane_cycle_limit\0${String(runId)}`,
        });
        const blocker = yield* lane.escalateFromLane({
          laneThreadId,
          kind: "blocker",
          summary: "Need a decision",
          sourceRunId: runId,
        });
        assert.isTrue(blocker.escalated);
        let overview = yield* lane.getRouterOverview();
        assert.equal(overview.inboxItems.length, 2);

        const milestone = yield* lane.escalateFromLane({
          laneThreadId,
          kind: "milestone_ready",
          summary: "Milestone ready",
          sourceRunId: runId,
        });
        assert.isTrue(milestone.escalated);
        overview = yield* lane.getRouterOverview();
        assert.deepEqual(
          overview.inboxItems.map((item) => item.kind),
          ["milestone_ready"],
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps lane_blocker and lane_cycle_limit cards when watchdog resolutions exclude their prefixes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-escalate-exclude-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-exclude");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-exclude");
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: target, projectId, title: "Fix" }),
          ],
        });

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: target,
            targetTitle: "Fix",
            summary: "Blocker card",
            detail: "run:b",
            dedupeKey: `${String(target)}\0lane_blocker\0run:b`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: target,
            targetTitle: "Fix",
            summary: "Cycle card",
            detail: "run:c",
            dedupeKey: `${String(target)}\0lane_cycle_limit\0run:c`,
          });
          yield* lane.recordEscalation({
            kind: "watchdog_confirmation",
            targetThreadId: target,
            targetTitle: "Fix",
            summary: "Watchdog card",
            detail: "wd",
            dedupeKey: `${String(target)}\0watchdog_confirmation\0wd`,
          });
          const exclude = [
            `${String(target)}\0lane_blocker\0`,
            `${String(target)}\0lane_cycle_limit\0`,
          ];
          yield* lane.resolveInboxItems({
            targetThreadId: target,
            kinds: ["watchdog_circuit_open", "watchdog_confirmation"],
            excludeDedupeKeyPrefixes: exclude,
          });
          let overview = yield* lane.getRouterOverview();
          assert.equal(
            overview.inboxItems.filter((item) => item.kind === "watchdog_confirmation").length,
            0,
          );
          let cards = overview.inboxItems.filter((item) => item.kind === "lane_attention");
          assert.deepEqual(cards.map((item) => item.summary).toSorted(), [
            "Blocker card",
            "Cycle card",
          ]);
          yield* lane.resolveInboxItems({
            targetThreadId: target,
            kinds: ["watchdog_circuit_open", "watchdog_confirmation", "lane_attention"],
            excludeDedupeKeyPrefixes: exclude,
          });
          overview = yield* lane.getRouterOverview();
          cards = overview.inboxItems.filter((item) => item.kind === "lane_attention");
          assert.deepEqual(cards.map((item) => item.summary).toSorted(), [
            "Blocker card",
            "Cycle card",
          ]);
          yield* lane.resolveInboxItems({
            targetThreadId: target,
            kinds: ["lane_attention"],
          });
          overview = yield* lane.getRouterOverview();
          cards = overview.inboxItems.filter((item) => item.kind === "lane_attention");
          assert.equal(cards.length, 0);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("deduplicates concurrent lane escalations while the first dispatch is in flight", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-lane-escalate-concurrent-",
      });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-concurrent");
      const projectId = ProjectId.make("project:app");
      const target = ThreadId.make("thread:lane-concurrent");
      const laneThreadId = botLaneThreadIdFor(target);
      const runId = RunId.make("run:concurrent-1");
      const dispatchStarted = yield* Deferred.make<void>();
      const fixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({
            id: target,
            projectId,
            title: "Fix",
            latestRunId: runId,
          }),
        ],
        dispatchDelay: true,
        dispatchStarted,
      });

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const input = {
          laneThreadId,
          kind: "blocker" as const,
          summary: "Ready to report",
          sourceRunId: runId,
        };
        const fiber = yield* Effect.all(
          [lane.escalateFromLane(input), lane.escalateFromLane(input)],
          { concurrency: 2 },
        ).pipe(Effect.forkChild);
        yield* Deferred.await(dispatchStarted);
        yield* TestClock.adjust("2 millis");
        const results = yield* Fiber.join(fiber);
        assert.isTrue(results[0]?.escalated);
        assert.equal(results[0]?.reason, "escalated");
        assert.isFalse(results[1]?.escalated);
        assert.equal(results[1]?.reason, "duplicate");
        assert.equal(fixture.commands.length, 1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "narrows global overview snapshot to listed unsettled threads and batches missing delivery target lookups",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-overview-global-narrow-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:overview-global-narrow");
        const projectId = ProjectId.make("project:app");
        const activeTargetId = ThreadId.make("thread:overview-active");
        const settledDeliveryId = ThreadId.make("thread:overview-settled-delivery");
        const subagentId = ThreadId.make("thread:overview-subagent");
        const sideChatId = ThreadId.make("thread:overview-side-chat");
        const shellSnapshotOptions: Array<ProjectionStore.ShellSnapshotOptions | undefined> = [];
        let workItems: ReadonlyArray<WorkItem> = [];
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${baseDir}/scratch/bot`,
            }),
            makeThreadShell({ id: activeTargetId, projectId, title: "Active target" }),
            makeThreadShell({
              id: settledDeliveryId,
              projectId,
              title: "Settled delivery source",
              settledAt: NOW_UTC,
              settledOverride: "settled",
            }),
            makeThreadShell({
              id: subagentId,
              projectId,
              title: "Subagent",
              relationshipToParent: "subagent",
            }),
            makeThreadShell({
              id: sideChatId,
              projectId,
              title: "Side chat",
              sideChat: true,
            }),
          ],
          shellSnapshotOptions,
        });
        const layer = fixture.layer.pipe(
          Layer.provide(
            Layer.mock(WorkItems.WorkItemService)({
              listActiveFull: () => Effect.succeed(workItems),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const first = yield* lane.getRouterOverview();
          assert.deepEqual(shellSnapshotOptions, [
            { location: "active", listedOnly: true, unsettledOnly: true },
          ]);
          assert.deepEqual(
            first.lanes.map((entry) => entry.targetThreadId),
            [activeTargetId],
          );

          shellSnapshotOptions.length = 0;
          workItems = [makeDeliveryWorkItem({ threadId: settledDeliveryId })];
          const second = yield* lane.getRouterOverview();
          assert.deepEqual(shellSnapshotOptions, [
            { location: "active", listedOnly: true, unsettledOnly: true },
            { location: "active", threadIds: [settledDeliveryId] },
          ]);
          assert.deepEqual(
            second.lanes.map((entry) => entry.targetThreadId),
            [activeTargetId],
          );
          const deliveryItem = second.inboxItems.find((item) => item.kind === "delivery_attention");
          assert.equal(deliveryItem?.targetThreadId, settledDeliveryId);
          assert.equal(deliveryItem?.laneThreadId, botLaneThreadIdFor(settledDeliveryId));
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "narrows targeted overview snapshot by watched threadIds and skips SQLite when no targets remain",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-overview-targeted-narrow-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:overview-targeted-narrow");
        const projectId = ProjectId.make("project:app");
        const watchedId = ThreadId.make("thread:overview-watched");
        const excludedId = ThreadId.make("thread:overview-excluded");
        const unwatchedId = ThreadId.make("thread:overview-unwatched");
        const shellSnapshotOptions: Array<ProjectionStore.ShellSnapshotOptions | undefined> = [];
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: false,
            botWatchedThreadIds: [
              watchedId,
              excludedId,
              botThreadId,
              botLaneThreadIdFor(watchedId),
            ],
            botExcludedThreadIds: [excludedId],
          },
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router live title",
              worktreePath: `${baseDir}/scratch/bot`,
            }),
            makeThreadShell({ id: watchedId, projectId, title: "Watched" }),
            makeThreadShell({ id: excludedId, projectId, title: "Excluded" }),
            makeThreadShell({ id: unwatchedId, projectId, title: "Unwatched" }),
          ],
          shellSnapshotOptions,
        });

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: watchedId,
            targetTitle: "Watched",
            summary: 'Run completed on "Watched"',
            dedupeKey: `${String(watchedId)}\0milestone_ready`,
          });
          yield* lane.recordEscalation({
            kind: "watchdog_circuit_open",
            targetThreadId: botThreadId,
            targetTitle: "Router stale title",
            summary: "Bot self-heal reached the retry limit",
            dedupeKey: `${String(botThreadId)}\0watchdog_circuit_open`,
          });

          const first = yield* lane.getRouterOverview();
          assert.equal(shellSnapshotOptions.length, 1);
          assert.equal(shellSnapshotOptions[0]?.location, "active");
          assert.deepEqual(
            [...(shellSnapshotOptions[0]?.threadIds ?? [])].toSorted(),
            [watchedId, botLaneThreadIdFor(watchedId), botThreadId].toSorted(),
          );
          assert.deepEqual(
            first.lanes.map((entry) => entry.targetThreadId),
            [watchedId],
          );
          const selfHealth = first.inboxItems.find((item) => item.kind === "watchdog_circuit_open");
          assert.equal(selfHealth?.targetTitle, "Router live title");

          // With no watched threads and no bot self-health inbox entry, overview skips
          // getShellSnapshot completely while still pruning the unwatched target's stale card.
          yield* lane.dismissInboxItem(selfHealth!.id);
          yield* settings.updateSettings({ botWatchedThreadIds: [] });
          shellSnapshotOptions.length = 0;
          const second = yield* lane.getRouterOverview();
          assert.deepEqual(shellSnapshotOptions, []);
          assert.deepEqual(second.lanes, []);
          assert.deepEqual(second.inboxItems, []);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotWatchReactor supervision routing", () => {
  it.effect(
    "bypasses the router for lane-worthy events and escalates only high-signal decisions",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router");
        const workerThreadId = ThreadId.make("thread:worker");
        const cleanThreadId = ThreadId.make("thread:clean");
        const projectId = ProjectId.make("project:app");
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "Router" })],
          [
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix CI",
              status: "running",
              pullRequests: [makePullRequestLink(7, "open", { watched: true })],
            }),
          ],
          [cleanThreadId, makeThreadShell({ id: cleanThreadId, projectId, title: "Ship" })],
        ]);
        const wakes =
          yield* Queue.unbounded<
            Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>
          >();
        const domainEventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const bypassRef = yield* Ref.make(0);
        const dispatchesRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef,
          dispatchesRef,
          escalationsRef,
          resolvedRef,
          botThreadId,
        });
        const settingsRef = yield* Ref.make<ServerSettingsType>({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "哈基米",
          botGlobalSupervision: true,
          botWatchedThreadIds: [],
          botExcludedThreadIds: [],
        });
        const layer = BotWatchReactor.layer.pipe(
          Layer.provideMerge(MilestoneHub.layer),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(domainEventQueue),
              dispatch: (command) =>
                command.type === "message.dispatch"
                  ? Queue.offer(wakes, command).pipe(
                      Effect.as({ sequence: 1, storedEvents: [] } as never),
                    )
                  : Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Ref.get(settingsRef),
              updateSettings: (patch) =>
                Ref.updateAndGet(settingsRef, (current) => applyBotSettingsPatch(current, patch)),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(ENV_ID),
            }),
          ),
          Layer.provide(Layer.mock(BotService.BotService)({})),
          Layer.provideMerge(laneServiceLayer),
          Layer.provide(NodeCrypto.layer),
        );

        let milestoneSeq = 0;
        const nextId = () => MilestoneId.make(`milestone:${++milestoneSeq}`);
        const runSettled = (
          threadId: ThreadId,
          outcome: "completed" | "failed",
        ): MilestoneEvent => ({
          id: nextId(),
          type: "thread.run_settled",
          occurredAt: NOW_ISO,
          projectId,
          threadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          runId: RunId.make(`run:${milestoneSeq}`),
          outcome,
        });
        const approvalRequestId = RuntimeRequestId.make("req:approval");
        const needsInput = (
          threadId: ThreadId,
          kind: "user_input" | "approval",
        ): MilestoneEvent => ({
          id: nextId(),
          type: "thread.needs_input",
          occurredAt: NOW_ISO,
          projectId,
          threadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          requestId: approvalRequestId,
          kind,
        });
        const prWatchWake = (input: {
          readonly threadId: ThreadId;
          readonly outcome: "failed" | "updated" | "completed";
          readonly watchEnded: boolean;
        }): MilestoneEvent => ({
          id: nextId(),
          type: "pr.watch_wake",
          occurredAt: NOW_ISO,
          projectId,
          threadId: input.threadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          pullRequests: [
            {
              host: TrimmedNonEmptyString.make("github.com"),
              repository: TrimmedNonEmptyString.make("acme/app"),
              number: PositiveInt.make(7),
            },
          ],
          outcome: input.outcome,
          summary: "CI is failing",
          watchEnded: input.watchEnded,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          const advance = Effect.gen(function* () {
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
          });

          yield* hub.publish(runSettled(workerThreadId, "failed"));
          yield* advance;
          assert.equal(yield* Queue.size(wakes), 0);
          assert.equal((yield* Ref.get(dispatchesRef)).length, 1);
          // Auto-remediation is on by default: the lane must drive the coding thread, never edit
          // application code in its own coordination workspace.
          const failureDispatch = (yield* Ref.get(dispatchesRef))[0]!;
          assert.include(failureDispatch.text, "t3_thread_send");
          assert.notInclude(failureDispatch.text, "fix it here and push");

          // A mid-watch PR update wakes the coding thread itself and is ignored here.
          yield* hub.publish(
            prWatchWake({ threadId: workerThreadId, outcome: "updated", watchEnded: false }),
          );
          yield* advance;
          assert.equal(yield* Queue.size(wakes), 0);
          assert.equal((yield* Ref.get(dispatchesRef)).length, 1);

          // A finished watch that did not complete is handled by the supervision lane.
          yield* hub.publish(
            prWatchWake({ threadId: workerThreadId, outcome: "updated", watchEnded: true }),
          );
          yield* advance;
          assert.equal(yield* Queue.size(wakes), 0);
          assert.equal((yield* Ref.get(dispatchesRef)).length, 2);
          const prDispatch = (yield* Ref.get(dispatchesRef))[1]!;
          assert.equal(prDispatch.outcome, "updated");
          assert.include(prDispatch.text, "t3_thread_send");
          assert.notInclude(prDispatch.text, "here and push");

          yield* hub.publish(runSettled(workerThreadId, "completed"));
          yield* advance;
          assert.equal(yield* Queue.size(wakes), 0);
          assert.equal((yield* Ref.get(dispatchesRef)).length, 2);

          yield* hub.publish(runSettled(cleanThreadId, "completed"));
          yield* advance;
          assert.equal(yield* Queue.size(wakes), 0);
          assert.equal((yield* Ref.get(dispatchesRef)).length, 2);
          let escalations = yield* Ref.get(escalationsRef);
          // A completed run with a watched PR still open stays silent; the clean thread records a card.
          assert.isFalse(
            escalations.some(
              (entry) =>
                entry.kind === "milestone_ready" && entry.targetThreadId === workerThreadId,
            ),
          );
          const cleanMilestone = escalations.find(
            (entry) => entry.kind === "milestone_ready" && entry.targetThreadId === cleanThreadId,
          );
          assert.isDefined(cleanMilestone);
          assert.equal(cleanMilestone?.detail, "run:5");

          yield* hub.publish(needsInput(workerThreadId, "approval"));
          yield* advance;
          assert.equal(yield* Queue.size(wakes), 0);
          escalations = yield* Ref.get(escalationsRef);
          assert.isTrue(escalations.some((entry) => entry.kind === "approval"));

          yield* Queue.offer(
            domainEventQueue,
            makeUserMessageEvent({
              id: MessageId.make("msg:mention"),
              threadId: cleanThreadId,
              text: "请@哈基米 check this",
            }),
          );
          yield* TestClock.adjust(0);
          const mentionWake = yield* Queue.take(wakes);
          assert.include(mentionWake.text, "Mentioned");
          escalations = yield* Ref.get(escalationsRef);
          assert.isTrue(escalations.some((entry) => entry.kind === "mention"));

          yield* hub.publish({
            id: nextId(),
            type: "thread.input_resolved",
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "user" },
            isSubagentChild: false,
            requestId: approvalRequestId,
            kind: "approval",
            resolution: "resolved",
          });
          const laneApprovalRequestId = RuntimeRequestId.make("req:lane-approval");
          yield* hub.publish({
            id: nextId(),
            type: "thread.input_resolved",
            occurredAt: NOW_ISO,
            projectId,
            threadId: botLaneThreadIdFor(workerThreadId),
            parentThreadId: null,
            actor: { type: "user" },
            isSubagentChild: false,
            requestId: laneApprovalRequestId,
            kind: "approval",
            resolution: "resolved",
          });
          yield* TestClock.adjust(0);
          const resolutions = yield* Ref.get(resolvedRef);
          const approvalResolution = resolutions.find(
            (entry) => entry.requestId === approvalRequestId,
          );
          assert.equal(approvalResolution?.targetThreadId, workerThreadId);
          assert.deepEqual(approvalResolution?.kinds, ["approval", "user_input"]);
          const laneApprovalResolution = resolutions.find(
            (entry) => entry.requestId === laneApprovalRequestId,
          );
          assert.equal(laneApprovalResolution?.targetThreadId, workerThreadId);
          assert.deepEqual(laneApprovalResolution?.kinds, ["approval", "user_input"]);

          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const overview = yield* lane.getRouterOverview();
          assert.equal(overview.totalBypassedEventCount, 2);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "routes completed runs to the supervision lane, preserves pr.watch_wake escalation, and coalesces same-thread completions even with a null latestRunId",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-reactor-dedupe-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-dedupe");
        const workerThreadId = ThreadId.make("thread:worker-dedupe");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const laneStoreLayer = Layer.mock(BotLaneStateStore.BotLaneStateStore)({
          lanePathFor: (threadId) => Effect.succeed(`${baseDir}/lanes/${String(threadId)}.md`),
          syncLane: (syncInput) =>
            Effect.succeed({
              threadId: syncInput.threadId,
              path: `${baseDir}/lanes/${String(syncInput.threadId)}.md`,
              exists: false,
              content: null,
              updatedAt: null,
            }),
          buildRecoveryAnchor: () => Effect.succeed(null),
        });
        const laneEvents = yield* Queue.unbounded<"launch" | "dispatch">();
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix v1" }),
          ],
          laneStoreLayer,
          onLaneEvent: (event) => Queue.offer(laneEvents, event).pipe(Effect.asVoid),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();
          const advance = Effect.gen(function* () {
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
          });

          const settled = (id: string, runId: RunId): MilestoneEvent => ({
            id: MilestoneId.make(id),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId,
            outcome: "completed",
          });

          // Ordinary completed runs with no active lane record a silent inbox card and do not start one.
          yield* hub.publish(settled("m:run-1", RunId.make("run:1")));
          yield* advance;
          assert.equal(yield* Queue.size(laneEvents), 0);
          assert.equal(yield* Queue.size(harness.wakes), 0);
          assert.equal(laneFixture.launchCalls.length, 0);
          let overview = yield* lane.getRouterOverview();
          let milestones = overview.inboxItems.filter((item) => item.kind === "milestone_ready");
          assert.lengthOf(milestones, 1);
          assert.equal(milestones[0]?.detail, "run:1");

          // Once a lane is active, completions wake it without launching a new lane.
          laneFixture.shells.set(
            botLaneThreadIdFor(workerThreadId),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Fix v1",
            }),
          );
          yield* TestClock.adjust("5 seconds");
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix v2",
              latestRunId: RunId.make("run:2"),
            }),
          );
          yield* hub.publish(settled("m:run-2", RunId.make("run:2")));
          yield* advance;
          assert.equal(yield* Queue.take(laneEvents), "dispatch");
          assert.equal(yield* Queue.size(harness.wakes), 0);
          assert.equal(laneFixture.dispatches.length, 1);
          const secondDispatch = laneFixture.dispatches[0]!;
          assert.equal(secondDispatch.threadId, botLaneThreadIdFor(workerThreadId));
          assert.include(secondDispatch.text, "run:2");
          assert.deepEqual(secondDispatch.notification?.source, {
            kind: "monitor",
            completedRuns: [{ threadId: workerThreadId, runId: RunId.make("run:2") }],
          });

          // A pr.watch_wake milestone_ready records its card silently without waking the router.
          yield* hub.publish({
            id: MilestoneId.make("m:pr-done"),
            type: "pr.watch_wake",
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            pullRequests: [
              {
                host: TrimmedNonEmptyString.make("github.com"),
                repository: TrimmedNonEmptyString.make("acme/app"),
                number: PositiveInt.make(9),
              },
            ],
            outcome: "completed",
            summary: "PR #9 is ready to merge",
            watchEnded: true,
          });
          yield* advance;
          assert.equal(yield* Queue.size(harness.wakes), 0);

          overview = yield* lane.getRouterOverview();
          milestones = overview.inboxItems.filter((item) => item.kind === "milestone_ready");
          assert.equal(milestones.length, 2);
          assert.equal(
            milestones.find((item) => item.detail === "acme/app#9")?.summary,
            "PR #9 is ready to merge",
          );

          // Two completions inside one 2s window with latestRunId === null: only the latest run is
          // dispatched, and run:3 never reaches the lane.
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix v2",
              latestRunId: null,
            }),
          );
          yield* hub.publish(settled("m:run-3", RunId.make("run:3")));
          yield* TestClock.adjust("500 millis");
          yield* hub.publish(settled("m:run-4", RunId.make("run:4")));
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.take(laneEvents), "dispatch");
          assert.equal(yield* Queue.size(harness.wakes), 0);
          assert.equal(laneFixture.dispatches.length, 2);
          const coalesced = laneFixture.dispatches[1]!;
          assert.include(coalesced.text, "run:4");
          assert.notInclude(coalesced.text, "run:3");
          assert.deepEqual(coalesced.notification?.source, {
            kind: "monitor",
            completedRuns: [{ threadId: workerThreadId, runId: RunId.make("run:4") }],
          });
          overview = yield* lane.getRouterOverview();
          milestones = overview.inboxItems.filter((item) => item.kind === "milestone_ready");
          assert.equal(milestones.length, 2);
          assert.isTrue(milestones.some((item) => item.detail === "acme/app#9"));
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "suppresses intermediate completed runs when pending work or a newer run holds completion, and drops stale queued wakes on flush",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-reactor-hold-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-hold");
        const workerThreadId = ThreadId.make("thread:worker-hold");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const laneStoreLayer = Layer.mock(BotLaneStateStore.BotLaneStateStore)({
          lanePathFor: (threadId) => Effect.succeed(`${baseDir}/lanes/${String(threadId)}.md`),
          syncLane: (syncInput) =>
            Effect.succeed({
              threadId: syncInput.threadId,
              path: `${baseDir}/lanes/${String(syncInput.threadId)}.md`,
              exists: false,
              content: null,
              updatedAt: null,
            }),
          buildRecoveryAnchor: () => Effect.succeed(null),
        });
        const laneEvents = yield* Queue.unbounded<"launch" | "dispatch">();
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Orchestrator" }),
          ],
          laneStoreLayer,
          onLaneEvent: (event) => Queue.offer(laneEvents, event).pipe(Effect.asVoid),
        });

        const runId = RunId.make("run:settled-1");
        const settledEvent = (id: string): MilestoneEvent => ({
          id: MilestoneId.make(id),
          type: "thread.run_settled",
          occurredAt: NOW_ISO,
          projectId,
          threadId: workerThreadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          runId,
          outcome: "completed",
        });
        const advance = Effect.gen(function* () {
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
        });

        const holdingShells: ReadonlyArray<{
          readonly label: string;
          readonly shell: OrchestrationV2ThreadShell;
        }> = [
          {
            label: "runningSubagentCount with open watched PR",
            shell: makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              runningSubagentCount: 1,
              pullRequests: [makePullRequestLink(7, "open", { watched: true })],
            }),
          },
          {
            label: "backgroundWorkHoldsCompletion",
            shell: makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              pendingBackgroundTasks: [
                { taskId: TrimmedNonEmptyString.make("sub:1"), kind: "subagent" },
              ],
            }),
          },
          {
            label: "monitorHoldsWakeCompletion",
            shell: makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              latestRunBackgroundWake: true,
              pendingBackgroundTasks: [
                { taskId: TrimmedNonEmptyString.make("mon:1"), kind: "monitor" },
              ],
            }),
          },
          {
            label: "blockedOnThreadWait",
            shell: makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              blockedOnThreadWait: true,
            }),
          },
          {
            label: "activeRunId",
            shell: makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              activeRunId: RunId.make("run:active"),
            }),
          },
          {
            label: "superseded latestRunId",
            shell: makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              latestRunId: RunId.make("run:newer"),
            }),
          },
        ];

        const withLane = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });
        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();

          for (const [index, entry] of holdingShells.entries()) {
            laneFixture.shells.set(workerThreadId, entry.shell);
            yield* hub.publish(settledEvent(`m:hold-${index}`));
            yield* advance;
            assert.equal(yield* Queue.size(withLane.wakes), 0, entry.label);
            assert.equal(laneFixture.dispatches.length, 0, entry.label);
            const overview = yield* lane.getRouterOverview();
            assert.equal(
              overview.inboxItems.filter((item) => item.kind === "milestone_ready").length,
              0,
              entry.label,
            );
          }

          // A non-awaited command (such as a dev server) does NOT suppress completion.
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              pendingBackgroundTasks: [
                { taskId: TrimmedNonEmptyString.make("dev:1"), kind: "command" },
              ],
            }),
          );
          yield* hub.publish(settledEvent("m:dev-server"));
          yield* advance;
          assert.equal(yield* Queue.size(laneEvents), 0);
          assert.equal(yield* Queue.size(withLane.wakes), 0);
          assert.equal(laneFixture.launchCalls.length, 0);
          let overview = yield* lane.getRouterOverview();
          let milestones = overview.inboxItems.filter((item) => item.kind === "milestone_ready");
          assert.lengthOf(milestones, 1);
          assert.equal(milestones[0]?.detail, runId);
          yield* lane.resolveInboxItems({
            targetThreadId: workerThreadId,
            kinds: ["milestone_ready"],
          });

          // If holding work starts during the 2s coalesce window, the lane flush drops the stale
          // wake without touching existing milestone or approval cards.
          laneFixture.shells.set(
            botLaneThreadIdFor(workerThreadId),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Orchestrator",
            }),
          );
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Orchestrator",
            summary: "PR #11 ready",
            detail: "acme/app#11",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-11`,
          });
          yield* lane.recordEscalation({
            kind: "mention",
            targetThreadId: workerThreadId,
            targetTitle: "Orchestrator",
            summary: "Mention kept",
            dedupeKey: `${String(workerThreadId)}\0mention\0req:stale-flush`,
          });
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({ id: workerThreadId, projectId, title: "Orchestrator" }),
          );
          yield* hub.publish(settledEvent("m:stale-flush"));
          yield* TestClock.adjust(0);
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              runningSubagentCount: 1,
            }),
          );
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(withLane.wakes), 0);
          overview = yield* lane.getRouterOverview();
          const remainingMilestones = overview.inboxItems.filter(
            (item) => item.kind === "milestone_ready",
          );
          assert.equal(remainingMilestones.length, 1);
          assert.equal(remainingMilestones[0]?.detail, "acme/app#11");
          assert.isTrue(overview.inboxItems.some((item) => item.kind === "mention"));

          // If holding work starts during a watched-PR lane wake's 2s coalesce window,
          // flushLaneWakes also drops the stale completed run.
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              pullRequests: [makePullRequestLink(7, "open", { watched: true })],
            }),
          );
          yield* hub.publish(settledEvent("m:stale-lane-flush"));
          yield* TestClock.adjust(0);
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Orchestrator",
              runningSubagentCount: 1,
              pullRequests: [makePullRequestLink(7, "open", { watched: true })],
            }),
          );
          yield* TestClock.adjust("2 seconds");
          assert.equal(laneFixture.launchCalls.length, 0);
          assert.equal(laneFixture.dispatches.length, 0);
        }).pipe(Effect.provide(withLane.layer));

        // Lane-disabled path: holding states also suppress global router wakes.
        const withoutLane = yield* makeReactorBaseHarness({
          settings,
          shells: laneFixture.shells,
        });
        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          laneFixture.shells.set(workerThreadId, holdingShells[0]!.shell);
          yield* hub.publish(settledEvent("m:no-lane-hold"));
          yield* advance;
          assert.equal(yield* Queue.size(withoutLane.wakes), 0);
        }).pipe(Effect.provide(withoutLane.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "auto-resolves stale pr.watch_wake milestone_ready items on active runs and archive/delete without clearing approvals or silent compactions",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-reactor-resolve-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-resolve");
        const workerThreadId = ThreadId.make("thread:worker-resolve");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const workerShell = makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" });
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const laneStoreLayer = Layer.mock(BotLaneStateStore.BotLaneStateStore)({
          lanePathFor: (threadId) => Effect.succeed(`${baseDir}/lanes/${String(threadId)}.md`),
          syncLane: (syncInput) =>
            Effect.succeed({
              threadId: syncInput.threadId,
              path: `${baseDir}/lanes/${String(syncInput.threadId)}.md`,
              exists: false,
              content: null,
              updatedAt: null,
            }),
          buildRecoveryAnchor: () => Effect.succeed(null),
        });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell],
          laneStoreLayer,
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });

        const makeRunEvent = (input: {
          readonly type: "run.created" | "run.updated";
          readonly threadId: ThreadId;
          readonly runId: RunId;
          readonly status: OrchestrationV2Run["status"];
          readonly userMessageId?: MessageId;
          readonly suffix: string;
        }): OrchestrationV2DomainEvent => ({
          id: EventId.make(`evt:${input.type}:${input.suffix}`),
          type: input.type,
          threadId: input.threadId,
          occurredAt: NOW_UTC,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: PositiveInt.make(1),
            providerInstanceId: CODEX_INSTANCE_ID,
            modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
            providerThreadId: null,
            userMessageId: input.userMessageId ?? MessageId.make(`msg:${input.suffix}`),
            rootNodeId: NodeId.make(`node:${input.suffix}`),
            activeAttemptId: RunAttemptId.make(`attempt:${input.suffix}`),
            status: input.status,
            requestedAt: NOW_UTC,
            startedAt: NOW_UTC,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });

        const makeAppThreadPayload = (
          shell: OrchestrationV2ThreadShell,
          patch?: {
            readonly archivedAt?: DateTime.Utc | null;
            readonly deletedAt?: DateTime.Utc | null;
          },
        ): OrchestrationV2AppThread => ({
          id: shell.id,
          projectId: shell.projectId,
          title: TrimmedNonEmptyString.make(shell.title),
          providerInstanceId: shell.providerInstanceId,
          modelSelection: shell.modelSelection,
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          branch: shell.branch,
          worktreePath: shell.worktreePath,
          activeProviderThreadId: shell.activeProviderThreadId,
          lineage: shell.lineage,
          forkedFrom: shell.forkedFrom,
          createdBy: shell.createdBy,
          creationSource: shell.creationSource,
          createdAt: shell.createdAt,
          updatedAt: shell.updatedAt,
          archivedAt: patch?.archivedAt ?? shell.archivedAt,
          settledOverride: shell.settledOverride,
          settledAt: shell.settledAt,
          deletedAt: patch?.deletedAt ?? shell.deletedAt,
          lastVisitedAt: null,
          autoSettleDisabledAt: shell.autoSettleDisabledAt,
        });

        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();

          const seedCards = Effect.gen(function* () {
            yield* lane.recordEscalation({
              kind: "milestone_ready",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: 'Run completed on "Fix CI"',
              detail: "run:1",
              dedupeKey: `${String(workerThreadId)}\0milestone_ready`,
            });
            yield* lane.recordEscalation({
              kind: "milestone_ready",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "PR #12 merged",
              detail: "acme/app#12",
              dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-12`,
            });
            yield* lane.recordEscalation({
              kind: "mention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Mention kept",
              dedupeKey: `${String(workerThreadId)}\0mention\0req:1`,
            });
          });

          yield* seedCards;

          // Non-interfering run events: lane run and silent idle compaction keep all cards.
          for (const ignored of [
            makeRunEvent({
              type: "run.updated",
              threadId: botLaneThreadIdFor(workerThreadId),
              runId: RunId.make("run:lane"),
              status: "running",
              suffix: "lane-run",
            }),
            makeRunEvent({
              type: "run.created",
              threadId: workerThreadId,
              runId: RunId.make("run:compact"),
              status: "starting",
              userMessageId: MessageId.make(`idle-compact:${String(workerThreadId)}:run:1`),
              suffix: "idle-compact",
            }),
          ]) {
            yield* Queue.offer(harness.domainEvents, ignored);
            yield* TestClock.adjust(0);
          }
          let overview = yield* lane.getRouterOverview();
          assert.equal(overview.inboxItems.length, 3);

          // A lagged active update for the same run id keeps its own run-settled card while
          // resolving older milestone cards (including pr.watch_wake), leaving approvals intact.
          yield* Queue.offer(
            harness.domainEvents,
            makeRunEvent({
              type: "run.updated",
              threadId: workerThreadId,
              runId: RunId.make("run:1"),
              status: "running",
              suffix: "lagged-self",
            }),
          );
          yield* TestClock.adjust(0);
          overview = yield* lane.getRouterOverview();
          assert.isTrue(overview.inboxItems.some((item) => item.detail === "run:1"));
          assert.isFalse(overview.inboxItems.some((item) => item.detail === "acme/app#12"));
          assert.isTrue(overview.inboxItems.some((item) => item.kind === "mention"));

          // A real active run (via run.created or run.updated) resolves all stale milestone_ready
          // cards (including pr.watch_wake), keeping the approval card.
          for (const [type, status] of [
            ["run.created", "preparing"],
            ["run.updated", "starting"],
            ["run.updated", "running"],
            ["run.updated", "waiting"],
          ] as const) {
            yield* lane.recordEscalation({
              kind: "milestone_ready",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: 'Run completed on "Fix CI"',
              detail: `run:prev-${status}`,
              dedupeKey: `${String(workerThreadId)}\0milestone_ready`,
            });
            yield* lane.recordEscalation({
              kind: "milestone_ready",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "PR #12 merged",
              detail: "acme/app#12",
              dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-12`,
            });
            yield* Queue.offer(
              harness.domainEvents,
              makeRunEvent({
                type,
                threadId: workerThreadId,
                runId: RunId.make(`run:next-${status}`),
                status,
                suffix: `${type}-${status}`,
              }),
            );
            yield* TestClock.adjust(0);
            overview = yield* lane.getRouterOverview();
            assert.isFalse(
              overview.inboxItems.some((item) => item.detail === `run:prev-${status}`),
              `${type}:${status}`,
            );
            assert.isFalse(
              overview.inboxItems.some((item) => item.detail === "acme/app#12"),
              `${type}:${status}`,
            );
            assert.isTrue(
              overview.inboxItems.some((item) => item.kind === "mention"),
              `${type}:${status}`,
            );
          }

          // Archiving or deleting a supervised thread resolves all of its supervision inbox cards.
          for (const eventType of ["thread.archived", "thread.deleted"] as const) {
            yield* seedCards;
            yield* Queue.offer(harness.domainEvents, {
              id: EventId.make(`evt:${eventType}`),
              type: eventType,
              threadId: workerThreadId,
              occurredAt: NOW_UTC,
              payload: makeAppThreadPayload(
                workerShell,
                eventType === "thread.archived" ? { archivedAt: NOW_UTC } : { deletedAt: NOW_UTC },
              ),
            });
            yield* TestClock.adjust(0);
            overview = yield* lane.getRouterOverview();
            assert.equal(overview.inboxItems.length, 0, eventType);
          }

          // Archiving the Bot thread itself must not clear bot_router watchdog cards.
          yield* lane.recordEscalation({
            kind: "watchdog_circuit_open",
            targetThreadId: botThreadId,
            targetTitle: "Router",
            summary: "Bot self-heal reached the retry limit",
            detail: "bot_self_unhealthy",
            dedupeKey: `${String(botThreadId)}\0watchdog_circuit_open\0bot_self_unhealthy`,
          });
          yield* Queue.offer(harness.domainEvents, {
            id: EventId.make("evt:bot-archived"),
            type: "thread.archived",
            threadId: botThreadId,
            occurredAt: NOW_UTC,
            payload: makeAppThreadPayload(botShell, { archivedAt: NOW_UTC }),
          });
          yield* TestClock.adjust(0);
          overview = yield* lane.getRouterOverview();
          assert.isTrue(
            overview.inboxItems.some(
              (item) =>
                item.targetThreadId === botThreadId && item.kind === "watchdog_circuit_open",
            ),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "delivers held completed-run wake to the supervision lane once delegated completion delivery clears pendingBackgroundTasks",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-held");
        const workerThreadId = ThreadId.make("thread:worker-held");
        const prThreadId = ThreadId.make("thread:worker-pr-held");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const bypassRef = yield* Ref.make(0);
        const dispatchesRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef,
          dispatchesRef,
          escalationsRef,
          resolvedRef,
          botThreadId,
        });
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "Router" })],
          [
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Worker",
              pendingBackgroundTasks: [
                { taskId: TrimmedNonEmptyString.make("sub:1"), kind: "subagent" },
              ],
            }),
          ],
          [
            prThreadId,
            makeThreadShell({
              id: prThreadId,
              projectId,
              title: "PR Worker",
              pendingBackgroundTasks: [
                { taskId: TrimmedNonEmptyString.make("sub:1"), kind: "subagent" },
              ],
              pullRequests: [makePullRequestLink(17, "open", { watched: true })],
            }),
          ],
          [
            botLaneThreadIdFor(workerThreadId),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Worker",
            }),
          ],
          [
            botLaneThreadIdFor(prThreadId),
            makeThreadShell({
              id: botLaneThreadIdFor(prThreadId),
              projectId,
              title: "Lane: PR Worker",
            }),
          ],
        ]);
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells,
          laneServiceLayer,
        });

        const makeDeliveryClearedEvent = (
          threadId: ThreadId,
          runId: RunId,
          suffix: string,
        ): OrchestrationV2DomainEvent => ({
          id: EventId.make(`evt:delivery-cleared:${suffix}`),
          type: "run.updated",
          threadId,
          occurredAt: NOW_UTC,
          payload: {
            id: runId,
            threadId,
            ordinal: PositiveInt.make(1),
            providerInstanceId: CODEX_INSTANCE_ID,
            modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
            providerThreadId: null,
            userMessageId: MessageId.make(`msg:${suffix}`),
            rootNodeId: NodeId.make(`node:${suffix}`),
            activeAttemptId: RunAttemptId.make(`attempt:${suffix}`),
            status: "completed",
            requestedAt: NOW_UTC,
            startedAt: NOW_UTC,
            completedAt: NOW_UTC,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "disposed",
              nextGeneration: PositiveInt.make(2),
              delivery: null,
            },
          },
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();

          const workerRunId = RunId.make("run:worker-held-1");
          yield* hub.publish({
            id: MilestoneId.make("m:held-worker"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: workerRunId,
            outcome: "completed",
          });
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 0);
          assert.equal((yield* Ref.get(escalationsRef)).length, 0);

          // Now finalizeDelegatedCompletionDelivery clears pendingBackgroundTasks and emits delivery: null.
          shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Worker",
              latestRunId: workerRunId,
            }),
          );
          yield* Queue.offer(
            harness.domainEvents,
            makeDeliveryClearedEvent(workerThreadId, workerRunId, "worker"),
          );
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");

          assert.equal(yield* Queue.size(harness.wakes), 0);
          const workerDispatches = yield* Ref.get(dispatchesRef);
          assert.equal(workerDispatches.length, 1);
          assert.equal(workerDispatches[0]?.targetThreadId, workerThreadId);
          assert.equal(workerDispatches[0]?.outcome, "completed");
          assert.include(workerDispatches[0]?.text ?? "", "Run completed");
          assert.deepEqual(workerDispatches[0]?.completedRun, {
            threadId: workerThreadId,
            runId: workerRunId,
          });
          const workerCards = (yield* Ref.get(escalationsRef)).filter(
            (item) => item.targetThreadId === workerThreadId && item.kind === "milestone_ready",
          );
          assert.equal(workerCards.length, 0);

          // Watched PR route also takes the supervision lane instead of the global router.
          const prRunId = RunId.make("run:pr-held-1");
          yield* hub.publish({
            id: MilestoneId.make("m:held-pr"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: prThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: prRunId,
            outcome: "completed",
          });
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal((yield* Ref.get(dispatchesRef)).length, 1);

          shells.set(
            prThreadId,
            makeThreadShell({
              id: prThreadId,
              projectId,
              title: "PR Worker",
              latestRunId: prRunId,
              pullRequests: [makePullRequestLink(17, "open", { watched: true })],
            }),
          );
          yield* Queue.offer(
            harness.domainEvents,
            makeDeliveryClearedEvent(prThreadId, prRunId, "pr"),
          );
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          const allDispatches = yield* Ref.get(dispatchesRef);
          assert.equal(allDispatches.length, 2);
          assert.equal(allDispatches[1]?.targetThreadId, prThreadId);
          assert.include(allDispatches[1]?.text ?? "", "watched pull request");
          assert.equal(yield* Queue.size(harness.wakes), 0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "deduplicates dual-fiber store-then-recheck so concurrent settlement wakes at most once",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-interleave");
        const workerThreadId = ThreadId.make("thread:worker-interleave");
        const projectId = ProjectId.make("project:app");
        const runId = RunId.make("run:interleave-1");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const recheckPaused = yield* Deferred.make<void>();
        const releaseRecheck = yield* Deferred.make<void>();
        let workerReads = 0;
        const heldShell = makeThreadShell({
          id: workerThreadId,
          projectId,
          title: "Interleave Worker",
          latestRunId: runId,
          pendingBackgroundTasks: [
            { taskId: TrimmedNonEmptyString.make("sub:1"), kind: "subagent" },
          ],
        });
        const clearedShell = makeThreadShell({
          id: workerThreadId,
          projectId,
          title: "Interleave Worker",
          latestRunId: runId,
        });
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const harness = yield* makeReactorBaseHarness({
          settings,
          shells: [],
          getThreadShell: (threadId) =>
            Effect.gen(function* () {
              if (threadId === botThreadId) return botShell;
              if (threadId !== workerThreadId) return null;
              workerReads++;
              if (workerReads === 1) return heldShell;
              if (workerReads === 2) {
                yield* Deferred.succeed(recheckPaused, undefined);
                yield* Deferred.await(releaseRecheck);
              }
              return clearedShell;
            }),
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();

          yield* hub.publish({
            id: MilestoneId.make("m:interleave"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId,
            outcome: "completed",
          });
          yield* Deferred.await(recheckPaused);

          yield* Queue.offer(harness.domainEvents, {
            id: EventId.make("evt:interleave-cleared"),
            type: "run.updated",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: {
              id: runId,
              threadId: workerThreadId,
              ordinal: PositiveInt.make(1),
              providerInstanceId: CODEX_INSTANCE_ID,
              modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
              providerThreadId: null,
              userMessageId: MessageId.make("msg:interleave"),
              rootNodeId: NodeId.make("node:interleave"),
              activeAttemptId: RunAttemptId.make("attempt:interleave"),
              status: "completed",
              requestedAt: NOW_UTC,
              startedAt: NOW_UTC,
              completedAt: NOW_UTC,
              checkpointId: null,
              contextHandoffId: null,
              delegatedCompletion: {
                disposition: "disposed",
                nextGeneration: PositiveInt.make(2),
                delivery: null,
              },
            },
          });
          yield* Deferred.succeed(releaseRecheck, undefined);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "keeps held milestone suppressed when real running subagents remain or a newer run supersedes it",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-suppress");
        const workerThreadId = ThreadId.make("thread:worker-suppress");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const run1 = RunId.make("run:suppress-1");
        const run2 = RunId.make("run:suppress-2");
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "Router" })],
          [
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Worker",
              latestRunId: run1,
              pendingBackgroundTasks: [
                { taskId: TrimmedNonEmptyString.make("sub:1"), kind: "subagent" },
              ],
            }),
          ],
        ]);
        const harness = yield* makeReactorBaseHarness({ settings, shells });
        const makeDeliveryCleared = (runId: RunId, suffix: string): OrchestrationV2DomainEvent => ({
          id: EventId.make(`evt:sup:${suffix}`),
          type: "run.updated",
          threadId: workerThreadId,
          occurredAt: NOW_UTC,
          payload: {
            id: runId,
            threadId: workerThreadId,
            ordinal: PositiveInt.make(1),
            providerInstanceId: CODEX_INSTANCE_ID,
            modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
            providerThreadId: null,
            userMessageId: MessageId.make(`msg:${suffix}`),
            rootNodeId: NodeId.make(`node:${suffix}`),
            activeAttemptId: RunAttemptId.make(`attempt:${suffix}`),
            status: "completed",
            requestedAt: NOW_UTC,
            startedAt: NOW_UTC,
            completedAt: NOW_UTC,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "disposed",
              nextGeneration: PositiveInt.make(2),
              delivery: null,
            },
          },
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();

          yield* hub.publish({
            id: MilestoneId.make("m:sup-1"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: run1,
            outcome: "completed",
          });
          yield* TestClock.adjust(0);

          // Case 1: real runningSubagentCount keeps completion held.
          shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Worker",
              latestRunId: run1,
              runningSubagentCount: 1,
            }),
          );
          yield* Queue.offer(harness.domainEvents, makeDeliveryCleared(run1, "sub-running"));
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 0);

          // Case 2: once superseded by a newer run (run.created / latestRunId change), stale held entry is cleared and never wakes.
          shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Worker",
              latestRunId: run2,
            }),
          );
          yield* Queue.offer(harness.domainEvents, {
            id: EventId.make("evt:sup:run2-created"),
            type: "run.created",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: {
              id: run2,
              threadId: workerThreadId,
              ordinal: PositiveInt.make(2),
              providerInstanceId: CODEX_INSTANCE_ID,
              modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
              providerThreadId: null,
              userMessageId: MessageId.make("msg:run2"),
              rootNodeId: NodeId.make("node:run2"),
              activeAttemptId: null,
              status: "preparing",
              requestedAt: NOW_UTC,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
          yield* Queue.offer(harness.domainEvents, makeDeliveryCleared(run1, "after-run2"));
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "isolates unexpected defects in a single milestone without breaking later milestones",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-isolate");
        const boomThreadId = ThreadId.make("thread:boom");
        const okThreadId = ThreadId.make("thread:ok");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "Router" })],
          [okThreadId, makeThreadShell({ id: okThreadId, projectId, title: "Healthy Thread" })],
        ]);
        const harness = yield* makeReactorBaseHarness({
          settings,
          shells,
          getThreadShell: (threadId) =>
            threadId === boomThreadId
              ? Effect.die(new Error("boom milestone failure"))
              : Effect.succeed(shells.get(threadId) ?? null),
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();

          yield* hub.publish({
            id: MilestoneId.make("m:boom"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: boomThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make("run:boom"),
            outcome: "completed",
          });
          yield* hub.publish({
            id: MilestoneId.make("m:ok"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: okThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make("run:ok"),
            outcome: "completed",
          });
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "records a silent milestone_ready card for an ordinary completion without starting a supervision lane",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-no-lane");
        const workerThreadId = ThreadId.make("thread:worker-no-lane");
        const projectId = ProjectId.make("project:app");
        const dispatchesRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef,
          escalationsRef,
          resolvedRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
          >([]),
          botThreadId,
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI", status: "running" }),
          ],
          laneServiceLayer,
        });
        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          yield* hub.publish({
            id: MilestoneId.make("milestone:no-lane"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make("run:no-lane"),
            outcome: "completed",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 0);
          assert.equal((yield* Ref.get(dispatchesRef)).length, 0);
          const escalations = yield* Ref.get(escalationsRef);
          assert.isTrue(
            escalations.some(
              (entry) =>
                entry.kind === "milestone_ready" &&
                entry.targetThreadId === workerThreadId &&
                entry.detail === "run:no-lane" &&
                entry.dedupeKey === `${String(workerThreadId)}\0milestone_ready`,
            ),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("surfaces lane needs_input requests without waking the router", () =>
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("bot:router-lane-input");
      const targetThreadId = ThreadId.make("thread:worker-lane-input");
      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      const projectId = ProjectId.make("project:app");
      const escalationsRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
      >([]);
      const laneServiceLayer = makeLaneMock({
        bypassRef: yield* Ref.make(0),
        dispatchesRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]),
        escalationsRef,
        resolvedRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]),
        botThreadId,
      });
      const harness = yield* makeReactorRoutingHarness({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: true,
        },
        shells: [
          makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
          makeThreadShell({ id: targetThreadId, projectId, title: "Fix CI", status: "running" }),
          makeThreadShell({
            id: laneThreadId,
            projectId,
            title: "Lane: Fix CI",
            status: "running",
          }),
        ],
        laneServiceLayer,
      });
      yield* Effect.gen(function* () {
        const hub = yield* MilestoneHub.MilestoneHub;
        const reactor = yield* BotWatchReactor.BotWatchReactor;
        yield* reactor.start();
        const requestId = RuntimeRequestId.make("req:lane-question");
        yield* hub.publish({
          id: MilestoneId.make("milestone:lane-question"),
          type: "thread.needs_input",
          occurredAt: NOW_ISO,
          projectId,
          threadId: laneThreadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          requestId,
          kind: "user_input",
        } as MilestoneEvent);
        yield* TestClock.adjust(0);
        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* Queue.size(harness.wakes), 0);
        const escalations = yield* Ref.get(escalationsRef);
        assert.isTrue(
          escalations.some(
            (entry) =>
              entry.kind === "user_input" &&
              entry.targetThreadId === targetThreadId &&
              entry.requestId === requestId,
          ),
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

function makeLeadingMentionHarness(input: {
  readonly botThreadId: ThreadId;
  readonly codingThreadId: ThreadId;
  readonly settingsRef: Ref.Ref<ServerSettingsType>;
  readonly shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly domainEvents?: Queue.Queue<OrchestrationV2DomainEvent> | undefined;
}) {
  const wakes: Array<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> = [];
  const committedReceipts = new Map<
    CommandId,
    {
      readonly sequence: number;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    }
  >();
  let nextSequence = 10;
  const layer = BotWatchReactor.layer.pipe(
    Layer.provideMerge(MilestoneHub.layer),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents:
          input.domainEvents === undefined ? Stream.empty : Stream.fromQueue(input.domainEvents),
        dispatch: (command) => {
          if (command.type === "message.dispatch") wakes.push(command);
          return Effect.succeed({ sequence: 1, storedEvents: [] } as never);
        },
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: (threadId) => Effect.succeed(input.shells.get(threadId) ?? null),
        getThreadRecords: () => Effect.succeed({ runs: [{ id: RunId.make("run-1") }] } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Ref.get(input.settingsRef),
        updateSettings: (patch) =>
          Ref.updateAndGet(input.settingsRef, (current) => applyBotSettingsPatch(current, patch)),
      }),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(ENV_ID),
      }),
    ),
    Layer.provide(Layer.mock(BotService.BotService)({})),
    Layer.provide(
      Layer.mock(EventSink.EventSinkV2)({
        commitCommand: (commitInput) => {
          const existing = committedReceipts.get(commitInput.commandId);
          if (existing !== undefined) {
            return Effect.succeed({
              committed: false,
              cancelledEffectCount: 0,
              receipt: {
                commandId: commitInput.commandId,
                threadId: commitInput.threadId,
                commandType: commitInput.commandType,
                status: "accepted",
                resultSequence: existing.sequence,
                acceptedAt: commitInput.acceptedAt,
                error: null,
              },
              storedEvents: existing.events.map((event) => ({
                sequence: existing.sequence,
                event,
              })),
            } as never);
          }
          const sequence = nextSequence++;
          committedReceipts.set(commitInput.commandId, {
            sequence,
            events: commitInput.events,
          });
          return Effect.succeed({
            committed: true,
            cancelledEffectCount: 0,
            receipt: {
              commandId: commitInput.commandId,
              threadId: commitInput.threadId,
              commandType: commitInput.commandType,
              status: "accepted",
              resultSequence: sequence,
              acceptedAt: commitInput.acceptedAt,
              error: null,
            },
            storedEvents: commitInput.events.map((event) => ({ sequence, event })),
          } as never);
        },
      }),
    ),
    Layer.provide(
      Layer.mock(IdAllocator.IdAllocatorV2)({
        allocate: {
          event: ({ commandId }: { readonly commandId?: CommandId }) =>
            Effect.succeed(EventId.make(`event:${String(commandId ?? "none")}`)),
        } as never,
        derive: {} as never,
      }),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  return { layer, wakes, committedReceipts };
}

function makeReactorBaseHarness(input: {
  readonly settings: ServerSettingsType;
  readonly shells:
    | ReadonlyArray<OrchestrationV2ThreadShell>
    | ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly getThreadShell?: ProjectionStore.ProjectionStoreV2["Service"]["getThreadShell"];
  readonly getThreadRecords?: ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];
  readonly onCommand?: ((command: OrchestrationV2Command) => void) | undefined;
  readonly watchdogLayer?: Layer.Layer<BotWatchdogService.BotWatchdogService> | undefined;
}) {
  return Effect.gen(function* () {
    const shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> =
      "get" in input.shells
        ? input.shells
        : new Map(input.shells.map((shell) => [shell.id, shell] as const));
    const wakes =
      yield* Queue.unbounded<
        Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>
      >();
    const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = BotWatchReactor.layer.pipe(
      Layer.provideMerge(MilestoneHub.layer),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromQueue(domainEvents),
          dispatch: (command) =>
            Effect.gen(function* () {
              input.onCommand?.(command as OrchestrationV2Command);
              if (command.type === "message.dispatch") {
                yield* Queue.offer(wakes, command);
              }
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell:
            input.getThreadShell ?? ((threadId) => Effect.succeed(shells.get(threadId) ?? null)),
          ...(input.getThreadRecords === undefined
            ? {}
            : { getThreadRecords: input.getThreadRecords }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest(input.settings)),
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(ENV_ID),
        }),
      ),
      Layer.provide(Layer.mock(BotService.BotService)({})),
      Layer.provide(input.watchdogLayer ?? Layer.empty),
      Layer.provide(NodeCrypto.layer),
    );
    return { layer, wakes, domainEvents };
  });
}

function makeReactorRoutingHarness<ROut, E, RIn>(input: {
  readonly settings: ServerSettingsType;
  readonly shells:
    | ReadonlyArray<OrchestrationV2ThreadShell>
    | ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly laneServiceLayer: Layer.Layer<ROut, E, RIn>;
  readonly getThreadShell?: ProjectionStore.ProjectionStoreV2["Service"]["getThreadShell"];
  readonly getThreadRecords?: ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];
  readonly onCommand?: ((command: OrchestrationV2Command) => void) | undefined;
  readonly watchdogLayer?: Layer.Layer<BotWatchdogService.BotWatchdogService> | undefined;
}) {
  return Effect.gen(function* () {
    const base = yield* makeReactorBaseHarness({
      settings: input.settings,
      shells: input.shells,
      ...(input.getThreadShell === undefined ? {} : { getThreadShell: input.getThreadShell }),
      ...(input.getThreadRecords === undefined ? {} : { getThreadRecords: input.getThreadRecords }),
      ...(input.onCommand === undefined ? {} : { onCommand: input.onCommand }),
      ...(input.watchdogLayer === undefined ? {} : { watchdogLayer: input.watchdogLayer }),
    });
    return {
      ...base,
      layer: base.layer.pipe(Layer.provideMerge(input.laneServiceLayer)),
    };
  });
}

describe("BotWatchReactor supervision lane model and inbox sync", () => {
  it.effect(
    "aligns a lane after its run settles and resolves target-scoped circuit cards on target completion",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-sync");
        const workerThreadId = ThreadId.make("thread:worker-sync");
        const laneThreadId = botLaneThreadIdFor(workerThreadId);
        const projectId = ProjectId.make("project:app");
        const syncLaneModelsRef = yield* Ref.make<ReadonlyArray<ThreadId | undefined>>([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
          >([]),
          escalationsRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
          >([]),
          resolvedRef,
          botThreadId,
          syncLaneModelsRef,
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI", status: "idle" }),
            makeThreadShell({ id: laneThreadId, projectId, title: "Lane: Fix CI" }),
          ],
          laneServiceLayer,
        });
        let seq = 0;
        const settled = (threadId: ThreadId, outcome: "completed" | "failed"): MilestoneEvent =>
          ({
            id: MilestoneId.make(`milestone:sync-${++seq}`),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make(`run:sync-${seq}`),
            outcome,
          }) as MilestoneEvent;

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();

          // A completed failure-woken target run resolves only its own circuit cards.
          yield* hub.publish(settled(workerThreadId, "failed"));
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");

          // A lane settling aligns that lane and leaves target-scoped cards untouched.
          yield* hub.publish(settled(laneThreadId, "completed"));
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.deepEqual(yield* Ref.get(syncLaneModelsRef), [workerThreadId]);
          assert.isFalse(
            (yield* Ref.get(resolvedRef)).some(
              (entry) => entry.kinds?.includes("watchdog_circuit_open") === true,
            ),
          );

          yield* hub.publish(settled(workerThreadId, "completed"));
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.deepEqual(
            (yield* Ref.get(resolvedRef)).filter(
              (entry) => entry.kinds?.includes("watchdog_circuit_open") === true,
            ),
            [
              {
                targetThreadId: workerThreadId,
                kinds: ["watchdog_circuit_open"],
                dedupeKeyPrefixes: [`${String(workerThreadId)}\0watchdog_circuit_open\0`],
              },
            ],
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves target-scoped circuit cards on completion after a human recovery message",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-human-recovery");
        const workerThreadId = ThreadId.make("thread:worker-human-recovery");
        const laneThreadId = botLaneThreadIdFor(workerThreadId);
        const projectId = ProjectId.make("project:app");
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
          >([]),
          escalationsRef,
          resolvedRef,
          botThreadId,
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI", status: "idle" }),
            makeThreadShell({ id: laneThreadId, projectId, title: "Lane: Fix CI" }),
          ],
          laneServiceLayer,
        });
        let seq = 0;
        const settled = (outcome: "completed" | "failed"): MilestoneEvent =>
          ({
            id: MilestoneId.make(`milestone:human-${++seq}`),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make(`run:human-${seq}`),
            outcome,
          }) as MilestoneEvent;

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();

          const settleAndFlush = (outcome: "completed" | "failed") =>
            Effect.gen(function* () {
              yield* hub.publish(settled(outcome));
              yield* TestClock.adjust(0);
              yield* TestClock.adjust("2 seconds");
            });

          for (let index = 0; index < 4; index += 1) {
            yield* settleAndFlush("failed");
          }
          assert.isTrue(
            (yield* Ref.get(escalationsRef)).some(
              (entry) =>
                entry.kind === "watchdog_circuit_open" && entry.targetThreadId === workerThreadId,
            ),
          );

          yield* Queue.offer(
            harness.domainEvents,
            makeUserMessageEvent({
              id: MessageId.make("msg:human-recovery"),
              threadId: workerThreadId,
              text: "Try again with the new patch",
            }),
          );
          yield* TestClock.adjust(0);

          yield* settleAndFlush("completed");

          assert.deepEqual(
            (yield* Ref.get(resolvedRef)).filter(
              (entry) => entry.kinds?.includes("watchdog_circuit_open") === true,
            ),
            [
              {
                targetThreadId: workerThreadId,
                kinds: ["watchdog_circuit_open"],
                dedupeKeyPrefixes: [`${String(workerThreadId)}\0watchdog_circuit_open\0`],
              },
            ],
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotWatchReactor supervision lane policy", () => {
  it.effect("asks for diagnosis only when auto-remediation is disabled", () =>
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("bot:router");
      const workerThreadId = ThreadId.make("thread:worker");
      const projectId = ProjectId.make("project:app");
      const bypassRef = yield* Ref.make(0);
      const dispatchesRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
      >([]);
      const escalationsRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
      >([]);
      const laneServiceLayer = makeLaneMock({
        bypassRef,
        dispatchesRef,
        escalationsRef,
        resolvedRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]),
        botThreadId,
      });
      const harness = yield* makeReactorRoutingHarness({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: false,
        },
        shells: [
          makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
          makeThreadShell({
            id: workerThreadId,
            projectId,
            title: "Fix CI",
            status: "running",
          }),
        ],
        laneServiceLayer,
      });

      yield* Effect.gen(function* () {
        const hub = yield* MilestoneHub.MilestoneHub;
        const reactor = yield* BotWatchReactor.BotWatchReactor;
        yield* reactor.start();
        const advance = Effect.gen(function* () {
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
        });
        const milestone = (input: {
          readonly type: "thread.run_settled" | "pr.watch_wake";
          readonly outcome: "failed";
        }): MilestoneEvent =>
          input.type === "thread.run_settled"
            ? ({
                id: MilestoneId.make("milestone:failed"),
                occurredAt: NOW_ISO,
                projectId,
                threadId: workerThreadId,
                parentThreadId: null,
                actor: { type: "system" },
                isSubagentChild: false,
                type: "thread.run_settled",
                runId: RunId.make("run:failed"),
                outcome: "failed",
              } as MilestoneEvent)
            : ({
                id: MilestoneId.make("milestone:pr-failed"),
                occurredAt: NOW_ISO,
                projectId,
                threadId: workerThreadId,
                parentThreadId: null,
                actor: { type: "agent" },
                isSubagentChild: false,
                type: "pr.watch_wake",
                pullRequests: [
                  {
                    host: TrimmedNonEmptyString.make("github.com"),
                    repository: TrimmedNonEmptyString.make("acme/app"),
                    number: PositiveInt.make(7),
                  },
                ],
                outcome: "failed",
                summary: "CI is failing",
                watchEnded: true,
              } as MilestoneEvent);

        yield* hub.publish(milestone({ type: "thread.run_settled", outcome: "failed" }));
        yield* advance;
        yield* hub.publish(milestone({ type: "pr.watch_wake", outcome: "failed" }));
        yield* advance;

        const escalations = yield* Ref.get(escalationsRef);
        assert.equal((yield* Ref.get(dispatchesRef)).length, 0);
        assert.equal(yield* Queue.size(harness.wakes), 0);
        assert.isTrue(
          escalations.some(
            (entry) =>
              entry.kind === "lane_attention" &&
              entry.targetThreadId === workerThreadId &&
              entry.detail === "run:failed" &&
              entry.dedupeKey === `${String(workerThreadId)}\0failed_run\0run:failed`,
          ),
        );
        assert.isTrue(
          escalations.some(
            (entry) =>
              entry.kind === "lane_attention" &&
              entry.targetThreadId === workerThreadId &&
              entry.summary === "CI is failing" &&
              entry.detail === "acme/app#7" &&
              entry.dedupeKey === `${String(workerThreadId)}\0pr_attention\0milestone:pr-failed`,
          ),
        );

        yield* hub.publish({
          id: MilestoneId.make("milestone:completed"),
          occurredAt: NOW_ISO,
          projectId,
          threadId: workerThreadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          type: "thread.run_settled",
          runId: RunId.make("run:completed"),
          outcome: "completed",
        } as MilestoneEvent);
        yield* advance;
        assert.equal((yield* Ref.get(dispatchesRef)).length, 0);
        assert.equal(yield* Queue.size(harness.wakes), 0);
        const afterCompleted = yield* Ref.get(escalationsRef);
        assert.isTrue(
          afterCompleted.some(
            (entry) =>
              entry.kind === "milestone_ready" &&
              entry.targetThreadId === workerThreadId &&
              entry.summary === 'Run completed on "Fix CI"' &&
              entry.detail === "run:completed" &&
              entry.dedupeKey === `${String(workerThreadId)}\0milestone_ready`,
          ),
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "falls back to the global router and records an alert when the lane rejects a wake",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router");
        const workerThreadId = ThreadId.make("thread:worker");
        const projectId = ProjectId.make("project:app");
        const dispatchSucceedsRef = yield* Ref.make(false);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
          >([]),
          escalationsRef,
          resolvedRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
          >([]),
          botThreadId,
          dispatchSucceedsRef,
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix CI",
              status: "running",
            }),
          ],
          laneServiceLayer,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          yield* hub.publish({
            id: MilestoneId.make("milestone:failed"),
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "system" },
            isSubagentChild: false,
            type: "thread.run_settled",
            runId: RunId.make("run:failed"),
            outcome: "failed",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");

          const wake = yield* Queue.take(harness.wakes);
          assert.equal(wake.threadId, botThreadId);
          assert.include(wake.text, "Run failed");
          const escalations = yield* Ref.get(escalationsRef);
          assert.isTrue(
            escalations.some(
              (entry) => entry.kind === "lane_attention" && entry.targetThreadId === workerThreadId,
            ),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "falls back to the main Router when the lane watchdog circuit is open on completion",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-circuit");
        const workerThreadId = ThreadId.make("thread:worker-circuit");
        const watchedThreadId = ThreadId.make("thread:watched-circuit");
        const projectId = ProjectId.make("project:app");
        const dispatchesRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef,
          escalationsRef,
          resolvedRef,
          botThreadId,
        });
        const watchdogLayer = Layer.succeed(
          BotWatchdogService.BotWatchdogService,
          BotWatchdogService.BotWatchdogService.of({
            start: () => Effect.void,
            probeOnce: () => Effect.void,
            handleThreadMilestone: () => Effect.void,
            getSnapshot: () =>
              Effect.succeed({
                enabled: true,
                tier1IntervalSeconds: PositiveInt.make(45),
                botTarget: null,
                targets: [],
                logs: [],
                updatedAt: NOW_ISO,
                tier2Enabled: false,
              }),
            performAction: () => Effect.die("unused"),
            isCircuitOpen: (threadId) => Effect.succeed(isBotLaneThreadId(threadId)),
            isMuted: () => Effect.succeed(false),
          }),
        );
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
            makeThreadShell({
              id: watchedThreadId,
              projectId,
              title: "Watched PR",
              pullRequests: [makePullRequestLink(7, "open", { watched: true })],
            }),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Fix CI",
            }),
            makeThreadShell({
              id: botLaneThreadIdFor(watchedThreadId),
              projectId,
              title: "Lane: Watched PR",
            }),
          ],
          laneServiceLayer,
          watchdogLayer,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          yield* hub.publish({
            id: MilestoneId.make("milestone:circuit"),
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            type: "thread.run_settled",
            runId: RunId.make("run:circuit"),
            outcome: "completed",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");

          assert.equal((yield* Ref.get(dispatchesRef)).length, 0);
          const wake = yield* Queue.take(harness.wakes);
          assert.equal(wake.threadId, botThreadId);
          assert.include(wake.text, "Run completed");
          const escalations = yield* Ref.get(escalationsRef);
          assert.isTrue(
            escalations.some(
              (entry) =>
                entry.kind === "milestone_ready" &&
                entry.targetThreadId === workerThreadId &&
                entry.detail === "run:circuit" &&
                entry.dedupeKey === `${String(workerThreadId)}\0milestone_ready`,
            ),
          );

          // A completed run whose watched PR is still unresolved must not record milestone_ready.
          yield* hub.publish({
            id: MilestoneId.make("milestone:circuit-pr"),
            occurredAt: NOW_ISO,
            projectId,
            threadId: watchedThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            type: "thread.run_settled",
            runId: RunId.make("run:circuit-pr"),
            outcome: "completed",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          const prWake = yield* Queue.take(harness.wakes);
          assert.equal(prWake.threadId, botThreadId);
          const afterPr = yield* Ref.get(escalationsRef);
          assert.isFalse(
            afterPr.some(
              (entry) =>
                entry.kind === "milestone_ready" &&
                entry.targetThreadId === watchedThreadId &&
                entry.detail === "run:circuit-pr",
            ),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "records lane_dispatch_failed and a milestone_ready fallback when a completed run cannot reach the lane",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-lane-fail");
        const workerThreadId = ThreadId.make("thread:worker-lane-fail");
        const projectId = ProjectId.make("project:app");
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const dispatchSucceedsRef = yield* Ref.make(false);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
          >([]),
          escalationsRef,
          resolvedRef,
          botThreadId,
          dispatchSucceedsRef,
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Fix CI",
            }),
          ],
          laneServiceLayer,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          yield* hub.publish({
            id: MilestoneId.make("milestone:lane-fail"),
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            type: "thread.run_settled",
            runId: RunId.make("run:lane-fail"),
            outcome: "completed",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");

          const wake = yield* Queue.take(harness.wakes);
          assert.equal(wake.threadId, botThreadId);
          assert.include(wake.text, "Run completed");
          const escalations = yield* Ref.get(escalationsRef);
          assert.isTrue(
            escalations.some(
              (entry) =>
                entry.kind === "lane_attention" &&
                entry.targetThreadId === workerThreadId &&
                entry.detail ===
                  "The lane dispatch failed; events were forwarded to the global Bot router.",
            ),
          );
          assert.isTrue(
            escalations.some(
              (entry) =>
                entry.kind === "milestone_ready" &&
                entry.targetThreadId === workerThreadId &&
                entry.detail === "run:lane-fail" &&
                entry.dedupeKey === `${String(workerThreadId)}\0milestone_ready`,
            ),
          );

          // When the lane recovers on a subsequent dispatch, stale lane_dispatch_failed cards resolve.
          yield* Ref.set(dispatchSucceedsRef, true);
          yield* hub.publish({
            id: MilestoneId.make("milestone:lane-recover"),
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            type: "thread.run_settled",
            runId: RunId.make("run:lane-recover"),
            outcome: "completed",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          const resolutions = yield* Ref.get(resolvedRef);
          assert.isTrue(
            resolutions.some(
              (entry) =>
                entry.targetThreadId === workerThreadId &&
                entry.kinds?.includes("lane_attention") === true &&
                entry.dedupeKeyPrefixes?.includes(
                  BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(workerThreadId),
                ) === true,
            ),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses one lane_dispatch_failed dedupe key for repeated failures on the same thread",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-lane-fail-dedupe");
        const workerThreadId = ThreadId.make("thread:worker-lane-fail-dedupe");
        const projectId = ProjectId.make("project:app");
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
          >([]),
          escalationsRef,
          resolvedRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
          >([]),
          botThreadId,
          dispatchSucceedsRef: yield* Ref.make(false),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Fix CI",
            }),
          ],
          laneServiceLayer,
        });
        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          for (const runId of ["run:fail-dedupe-1", "run:fail-dedupe-2"]) {
            yield* hub.publish({
              id: MilestoneId.make(`milestone:${runId}`),
              occurredAt: NOW_ISO,
              projectId,
              threadId: workerThreadId,
              parentThreadId: null,
              actor: { type: "agent" },
              isSubagentChild: false,
              type: "thread.run_settled",
              runId: RunId.make(runId),
              outcome: "completed",
            } as MilestoneEvent);
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
          }
          const failures = (yield* Ref.get(escalationsRef)).filter(
            (entry) =>
              entry.kind === "lane_attention" &&
              entry.detail ===
                "The lane dispatch failed; events were forwarded to the global Bot router.",
          );
          assert.lengthOf(failures, 2);
          assert.deepEqual(
            failures.map((entry) => entry.dedupeKey),
            [
              BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(workerThreadId),
              BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(workerThreadId),
            ],
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "escalates after consecutive lane completion wakes, suppresses further loops, and resets on human messages from either thread",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-cycle");
        const workerThreadId = ThreadId.make("thread:worker-cycle");
        const laneThreadId = botLaneThreadIdFor(workerThreadId);
        const projectId = ProjectId.make("project:app");
        const dispatchesRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef,
          escalationsRef,
          resolvedRef,
          botThreadId,
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Fix CI",
            }),
          ],
          laneServiceLayer,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          const publishCompleted = (runId: string) =>
            hub.publish({
              id: MilestoneId.make(`milestone:${runId}`),
              occurredAt: NOW_ISO,
              projectId,
              threadId: workerThreadId,
              parentThreadId: null,
              actor: { type: "agent" },
              isSubagentChild: false,
              type: "thread.run_settled",
              runId: RunId.make(runId),
              outcome: "completed",
            } as MilestoneEvent);

          for (let index = 1; index <= 4; index += 1) {
            yield* publishCompleted(`run:cycle-${index}`);
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
            assert.equal((yield* Ref.get(dispatchesRef)).length, index);
          }
          assert.equal((yield* Ref.get(escalationsRef)).length, 0);

          yield* publishCompleted("run:cycle-5");
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal((yield* Ref.get(dispatchesRef)).length, 4);
          let escalations = yield* Ref.get(escalationsRef);
          assert.lengthOf(escalations, 1);
          assert.equal(escalations[0]?.kind, "lane_attention");
          assert.include(escalations[0]?.summary ?? "", "Supervision lane cycle limit reached");
          assert.equal(escalations[0]?.detail, "run:cycle-5");
          assert.equal(
            escalations[0]?.dedupeKey,
            `${String(workerThreadId)}\0lane_cycle_limit\0run:cycle-5`,
          );
          let wake = yield* Queue.take(harness.wakes);
          assert.equal(wake.threadId, botThreadId);
          assert.include(wake.text, "Supervision lane cycle limit reached");
          assert.deepEqual(wake.notification?.source, { kind: "monitor" });

          yield* publishCompleted("run:cycle-6");
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal((yield* Ref.get(dispatchesRef)).length, 4);
          assert.equal(yield* Queue.size(harness.wakes), 0);
          escalations = yield* Ref.get(escalationsRef);
          assert.lengthOf(escalations, 1);

          // A human message on the target thread resolves lane_attention cards and resets the cycle counter.
          const resolvedBeforeTargetHuman = (yield* Ref.get(resolvedRef)).length;
          yield* Queue.offer(
            harness.domainEvents,
            makeUserMessageEvent({
              id: MessageId.make("msg:cycle-human-target"),
              threadId: workerThreadId,
              text: "Continue, I am here",
            }),
          );
          yield* TestClock.adjust(0);
          const targetHumanResolutions = (yield* Ref.get(resolvedRef)).slice(
            resolvedBeforeTargetHuman,
          );
          assert.deepEqual(targetHumanResolutions, [
            { targetThreadId: workerThreadId, kinds: ["lane_attention"] },
          ]);
          yield* publishCompleted("run:cycle-7");
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal((yield* Ref.get(dispatchesRef)).length, 5);

          // Reaching the limit again and having a human message in the lane itself also resolves
          // lane_attention cards and resets the cycle counter.
          for (let index = 8; index <= 10; index += 1) {
            yield* publishCompleted(`run:cycle-${index}`);
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
            assert.equal((yield* Ref.get(dispatchesRef)).length, index - 2);
          }
          yield* publishCompleted("run:cycle-11");
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal((yield* Ref.get(dispatchesRef)).length, 8);
          wake = yield* Queue.take(harness.wakes);
          assert.include(wake.text, "Supervision lane cycle limit reached");
          assert.lengthOf(yield* Ref.get(escalationsRef), 2);
          const resolvedBeforeLaneHuman = (yield* Ref.get(resolvedRef)).length;
          yield* Queue.offer(
            harness.domainEvents,
            makeUserMessageEvent({
              id: MessageId.make("msg:cycle-human-lane"),
              threadId: laneThreadId,
              text: "Lane continue",
            }),
          );
          yield* TestClock.adjust(0);
          const laneHumanResolutions = (yield* Ref.get(resolvedRef)).slice(resolvedBeforeLaneHuman);
          assert.deepEqual(laneHumanResolutions, [
            { targetThreadId: workerThreadId, kinds: ["lane_attention"] },
          ]);
          yield* publishCompleted("run:cycle-12");
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal((yield* Ref.get(dispatchesRef)).length, 9);
          assert.equal(yield* Queue.size(harness.wakes), 0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not let an in-flight lane dispatch restore completion wake counts reset mid-flight",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-inflight");
        const workerThreadId = ThreadId.make("thread:worker-inflight");
        const projectId = ProjectId.make("project:app");
        const dispatchesRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const gateEnabled = yield* Ref.make(false);
        const gateStarted = yield* Deferred.make<void>();
        const gateRelease = yield* Deferred.make<void>();
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef,
          escalationsRef,
          resolvedRef,
          botThreadId,
          dispatchGate: { enabled: gateEnabled, started: gateStarted, release: gateRelease },
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Fix CI",
            }),
          ],
          laneServiceLayer,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          const advance = Effect.gen(function* () {
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
          });
          const publishCompleted = (runId: string) =>
            hub.publish({
              id: MilestoneId.make(`milestone:${runId}`),
              occurredAt: NOW_ISO,
              projectId,
              threadId: workerThreadId,
              parentThreadId: null,
              actor: { type: "agent" },
              isSubagentChild: false,
              type: "thread.run_settled",
              runId: RunId.make(runId),
              outcome: "completed",
            } as MilestoneEvent);

          for (let index = 1; index <= 3; index += 1) {
            yield* publishCompleted(`run:inflight-${index}`);
            yield* advance;
          }
          assert.equal((yield* Ref.get(dispatchesRef)).length, 3);

          yield* Ref.set(gateEnabled, true);
          yield* publishCompleted("run:inflight-4");
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.await(gateStarted);

          yield* Queue.offer(
            harness.domainEvents,
            makeUserMessageEvent({
              id: MessageId.make("msg:inflight-reset"),
              threadId: workerThreadId,
              text: "Continue, I am here",
            }),
          );
          yield* TestClock.adjust(0);

          yield* Ref.set(gateEnabled, false);
          yield* Deferred.succeed(gateRelease, undefined);
          yield* TestClock.adjust(0);

          yield* publishCompleted("run:inflight-5");
          yield* advance;
          assert.equal((yield* Ref.get(dispatchesRef)).length, 5);
          assert.equal(
            (yield* Ref.get(escalationsRef)).some((entry) =>
              entry.summary.includes("Supervision lane cycle limit reached"),
            ),
            false,
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes lane flushes per thread so concurrent completion wakes still trigger lane_cycle_limit with lane_attention",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-serialized-cycle");
        const workerThreadId = ThreadId.make("thread:worker-serialized-cycle");
        const projectId = ProjectId.make("project:app");
        const dispatchesRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const gateEnabled = yield* Ref.make(false);
        const gateStarted = yield* Deferred.make<void>();
        const gateRelease = yield* Deferred.make<void>();
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef,
          escalationsRef,
          resolvedRef,
          botThreadId,
          dispatchGate: { enabled: gateEnabled, started: gateStarted, release: gateRelease },
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Fix CI",
            }),
          ],
          laneServiceLayer,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          const advance = Effect.gen(function* () {
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
          });
          const publishCompleted = (runId: string) =>
            hub.publish({
              id: MilestoneId.make(`milestone:${runId}`),
              occurredAt: NOW_ISO,
              projectId,
              threadId: workerThreadId,
              parentThreadId: null,
              actor: { type: "agent" },
              isSubagentChild: false,
              type: "thread.run_settled",
              runId: RunId.make(runId),
              outcome: "completed",
            } as MilestoneEvent);

          for (let index = 1; index <= 3; index += 1) {
            yield* publishCompleted(`run:serialized-${index}`);
            yield* advance;
          }
          assert.equal((yield* Ref.get(dispatchesRef)).length, 3);

          yield* Ref.set(gateEnabled, true);
          yield* publishCompleted("run:serialized-4");
          yield* advance;
          yield* Deferred.await(gateStarted);

          // Arrival of run 5 while run 4's dispatchToLane is still suspended must serialize behind
          // run 4 rather than starting an overlapping flush that skips the cycle limit check.
          yield* publishCompleted("run:serialized-5");
          yield* advance;
          assert.equal((yield* Ref.get(dispatchesRef)).length, 3);
          assert.lengthOf(yield* Ref.get(escalationsRef), 0);

          yield* Ref.set(gateEnabled, false);
          yield* Deferred.succeed(gateRelease, undefined);
          yield* TestClock.adjust(0);
          assert.equal((yield* Ref.get(dispatchesRef)).length, 4);

          yield* advance;
          assert.equal((yield* Ref.get(dispatchesRef)).length, 4);
          const escalations = yield* Ref.get(escalationsRef);
          assert.lengthOf(escalations, 1);
          assert.equal(escalations[0]?.kind, "lane_attention");
          assert.equal(
            escalations[0]?.dedupeKey,
            `${String(workerThreadId)}\0lane_cycle_limit\0run:serialized-5`,
          );
          const wake = yield* Queue.take(harness.wakes);
          assert.equal(wake.threadId, botThreadId);
          assert.include(wake.text, "Supervision lane cycle limit reached");

          // Subsequent completion wakes stay suppressed until reset.
          yield* publishCompleted("run:serialized-6");
          yield* advance;
          assert.equal((yield* Ref.get(dispatchesRef)).length, 4);
          assert.lengthOf(yield* Ref.get(escalationsRef), 1);
          assert.equal(yield* Queue.size(harness.wakes), 0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "clears lane blocker cards and resets completion wakes only for main router instructions",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-clears-cards");
        const workerThreadId = ThreadId.make("thread:worker-clears-cards");
        const laneThreadId = botLaneThreadIdFor(workerThreadId);
        const projectId = ProjectId.make("project:app");
        const dispatchesRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef,
          escalationsRef,
          resolvedRef,
          botThreadId,
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Fix CI",
            }),
          ],
          laneServiceLayer,
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          const advance = Effect.gen(function* () {
            yield* TestClock.adjust(0);
            yield* TestClock.adjust("2 seconds");
          });
          const publishCompleted = (runId: string) =>
            hub.publish({
              id: MilestoneId.make(`milestone:${runId}`),
              occurredAt: NOW_ISO,
              projectId,
              threadId: workerThreadId,
              parentThreadId: null,
              actor: { type: "agent" },
              isSubagentChild: false,
              type: "thread.run_settled",
              runId: RunId.make(runId),
              outcome: "completed",
            } as MilestoneEvent);

          for (let index = 1; index <= 5; index += 1) {
            yield* publishCompleted(`run:router-clear-${index}`);
            yield* advance;
          }
          assert.equal((yield* Ref.get(dispatchesRef)).length, 4);
          assert.lengthOf(yield* Ref.get(escalationsRef), 1);
          yield* Queue.take(harness.wakes);

          // A lane-thread message must not clear router cards or reset the cycle counter.
          const resolvedBeforeLaneMsg = (yield* Ref.get(resolvedRef)).length;
          yield* Queue.offer(
            harness.domainEvents,
            makeUserMessageEvent({
              id: MessageId.make("msg:from-lane"),
              threadId: workerThreadId,
              text: "Lane follow-up",
              createdBy: "agent",
              senderThreadId: laneThreadId,
            }),
          );
          yield* TestClock.adjust(0);
          yield* publishCompleted("run:router-clear-6");
          yield* advance;
          assert.equal((yield* Ref.get(dispatchesRef)).length, 4);
          assert.lengthOf(yield* Ref.get(resolvedRef), resolvedBeforeLaneMsg);
          assert.lengthOf(yield* Ref.get(escalationsRef), 1);

          // A main router instruction clears all lane_attention cards and resets the completion counter.
          yield* Queue.offer(
            harness.domainEvents,
            makeUserMessageEvent({
              id: MessageId.make("msg:from-router"),
              threadId: workerThreadId,
              text: "Resume the lane",
              createdBy: "agent",
              senderThreadId: botThreadId,
            }),
          );
          yield* TestClock.adjust(0);
          const resolutions = yield* Ref.get(resolvedRef);
          assert.lengthOf(resolutions, resolvedBeforeLaneMsg + 2);
          const routerResolution = resolutions[resolvedBeforeLaneMsg];
          assert.equal(routerResolution?.targetThreadId, workerThreadId);
          assert.deepEqual(routerResolution?.kinds, ["lane_attention"]);
          assert.isUndefined(routerResolution?.dedupeKeyPrefixes);
          const mentionResolution = resolutions[resolvedBeforeLaneMsg + 1];
          assert.equal(mentionResolution?.targetThreadId, workerThreadId);
          assert.deepEqual(mentionResolution?.kinds, ["mention"]);
          assert.equal(mentionResolution?.createdAtOrBeforeMs, DateTime.toEpochMillis(NOW_UTC));

          yield* publishCompleted("run:router-clear-7");
          yield* advance;
          assert.equal((yield* Ref.get(dispatchesRef)).length, 5);
          assert.lengthOf(yield* Ref.get(escalationsRef), 1);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps draining pendingLaneWakes when an earlier processLaneWakeBatch fails", () =>
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("bot:router-batch-fail-drain");
      const workerThreadId = ThreadId.make("thread:worker-batch-fail-drain");
      const projectId = ProjectId.make("project:app");
      const dispatchesRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
      >([]);
      const gateEnabled = yield* Ref.make(true);
      const gateStarted = yield* Deferred.make<void>();
      const gateRelease = yield* Deferred.make<void>();
      const dispatchDiesRef = yield* Ref.make(true);
      const laneServiceLayer = makeLaneMock({
        bypassRef: yield* Ref.make(0),
        dispatchesRef,
        escalationsRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]),
        resolvedRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]),
        botThreadId,
        dispatchDiesRef,
        dispatchGate: { enabled: gateEnabled, started: gateStarted, release: gateRelease },
      });
      const harness = yield* makeReactorRoutingHarness({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
          makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
          makeThreadShell({
            id: botLaneThreadIdFor(workerThreadId),
            projectId,
            title: "Lane: Fix CI",
          }),
        ],
        laneServiceLayer,
      });

      yield* Effect.gen(function* () {
        const hub = yield* MilestoneHub.MilestoneHub;
        const reactor = yield* BotWatchReactor.BotWatchReactor;
        yield* reactor.start();
        const advance = Effect.gen(function* () {
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
        });
        const publishCompleted = (runId: string) =>
          hub.publish({
            id: MilestoneId.make(`milestone:${runId}`),
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            type: "thread.run_settled",
            runId: RunId.make(runId),
            outcome: "completed",
          } as MilestoneEvent);

        yield* publishCompleted("run:batch-fail-1");
        yield* advance;
        yield* Deferred.await(gateStarted);

        // Queue a second item while batch 1 is in flight inside processLaneWakeBatch.
        yield* publishCompleted("run:batch-recover-2");
        yield* TestClock.adjust(0);

        yield* Ref.set(gateEnabled, false);
        yield* Deferred.succeed(gateRelease, undefined);
        yield* TestClock.adjust(0);
        assert.equal((yield* Ref.get(dispatchesRef)).length, 0);

        // After batch 1 fails, the flush loop continues and drains batch 2.
        yield* Ref.set(dispatchDiesRef, false);
        yield* advance;
        const dispatches = yield* Ref.get(dispatchesRef);
        assert.lengthOf(dispatches, 1);
        assert.equal(dispatches[0]?.completedRun?.runId, RunId.make("run:batch-recover-2"));
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not count failed lane dispatches toward the completion-wake cycle limit", () =>
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("bot:router-lane-dispatch-fail-loop");
      const workerThreadId = ThreadId.make("thread:worker-dispatch-fail-loop");
      const projectId = ProjectId.make("project:app");
      const escalationsRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
      >([]);
      const laneServiceLayer = makeLaneMock({
        bypassRef: yield* Ref.make(0),
        dispatchesRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]),
        escalationsRef,
        resolvedRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]),
        botThreadId,
        dispatchSucceedsRef: yield* Ref.make(false),
      });
      const harness = yield* makeReactorRoutingHarness({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
          makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
          makeThreadShell({
            id: botLaneThreadIdFor(workerThreadId),
            projectId,
            title: "Lane: Fix CI",
          }),
        ],
        laneServiceLayer,
      });

      yield* Effect.gen(function* () {
        const hub = yield* MilestoneHub.MilestoneHub;
        const reactor = yield* BotWatchReactor.BotWatchReactor;
        yield* reactor.start();
        for (let index = 1; index <= 5; index += 1) {
          yield* hub.publish({
            id: MilestoneId.make(`milestone:dispatch-fail-${index}`),
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            type: "thread.run_settled",
            runId: RunId.make(`run:dispatch-fail-${index}`),
            outcome: "completed",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
        }
        const escalations = yield* Ref.get(escalationsRef);
        assert.equal(
          escalations.some(
            (entry) =>
              entry.summary.includes("Supervision lane cycle limit reached") ||
              entry.dedupeKey?.includes("\0lane_cycle_limit\0") === true,
          ),
          false,
        );
        assert.equal(
          escalations.filter(
            (entry) =>
              entry.kind === "lane_attention" &&
              entry.summary.includes("Supervision lane unavailable"),
          ).length,
          5,
        );
        assert.equal(yield* Queue.size(harness.wakes), 5);
        for (let index = 0; index < 5; index += 1) {
          const wake = yield* Queue.take(harness.wakes);
          assert.notInclude(wake.text, "cycle limit");
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "actively cancels stale queued completed-run wakes on active runs and new completions without cancelling mixed live wakes",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-cancel");
        const workerThreadId = ThreadId.make("thread:worker-cancel");
        const otherThreadId = ThreadId.make("thread:other-cancel");
        const projectId = ProjectId.make("project:app");
        const otherRunId = RunId.make("run:other-active");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "Router" })],
          [workerThreadId, makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" })],
          [
            otherThreadId,
            makeThreadShell({
              id: otherThreadId,
              projectId,
              title: "Other",
              latestRunId: otherRunId,
            }),
          ],
        ]);
        let queuedRuns: Array<{
          readonly id: RunId;
          readonly userMessageId: MessageId;
          readonly status: "queued";
        }> = [];
        let queuedMessages: Array<{
          readonly id: MessageId;
          readonly notification: {
            readonly source: {
              readonly kind: "monitor";
              readonly completedRuns: ReadonlyArray<{
                readonly threadId: ThreadId;
                readonly runId: RunId;
              }>;
            };
            readonly outcome: "completed";
            readonly summary: string;
          };
        }> = [];
        const recordQueries: ThreadId[] = [];
        const getThreadRecords = ((
          threadId: ThreadId,
          fields: ReadonlyArray<string>,
          filter?: { readonly messageIds?: ReadonlyArray<MessageId> },
        ) => {
          recordQueries.push(threadId);
          if (threadId !== botThreadId) return Effect.succeed({ runs: [], messages: [] });
          if (fields.includes("runs")) return Effect.succeed({ runs: queuedRuns });
          if (fields.includes("messages")) {
            const ids = new Set(filter?.messageIds ?? []);
            return Effect.succeed({
              messages: queuedMessages.filter((message) => ids.has(message.id)),
            });
          }
          return Effect.succeed({});
        }) as never;
        const cancellations: Array<
          Extract<OrchestrationV2Command, { readonly type: "queued-run.cancel" }>
        > = [];
        const harness = yield* makeReactorBaseHarness({
          settings,
          shells,
          getThreadRecords,
          onCommand: (command) => {
            if (command.type === "queued-run.cancel") cancellations.push(command);
          },
        });

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();
          const oldRunId = RunId.make("run:queued-old");
          queuedRuns = [
            {
              id: RunId.make("run:queued-1"),
              userMessageId: MessageId.make("msg:q1"),
              status: "queued",
            },
            {
              id: RunId.make("run:queued-2"),
              userMessageId: MessageId.make("msg:q2"),
              status: "queued",
            },
          ];
          queuedMessages = [
            {
              id: MessageId.make("msg:q1"),
              notification: {
                source: {
                  kind: "monitor",
                  completedRuns: [{ threadId: workerThreadId, runId: oldRunId }],
                },
                outcome: "completed",
                summary: "Old wake",
              },
            },
            {
              id: MessageId.make("msg:q2"),
              notification: {
                source: {
                  kind: "monitor",
                  completedRuns: [
                    { threadId: workerThreadId, runId: oldRunId },
                    { threadId: otherThreadId, runId: otherRunId },
                  ],
                },
                outcome: "completed",
                summary: "Mixed wake",
              },
            },
          ];

          // A monitor wake with completedRuns registers the receiver thread for active cancellation.
          yield* Queue.offer(harness.domainEvents, {
            id: EventId.make("evt:track-completed-wake"),
            type: "message.updated",
            threadId: botThreadId,
            occurredAt: NOW_UTC,
            payload: {
              id: MessageId.make("msg:track-completed"),
              threadId: botThreadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Run completed",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: NOW_UTC,
              updatedAt: NOW_UTC,
              notification: {
                source: {
                  kind: "monitor",
                  completedRuns: [{ threadId: workerThreadId, runId: oldRunId }],
                },
                outcome: "completed",
                summary: "Run completed",
              },
            },
          } as unknown as OrchestrationV2DomainEvent);
          yield* TestClock.adjust(0);

          // Starting a new active run on the target cancels only the stale same-target wake; the
          // mixed wake keeps its still-live entry for the other thread.
          yield* Queue.offer(harness.domainEvents, {
            id: EventId.make("evt:new-active-run"),
            type: "run.created",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: {
              id: RunId.make("run:new-active"),
              threadId: workerThreadId,
              ordinal: PositiveInt.make(3),
              providerInstanceId: CODEX_INSTANCE_ID,
              modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
              providerThreadId: null,
              userMessageId: MessageId.make("msg:new-active"),
              rootNodeId: NodeId.make("node:new-active"),
              activeAttemptId: null,
              status: "running",
              requestedAt: NOW_UTC,
              startedAt: NOW_UTC,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          } as unknown as OrchestrationV2DomainEvent);
          yield* TestClock.adjust(0);
          assert.lengthOf(cancellations, 1);
          assert.equal(cancellations[0]?.threadId, botThreadId);
          assert.equal(cancellations[0]?.runId, RunId.make("run:queued-1"));

          // A new completion wake also cancels an older queued completed-run wake.
          cancellations.length = 0;
          queuedRuns = [
            {
              id: RunId.make("run:queued-old-2"),
              userMessageId: MessageId.make("msg:q3"),
              status: "queued",
            },
          ];
          queuedMessages = [
            {
              id: MessageId.make("msg:q3"),
              notification: {
                source: {
                  kind: "monitor",
                  completedRuns: [
                    { threadId: workerThreadId, runId: RunId.make("run:stale-completed") },
                  ],
                },
                outcome: "completed",
                summary: "Stale completed wake",
              },
            },
          ];
          const newCompletedRunId = RunId.make("run:new-completed");
          shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix CI",
              latestRunId: newCompletedRunId,
            }),
          );
          yield* hub.publish({
            id: MilestoneId.make("milestone:new-completed"),
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            type: "thread.run_settled",
            runId: newCompletedRunId,
            outcome: "completed",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.lengthOf(cancellations, 1);
          assert.equal(cancellations[0]?.threadId, botThreadId);
          assert.equal(cancellations[0]?.runId, RunId.make("run:queued-old-2"));

          // An unrelated thread's run.created must not scan tracked receiver threads.
          recordQueries.length = 0;
          yield* Queue.offer(harness.domainEvents, {
            id: EventId.make("evt:unrelated-active-run"),
            type: "run.created",
            threadId: otherThreadId,
            occurredAt: NOW_UTC,
            payload: {
              id: RunId.make("run:unrelated-active"),
              threadId: otherThreadId,
              ordinal: PositiveInt.make(3),
              providerInstanceId: CODEX_INSTANCE_ID,
              modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
              providerThreadId: null,
              userMessageId: MessageId.make("msg:unrelated-active"),
              rootNodeId: NodeId.make("node:unrelated-active"),
              activeAttemptId: null,
              status: "running",
              requestedAt: NOW_UTC,
              startedAt: NOW_UTC,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          } as unknown as OrchestrationV2DomainEvent);
          yield* TestClock.adjust(0);
          assert.deepEqual(recordQueries, []);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotWatchdogService supervision lanes", () => {
  it.effect("probes an active supervision lane as a supervision_lane target", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-watchdog-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router");
      const targetThreadId = ThreadId.make("thread:lane-target");
      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      const projectId = ProjectId.make("project:app");
      const old = DateTime.makeUnsafe("2026-08-19T23:30:00.000Z");
      const fixture = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({
            id: targetThreadId,
            projectId,
            title: "Fix",
            status: "running",
          }),
          makeThreadShell({
            id: laneThreadId,
            projectId,
            title: "Lane: Fix",
            status: "running",
            updatedAt: old,
            activityRunStartedAt: old,
            latestRunStartedAt: old,
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        const snapshot = yield* watchdog.getSnapshot();
        const lane = snapshot.targets.find((target) => target.threadId === laneThreadId);
        assert.isDefined(lane);
        assert.equal(lane?.targetKind, "supervision_lane");
        assert.equal(lane?.healthStatus, "stalled");
        assert.equal(lane?.faultKind, "silent_stall");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips leftover lanes whose supervised target is excluded", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-stale-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router");
      const targetThreadId = ThreadId.make("thread:lane-stale");
      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      const projectId = ProjectId.make("project:app");
      const fixture = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botExcludedThreadIds: [targetThreadId],
        },
        shells: [
          makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
          makeThreadShell({ id: targetThreadId, projectId, title: "Fix", status: "running" }),
          makeThreadShell({
            id: laneThreadId,
            projectId,
            title: "Lane: Fix",
            status: "failed",
            lastError: "boom",
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        const snapshot = yield* watchdog.getSnapshot();
        assert.isUndefined(
          snapshot.targets.find(
            (target) => target.threadId === laneThreadId || target.threadId === targetThreadId,
          ),
        );

        yield* watchdog.handleThreadMilestone(
          makeSettledMilestone({
            threadId: laneThreadId,
            projectId,
            runId: RunId.make("run:stale"),
            outcome: "failed",
          }),
        );
        const afterMilestone = yield* watchdog.getSnapshot();
        assert.isUndefined(
          afterMilestone.targets.find((target) => target.threadId === laneThreadId),
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never writes a lane file for a lane thread and flushes the target on compaction", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-file-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router");
      const targetThreadId = ThreadId.make("thread:lane-file");
      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      const projectId = ProjectId.make("project:app");
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const fixture = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({ id: targetThreadId, projectId, title: "Fix", status: "running" }),
          makeThreadShell({
            id: laneThreadId,
            projectId,
            title: "Lane: Fix",
            status: "running",
            updatedAt: WATCHDOG_NOW,
            latestRunStartedAt: WATCHDOG_NOW,
          }),
        ],
        domainEvents: Stream.fromQueue(domainEvents),
      });
      const lanesDir = `${baseDir}/scratch/bot/lanes`;
      const laneFile = (threadId: ThreadId) =>
        `${lanesDir}/${BotLaneStateStore.safeLaneFileName(String(threadId))}`;
      // The flush runs in a forked fiber doing real I/O: signal when it atomically writes the
      // supervised thread's lane file, instead of polling the clock or wall time.
      const laneWritten = yield* Deferred.make<void>();
      const wrappedFileSystem = {
        ...fileSystem,
        rename: (from: string, to: string) =>
          fileSystem
            .rename(from, to)
            .pipe(
              Effect.tap(() =>
                to === laneFile(targetThreadId)
                  ? Deferred.succeed(laneWritten, undefined)
                  : Effect.void,
              ),
            ),
      } as FileSystem.FileSystem;

      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        // The lane is monitored, but never owns a `lanes/bot:lane:X.md` file.
        assert.isTrue(
          (yield* watchdog.getSnapshot()).targets.some(
            (target) =>
              target.threadId === laneThreadId && target.targetKind === "supervision_lane",
          ),
        );
        assert.isFalse(yield* fileSystem.exists(laneFile(laneThreadId)));

        yield* Queue.offer(domainEvents, {
          type: "turn-item.updated",
          threadId: laneThreadId,
          payload: { type: "compaction" },
        } as unknown as OrchestrationV2DomainEvent);
        yield* watchdog.start();
        yield* TestClock.adjust(0);
        yield* Deferred.await(laneWritten);

        // The flush lands on the supervised thread's lane file instead.
        assert.isTrue(yield* fileSystem.exists(laneFile(targetThreadId)));
        const content = yield* fileSystem.readFileString(laneFile(targetThreadId));
        assert.include(content, `Thread ID: ${String(targetThreadId)}`);
        assert.isFalse(yield* fileSystem.exists(laneFile(laneThreadId)));
      }).pipe(
        Effect.provide(fixture.layer),
        Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "anchors a supervision lane resume on the target lane file and never writes a bot_lane file",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-resume-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router");
        const targetThreadId = ThreadId.make("thread:lane-resume");
        const laneThreadId = botLaneThreadIdFor(targetThreadId);
        const runId = RunId.make("run:lane-resume");
        const projectId = ProjectId.make("project:lane-resume");
        const targetShell = makeThreadShell({
          id: targetThreadId,
          projectId,
          title: "Target",
          status: "running",
        });
        const laneShell = makeThreadShell({
          id: laneThreadId,
          projectId,
          title: "Lane: Target",
          status: "interrupted",
          latestRunId: runId,
          updatedAt: WATCHDOG_NOW,
        });
        const lanesDir = `${baseDir}/scratch/bot/lanes`;
        const laneFile = (threadId: ThreadId) =>
          `${lanesDir}/${BotLaneStateStore.safeLaneFileName(String(threadId))}`;
        // Seed the supervised thread's contract anchor. The lane must mirror this file, not own one.
        yield* fileSystem.makeDirectory(lanesDir, { recursive: true });
        yield* fileSystem.writeFileString(
          laneFile(targetThreadId),
          [
            "# Bot Lane: Target",
            "",
            `- Thread ID: ${targetThreadId}`,
            `- Project ID: ${projectId}`,
            "- Branch: -",
            "- Status: running",
            "",
            "## Goal",
            "",
            "Ship the supervised target task",
            "",
            "## User Constraints",
            "",
            "- Never touch main",
            "",
          ].join("\n"),
        );
        const fixture = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            targetShell,
            laneShell,
          ],
          recordsByThread: new Map([
            [
              laneThreadId,
              makeWatchdogRecords(laneShell, {
                runs: [
                  {
                    id: runId,
                    threadId: laneThreadId,
                    ordinal: 1,
                    providerInstanceId: CODEX_INSTANCE_ID,
                    modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
                    providerThreadId: null,
                    userMessageId: MessageId.make(`message:${runId}`),
                    rootNodeId: null,
                    activeAttemptId: null,
                    status: "interrupted",
                    requestedAt: WATCHDOG_NOW,
                    startedAt: WATCHDOG_NOW,
                    completedAt: null,
                    checkpointId: null,
                    contextHandoffId: null,
                  } as unknown as OrchestrationV2Run,
                ],
              }),
            ],
          ]),
        });

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          yield* watchdog.probeOnce();
          yield* TestClock.adjust("30 seconds");
          yield* watchdog.probeOnce();

          const resumes = fixture.commands.filter(
            (command) =>
              command.type === "message.dispatch" && command.manualContinuationOfRunId === runId,
          );
          assert.lengthOf(resumes, 1);
          const resume = resumes[0]!;
          assert.equal(resume.type, "message.dispatch");
          if (resume.type === "message.dispatch") {
            // The resume still targets the lane thread, but its anchor comes from the target.
            assert.equal(resume.threadId, laneThreadId);
            assert.include(resume.text, "<lane_state_anchor>");
            assert.include(resume.text, "Ship the supervised target task");
            assert.include(resume.text, "Never touch main");
            assert.include(
              resume.text,
              `lanes/${BotLaneStateStore.safeLaneFileName(String(targetThreadId))}`,
            );
            assert.notInclude(resume.text, "(no lane state was available)");
          }

          // The lane must never materialize a phantom `lanes/bot_lane_*.md` file.
          assert.isFalse(yield* fileSystem.exists(laneFile(laneThreadId)));
          const names = yield* fileSystem.readDirectory(lanesDir);
          assert.deepEqual(
            names.filter((name) => name.startsWith("bot_lane_")),
            [],
          );
          assert.isTrue(yield* fileSystem.exists(laneFile(targetThreadId)));
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("opens the circuit on a repeatedly failing lane and records a router escalation", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-ci-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router");
      const targetThreadId = ThreadId.make("thread:lane-fail");
      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      const projectId = ProjectId.make("project:app");
      const escalationsRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
      >([]);
      const resolvedRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
      >([]);
      const laneServiceLayer = makeLaneMock({
        bypassRef: yield* Ref.make(0),
        dispatchesRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]),
        escalationsRef,
        resolvedRef,
        botThreadId,
      });
      const fixture = makeWatchdogTestLayer({
        baseDir,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        },
        shells: [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
          }),
          makeThreadShell({
            id: targetThreadId,
            projectId,
            title: "Fix",
            status: "running",
          }),
          makeThreadShell({
            id: laneThreadId,
            projectId,
            title: "Lane: Fix",
            status: "failed",
            lastError: "boom",
            latestRunId: RunId.make("run:lane-3"),
          }),
        ],
        laneServiceLayer,
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        for (const runId of [
          RunId.make("run:lane-1"),
          RunId.make("run:lane-2"),
          RunId.make("run:lane-3"),
        ]) {
          yield* watchdog.handleThreadMilestone(
            makeSettledMilestone({ threadId: laneThreadId, projectId, runId, outcome: "failed" }),
          );
        }
        const escalations = yield* Ref.get(escalationsRef);
        assert.equal(escalations.length, 1);
        assert.equal(escalations[0]?.kind, "watchdog_circuit_open");
        const watchdogPayload = escalations[0]?.watchdog;
        assert.isDefined(watchdogPayload);
        assert.equal(watchdogPayload?.faultKind, "repeated_failure");
        assert.equal(watchdogPayload?.recoveryCount, 0);
        assert.equal(watchdogPayload?.maxRecoveryAttempts, 3);
        assert.isString(watchdogPayload?.fingerprint);
        assert.equal(watchdogPayload?.fingerprint, escalations[0]?.detail);
        const snapshot = yield* watchdog.getSnapshot();
        const lane = snapshot.targets.find((target) => target.threadId === laneThreadId);
        assert.equal(lane?.circuitState, "open");
        assert.equal(lane?.targetKind, "supervision_lane");

        // A completed run resets the circuit and resolves the inbox items it raised.
        yield* watchdog.handleThreadMilestone(
          makeSettledMilestone({
            threadId: laneThreadId,
            projectId,
            runId: RunId.make("run:lane-recovered"),
            outcome: "completed",
          }),
        );
        const resolutions = yield* Ref.get(resolvedRef);
        assert.isTrue(
          resolutions.some(
            (entry) =>
              entry.targetThreadId === targetThreadId &&
              entry.kinds?.includes("watchdog_circuit_open") === true,
          ),
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps lane_blocker cards when a healthy lane completes and excludes their prefixes when resetting an escalated lane",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-blocker-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-blocker");
        const targetThreadId = ThreadId.make("thread:lane-blocker-target");
        const laneThreadId = botLaneThreadIdFor(targetThreadId);
        const projectId = ProjectId.make("project:app");
        const resolvedRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
          >([]),
          escalationsRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
          >([]),
          resolvedRef,
          botThreadId,
        });
        const fixture = makeWatchdogTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${baseDir}/scratch/bot`,
            }),
            makeThreadShell({ id: targetThreadId, projectId, title: "Fix", status: "running" }),
            makeThreadShell({
              id: laneThreadId,
              projectId,
              title: "Lane: Fix",
              status: "running",
              updatedAt: WATCHDOG_NOW,
              latestRunStartedAt: WATCHDOG_NOW,
            }),
          ],
          laneServiceLayer,
        });

        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          yield* watchdog.probeOnce();
          // A healthy lane completing its turn either has no state or no escalation; it must not
          // resolve the lane_blocker card it just reported.
          yield* watchdog.handleThreadMilestone(
            makeSettledMilestone({
              threadId: laneThreadId,
              projectId,
              runId: RunId.make("run:lane-healthy"),
              outcome: "completed",
            }),
          );
          assert.lengthOf(yield* Ref.get(resolvedRef), 0);

          fixture.shells.set(
            laneThreadId,
            makeThreadShell({
              id: laneThreadId,
              projectId,
              title: "Lane: Fix",
              status: "failed",
              lastError: "boom",
              latestRunId: RunId.make("run:lane-fail-3"),
            }),
          );
          for (const runId of [
            RunId.make("run:lane-fail-1"),
            RunId.make("run:lane-fail-2"),
            RunId.make("run:lane-fail-3"),
          ]) {
            yield* watchdog.handleThreadMilestone(
              makeSettledMilestone({ threadId: laneThreadId, projectId, runId, outcome: "failed" }),
            );
          }
          const snapshot = yield* watchdog.getSnapshot();
          assert.equal(
            snapshot.targets.find((target) => target.threadId === laneThreadId)?.circuitState,
            "open",
          );

          yield* watchdog.handleThreadMilestone(
            makeSettledMilestone({
              threadId: laneThreadId,
              projectId,
              runId: RunId.make("run:lane-recovered"),
              outcome: "completed",
            }),
          );
          const resolutions = yield* Ref.get(resolvedRef);
          assert.isAbove(resolutions.length, 0);
          const last = resolutions.at(-1)!;
          assert.equal(last.targetThreadId, targetThreadId);
          assert.deepEqual(last.kinds, ["watchdog_circuit_open", "watchdog_confirmation"]);
          assert.deepEqual(last.excludeDedupeKeyPrefixes, [
            `${String(targetThreadId)}\0lane_blocker\0`,
            `${String(targetThreadId)}\0lane_cycle_limit\0`,
          ]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

function makeTier2InspectorLayer(input: {
  readonly callsRef: Ref.Ref<number>;
  readonly resultRef: Ref.Ref<BotSemanticInspector.BotSemanticInspectionResult>;
}) {
  return Layer.succeed(
    BotSemanticInspector.BotSemanticInspector,
    BotSemanticInspector.BotSemanticInspector.of({
      inspectStagnation: () =>
        Ref.update(input.callsRef, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(input.resultRef)),
        ),
    }),
  );
}

function makeTier2Fixture(input: {
  readonly baseDir: string;
  readonly semanticInspection: boolean;
  readonly inspectorLayer: Layer.Layer<BotSemanticInspector.BotSemanticInspector>;
  readonly toolUpdatedAt?: DateTime.Utc;
  readonly laneServiceLayer?: Layer.Layer<BotSupervisionLaneService.BotSupervisionLaneService>;
  /** Probe the lane of this supervised target instead of an ordinary supervised thread. */
  readonly laneTargetThreadId?: ThreadId;
  /** Report a run that started just now, exercising the cheap no-records short-circuit. */
  readonly recentRunStart?: boolean;
  readonly recordsReadCounts?: Map<ThreadId, number>;
}) {
  const botThreadId = ThreadId.make("bot:router");
  const laneTargetThreadId = input.laneTargetThreadId ?? null;
  const threadId =
    laneTargetThreadId === null
      ? ThreadId.make("thread:tier2")
      : botLaneThreadIdFor(laneTargetThreadId);
  const projectId = ProjectId.make("project:app");
  const runStart = DateTime.makeUnsafe("2026-08-19T23:30:00.000Z");
  const run = {
    id: RunId.make("run:tier2"),
    ordinal: 1,
    status: "running",
    requestedAt: runStart,
    startedAt: runStart,
    activeAttemptId: null,
  } as unknown as OrchestrationV2Run;
  const shell = makeThreadShell({
    id: threadId,
    projectId,
    title: laneTargetThreadId === null ? "Tier-2 target" : "Lane: Tier-2 target",
    status: "running",
    updatedAt: WATCHDOG_NOW,
    activityRunStartedAt: input.recentRunStart === true ? WATCHDOG_NOW : runStart,
    latestRunStartedAt: input.recentRunStart === true ? WATCHDOG_NOW : runStart,
    latestRunId: run.id,
  });
  const turnItems =
    input.toolUpdatedAt === undefined
      ? []
      : [
          {
            type: "command_execution",
            runId: run.id,
            status: "completed",
            startedAt: input.toolUpdatedAt,
            completedAt: input.toolUpdatedAt,
            updatedAt: input.toolUpdatedAt,
          } as unknown as OrchestrationV2TurnItem,
        ];
  const message = {
    role: "assistant",
    text: "still working on the same command",
    createdAt: runStart,
    updatedAt: runStart,
  } as unknown as OrchestrationV2ConversationMessage;
  const fixture = makeWatchdogTestLayer({
    baseDir: input.baseDir,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      botEnabled: true,
      botThreadId,
      botGlobalSupervision: true,
      botWatchdogSemanticInspection: input.semanticInspection,
    },
    shells: [
      makeThreadShell({
        id: botThreadId,
        projectId,
        title: "Router",
        worktreePath: `${input.baseDir}/scratch/bot`,
      }),
      ...(laneTargetThreadId === null
        ? []
        : [
            makeThreadShell({
              id: laneTargetThreadId,
              projectId,
              title: "Tier-2 target",
              status: "running",
            }),
          ]),
      shell,
    ],
    recordsByThread: new Map([
      [threadId, makeWatchdogRecords(shell, { runs: [run], messages: [message], turnItems })],
    ]),
    semanticInspectorLayer: input.inspectorLayer,
    ...(input.laneServiceLayer === undefined ? {} : { laneServiceLayer: input.laneServiceLayer }),
    ...(input.recordsReadCounts === undefined
      ? {}
      : { recordsReadCounts: input.recordsReadCounts }),
  });
  return { ...fixture, threadId };
}

describe("BotWatchdogService Tier-2 semantic inspection", () => {
  it.effect("makes zero model calls and reports disabled when the setting is off", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-tier2-off-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const callsRef = yield* Ref.make(0);
      const resultRef = yield* Ref.make<BotSemanticInspector.BotSemanticInspectionResult>({
        status: "stagnant",
        confidence: "high",
        summary: "stuck",
        suggestedAction: "nudge_lane",
      });
      const fixture = makeTier2Fixture({
        baseDir,
        semanticInspection: false,
        inspectorLayer: makeTier2InspectorLayer({ callsRef, resultRef }),
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        assert.equal(yield* Ref.get(callsRef), 0);
        const snapshot = yield* watchdog.getSnapshot();
        assert.isFalse(snapshot.tier2Enabled);
        const target = snapshot.targets.find((entry) => entry.threadId === fixture.threadId);
        assert.equal(target?.tier2Status, "disabled");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not inspect while tools are still making progress", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-tier2-progress-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const callsRef = yield* Ref.make(0);
      const resultRef = yield* Ref.make<BotSemanticInspector.BotSemanticInspectionResult>({
        status: "stagnant",
        confidence: "high",
        summary: "stuck",
        suggestedAction: "nudge_lane",
      });
      const fixture = makeTier2Fixture({
        baseDir,
        semanticInspection: true,
        inspectorLayer: makeTier2InspectorLayer({ callsRef, resultRef }),
        toolUpdatedAt: WATCHDOG_NOW,
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        assert.equal(yield* Ref.get(callsRef), 0);
        const snapshot = yield* watchdog.getSnapshot();
        const target = snapshot.targets.find((entry) => entry.threadId === fixture.threadId);
        assert.equal(target?.tier2Status, "healthy");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("inspects once after ten quiet minutes, records stagnation, and nudges the lane", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-tier2-stagnant-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const callsRef = yield* Ref.make(0);
      const dispatchesRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
      >([]);
      const resultRef = yield* Ref.make<BotSemanticInspector.BotSemanticInspectionResult>({
        status: "stagnant",
        confidence: "medium",
        summary: "repeating the same failing command",
        suggestedAction: "nudge_lane",
      });
      const laneServiceLayer = makeLaneMock({
        bypassRef: yield* Ref.make(0),
        dispatchesRef,
        escalationsRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]),
        resolvedRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]),
        botThreadId: ThreadId.make("bot:router"),
      });
      const fixture = makeTier2Fixture({
        baseDir,
        semanticInspection: true,
        inspectorLayer: makeTier2InspectorLayer({ callsRef, resultRef }),
        laneServiceLayer,
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        assert.equal(yield* Ref.get(callsRef), 1);
        assert.equal((yield* Ref.get(dispatchesRef)).length, 1);
        const snapshot = yield* watchdog.getSnapshot();
        const target = snapshot.targets.find((entry) => entry.threadId === fixture.threadId);
        assert.equal(target?.tier2Status, "stagnant");
        assert.include(target?.tier2Summary ?? "", "repeating");
        assert.isTrue(snapshot.logs.some((entry) => entry.action === "tier2_stagnant"));

        yield* watchdog.probeOnce();
        assert.equal(yield* Ref.get(callsRef), 1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("degrades safely when the inspector errors", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-tier2-error-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const callsRef = yield* Ref.make(0);
      const resultRef = yield* Ref.make<BotSemanticInspector.BotSemanticInspectionResult>({
        status: "error",
        confidence: "low",
        summary: null,
        suggestedAction: "continue",
      });
      const fixture = makeTier2Fixture({
        baseDir,
        semanticInspection: true,
        inspectorLayer: makeTier2InspectorLayer({ callsRef, resultRef }),
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        const snapshot = yield* watchdog.getSnapshot();
        const target = snapshot.targets.find((entry) => entry.threadId === fixture.threadId);
        assert.equal(target?.tier2Status, "error");
        assert.equal(yield* Ref.get(callsRef), 1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("escalates a stagnant lane to the router instead of nudging the lane itself", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-tier2-lane-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const targetThreadId = ThreadId.make("thread:tier2-lane-target");
      const callsRef = yield* Ref.make(0);
      const resultRef = yield* Ref.make<BotSemanticInspector.BotSemanticInspectionResult>({
        status: "stagnant",
        confidence: "high",
        summary: "lane is repeating itself",
        suggestedAction: "nudge_lane",
      });
      const dispatchesRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
      >([]);
      const escalationsRef = yield* Ref.make<
        ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
      >([]);
      const laneServiceLayer = makeLaneMock({
        bypassRef: yield* Ref.make(0),
        dispatchesRef,
        escalationsRef,
        resolvedRef: yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
        >([]),
        botThreadId: ThreadId.make("bot:router"),
      });
      const fixture = makeTier2Fixture({
        baseDir,
        semanticInspection: true,
        inspectorLayer: makeTier2InspectorLayer({ callsRef, resultRef }),
        laneServiceLayer,
        laneTargetThreadId: targetThreadId,
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        assert.equal(yield* Ref.get(callsRef), 1);
        // The stalled lane must not receive another nudge of its own.
        assert.equal((yield* Ref.get(dispatchesRef)).length, 0);
        const escalations = yield* Ref.get(escalationsRef);
        assert.isTrue(
          escalations.some(
            (entry) =>
              entry.kind === "watchdog_confirmation" && entry.targetThreadId === targetThreadId,
          ),
        );
        const snapshot = yield* watchdog.getSnapshot();
        const lane = snapshot.targets.find((entry) => entry.threadId === fixture.threadId);
        assert.equal(lane?.tier2Status, "stagnant");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips the records query while the run is younger than ten minutes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-tier2-cheap-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const callsRef = yield* Ref.make(0);
      const resultRef = yield* Ref.make<BotSemanticInspector.BotSemanticInspectionResult>({
        status: "stagnant",
        confidence: "high",
        summary: "stuck",
        suggestedAction: "nudge_lane",
      });
      const recordsReadCounts = new Map<ThreadId, number>();
      const fixture = makeTier2Fixture({
        baseDir,
        semanticInspection: true,
        inspectorLayer: makeTier2InspectorLayer({ callsRef, resultRef }),
        recentRunStart: true,
        recordsReadCounts,
      });
      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        yield* watchdog.probeOnce();
        assert.equal(recordsReadCounts.get(fixture.threadId) ?? 0, 0);
        assert.equal(yield* Ref.get(callsRef), 0);
        const snapshot = yield* watchdog.getSnapshot();
        const target = snapshot.targets.find((entry) => entry.threadId === fixture.threadId);
        assert.equal(target?.tier2Status, "healthy");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("supervision lane MCP permissions", () => {
  it.effect("lets a supervision lane call bot-only tools but not regular coding threads", () =>
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("bot:router");
      const laneThreadId = botLaneThreadIdFor(ThreadId.make("thread:target"));
      const base: McpInvocationScope = {
        environmentId: ENV_ID,
        capabilities: new Set(),
        issuedAt: 0,
        requestNamespace: "lane-permission-test",
        thread: {
          threadId: laneThreadId,
          providerSessionId: "sess:lane",
          providerInstanceId: CODEX_INSTANCE_ID,
        },
        client: undefined,
        botThreadId,
      };
      const allowed = yield* Effect.sync(() => McpInvocationContext.botCallersOnly()).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, base),
      );
      assert.isTrue(allowed);
      const coding: McpInvocationScope = {
        ...base,
        thread: {
          threadId: ThreadId.make("thread:coding"),
          providerSessionId: "sess:coding",
          providerInstanceId: CODEX_INSTANCE_ID,
        },
      };
      const denied = yield* Effect.sync(() => McpInvocationContext.botCallersOnly()).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, coding),
      );
      assert.isFalse(denied);
      const laneOnly = yield* Effect.sync(() => McpInvocationContext.botLaneCallersOnly()).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, base),
      );
      assert.isTrue(laneOnly);
      const router: McpInvocationScope = {
        ...base,
        thread: {
          threadId: botThreadId,
          providerSessionId: "sess:bot",
          providerInstanceId: CODEX_INSTANCE_ID,
        },
      };
      const routerDenied = yield* Effect.sync(() => McpInvocationContext.botLaneCallersOnly()).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, router),
      );
      assert.isFalse(routerDenied);
      const codingLaneDenied = yield* Effect.sync(() =>
        McpInvocationContext.botLaneCallersOnly(),
      ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, coding));
      assert.isFalse(codingLaneDenied);
      const externalScope: McpInvocationScope = {
        ...base,
        thread: undefined,
        botThreadId: undefined,
      };
      assert.isFalse(
        yield* Effect.sync(() => McpInvocationContext.botLaneCallersOnly()).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, externalScope),
        ),
      );
      const codingWithoutBot: McpInvocationScope = { ...coding, botThreadId: undefined };
      assert.isFalse(
        yield* Effect.sync(() => McpInvocationContext.botLaneCallersOnly()).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, codingWithoutBot),
        ),
      );
      assert.isTrue(isBotLaneThreadId(laneThreadId));
      assert.equal(botLaneTargetThreadId(laneThreadId), ThreadId.make("thread:target"));
      assert.isNull(botLaneTargetThreadId(ThreadId.make("thread:plain")));
    }),
  );

  it.effect("exposes t3_bot_lane_escalate only to supervision lanes and forwards the input", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-lane-escalate-mcp-",
      });
      const botThreadId = ThreadId.make("bot:router-mcp-escalate");
      const targetThreadId = ThreadId.make("thread:target-mcp-escalate");
      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      const codingThreadId = ThreadId.make("thread:coding-mcp-escalate");
      const projectId = ProjectId.make("project:mcp-escalate");
      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [
          laneThreadId,
          makeThreadShell({
            id: laneThreadId,
            projectId,
            title: "Lane: Target",
            status: "running",
            activeRunId: RunId.make("run:lane-mcp-escalate"),
          }),
        ],
        [botThreadId, makeThreadShell({ id: botThreadId, projectId, title: "Router" })],
      ]);
      const escalations: Array<BotSupervisionLaneService.BotLaneEscalateInput> = [];
      const laneLayer = Layer.succeed(
        BotSupervisionLaneService.BotSupervisionLaneService,
        BotSupervisionLaneService.BotSupervisionLaneService.of({
          escalateFromLane: (input: BotSupervisionLaneService.BotLaneEscalateInput) =>
            Effect.sync(() => {
              escalations.push(input);
              return {
                escalated: true,
                reason: "escalated" as const,
                targetThreadId,
                message: "Reported",
              };
            }),
          syncLaneModels: () => Effect.void,
          notifyOverviewChanged: () => Effect.void,
        } as never),
      );
      const layer = McpHttpServer.layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(
          ServerSettings.layerTest({
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          }),
        ),
        Layer.provide(
          Layer.succeed(
            ThreadManagementService.ThreadManagementService,
            ThreadManagementService.ThreadManagementService.of({
              getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
            } as never),
          ),
        ),
        Layer.provide(
          Layer.succeed(ThreadSearch.ThreadSearch, ThreadSearch.ThreadSearch.of({} as never)),
        ),
        Layer.provide(
          Layer.succeed(
            ScheduledTaskService.ScheduledTaskService,
            ScheduledTaskService.ScheduledTaskService.of({} as never),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            PeerForwarding.PeerForwarding,
            PeerForwarding.PeerForwarding.of({} as never),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            PeerLinkRequests.PeerLinkRequests,
            PeerLinkRequests.PeerLinkRequests.of({} as never),
          ),
        ),
        Layer.provide(Layer.succeed(PeerLinks.PeerLinks, PeerLinks.PeerLinks.of({} as never))),
        Layer.provide(
          Layer.succeed(
            ProviderRegistry.ProviderRegistry,
            ProviderRegistry.ProviderRegistry.of({ getProviders: Effect.succeed([]) } as never),
          ),
        ),
        Layer.provide(
          Layer.succeed(WorkItems.WorkItemService, WorkItems.WorkItemService.of({} as never)),
        ),
        Layer.provide(laneLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const mcpClient = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "bot-test", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "bot-test", version: "1" },
        },
        getClient: Effect.die("unused"),
      });
      const makeScope = (threadId: ThreadId): McpInvocationScope => ({
        environmentId: ENV_ID,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        requestNamespace: `lane-escalate-mcp-${threadId}`,
        thread: {
          threadId,
          providerSessionId: `sess:${threadId}`,
          providerInstanceId: CODEX_INSTANCE_ID,
        },
        client: undefined,
        botThreadId,
      });
      const callTool = (args: Record<string, unknown>, scope: McpInvocationScope) =>
        Effect.result(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const result = yield* server.callTool({
              name: "t3_bot_lane_escalate",
              arguments: args,
            });
            return {
              result,
              text: result.content[0]?.type === "text" ? result.content[0].text : "",
            };
          }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
        ).pipe(Effect.map((outcome) => ({ outcome, denied: outcome._tag === "Failure" })));

      yield* Effect.gen(function* () {
        const success = yield* callTool(
          {
            kind: "milestone_ready",
            summary: "CI is green",
            detail: "All checks passed",
            sourceRunId: "run:1",
          },
          makeScope(laneThreadId),
        );
        assert.isTrue(success.denied === false);
        if (success.outcome._tag === "Success") {
          assert.notEqual(
            success.outcome.success.result.isError,
            true,
            success.outcome.success.text,
          );
          const parsed = JSON.parse(success.outcome.success.text) as {
            readonly escalated: boolean;
            readonly reason: string;
          };
          assert.isTrue(parsed.escalated);
          assert.equal(parsed.reason, "escalated");
        }
        assert.lengthOf(escalations, 1);
        assert.equal(escalations[0]?.laneThreadId, laneThreadId);
        assert.equal(escalations[0]?.kind, "milestone_ready");
        assert.equal(escalations[0]?.summary, "CI is green");
        assert.equal(escalations[0]?.detail, "All checks passed");
        assert.equal(escalations[0]?.sourceRunId, RunId.make("run:1"));

        for (const scope of [makeScope(botThreadId), makeScope(codingThreadId)]) {
          const refused = yield* callTool(
            {
              kind: "blocker",
              summary: "Should not pass",
            },
            scope,
          );
          assert.isTrue(refused.denied, `expected ${String(scope.thread?.threadId)} to be denied`);
        }
        assert.lengthOf(escalations, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Bot production layer wiring", () => {
  it.effect("shares one semantic inspector and lane service with the watchdog", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-prod-layer-" });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router");
      const failingThreadId = ThreadId.make("thread:failing");
      const stagnantThreadId = ThreadId.make("thread:stagnant");
      const projectId = ProjectId.make("project:app");
      const old = DateTime.makeUnsafe("2026-08-19T23:30:00.000Z");
      const botShell = makeThreadShell({
        id: botThreadId,
        projectId,
        title: "Router",
        worktreePath: `${baseDir}/scratch/bot`,
      });
      const failingShell = makeThreadShell({
        id: failingThreadId,
        projectId,
        title: "Failing",
        status: "failed",
        lastError: "boom",
        latestRunId: RunId.make("run:failing"),
      });
      const stagnantShell = makeThreadShell({
        id: stagnantThreadId,
        projectId,
        title: "Stagnant",
        status: "running",
        updatedAt: WATCHDOG_NOW,
        activityRunStartedAt: old,
        latestRunStartedAt: old,
        latestRunId: RunId.make("run:stagnant"),
      });
      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [botThreadId, botShell],
        [failingThreadId, failingShell],
        [stagnantThreadId, stagnantShell],
      ]);
      const recordsByThread = new Map<ThreadId, WatchdogThreadRecords>([
        [failingThreadId, makeWatchdogRecords(failingShell)],
        [stagnantThreadId, makeWatchdogRecords(stagnantShell)],
      ]);
      const baseDeps = Layer.mergeAll(
        ServerConfig.ServerConfig.layerTest(baseDir, baseDir),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          scratchRoot: Effect.succeedSome(`${baseDir}/scratch`),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: [...shells.values()],
              archivedThreads: [],
            }),
          getThreadRecords: (threadId) =>
            Effect.succeed((recordsByThread.get(threadId) ?? null) as never),
          getThread: (threadId) => Effect.succeed(shells.get(threadId) as never),
          getMessagesById: () => Effect.succeed(new Map()),
        }),
        ServerSettings.layerTest({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botWatchdogSemanticInspection: true,
        } as never),
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.empty,
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({ shouldRunHostWork: Effect.succeed(false) }),
        Layer.mock(BotService.BotService)({
          ensure: () =>
            Effect.succeed({
              projectId,
              threadId: botThreadId,
              created: false,
            }),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (launchInput) =>
            Effect.sync(() => {
              const threadId = launchInput.threadId ?? ThreadId.make("launched:unexpected");
              shells.set(
                threadId,
                makeThreadShell({
                  id: threadId,
                  projectId: launchInput.projectId,
                  title: launchInput.title,
                }),
              );
              return { threadId, projection: {}, resumed: false } as never;
            }),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
          sendToThread: () =>
            Effect.succeed({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {},
              run: {},
              turnItem: null,
              delivery: "queued",
            } as never),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([makeProvider()]),
        }),
        Layer.mock(TextGenerators.TextGenerators)({
          runner: () => Effect.undefined,
        }),
        NodeCrypto.layer,
      );

      // Mirrors server.ts: the inspector and lane service are provided *under* the watchdog and
      // re-exported with provideMerge, so the watchdog sees the same instances everyone else does.
      const layerBotLaneServices = Layer.mergeAll(
        BotSemanticInspector.layer,
        BotSupervisionLaneService.layer,
      ).pipe(
        Layer.provideMerge(BotLaneStateStore.layer),
        Layer.provideMerge(
          Layer.mock(BotService.BotService)({
            ensure: () =>
              Effect.succeed({
                projectId,
                threadId: botThreadId,
                created: false,
              }),
          }),
        ),
      );
      const layerBotWatchdogServices = BotWatchdogService.layer.pipe(
        Layer.provideMerge(layerBotLaneServices),
      );
      const layer = layerBotWatchdogServices.pipe(Layer.provide(baseDeps));

      yield* Effect.gen(function* () {
        const watchdog = yield* BotWatchdogService.BotWatchdogService;
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;

        // A repeated failure opens the circuit through the watchdog's *own* lane service.
        for (const runId of [
          RunId.make("run:failing-1"),
          RunId.make("run:failing-2"),
          RunId.make("run:failing-3"),
        ]) {
          yield* watchdog.handleThreadMilestone(
            makeSettledMilestone({
              threadId: failingThreadId,
              projectId,
              runId,
              outcome: "failed",
            }),
          );
        }
        const overview = yield* lane.getRouterOverview();
        assert.isTrue(
          overview.inboxItems.some(
            (item) =>
              item.kind === "watchdog_circuit_open" && item.targetThreadId === failingThreadId,
          ),
        );

        // The watchdog's semantic inspector is present: no text generator is unavailable, not
        // `Option.none()` (which would surface as an `error` status).
        yield* watchdog.probeOnce();
        const snapshot = yield* watchdog.getSnapshot();
        const stagnant = snapshot.targets.find((target) => target.threadId === stagnantThreadId);
        assert.equal(stagnant?.tier2Status, "idle");
        assert.include(stagnant?.tier2Summary ?? "", "No enabled text generator");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Bot delivery blockers and zero-form Todos", () => {
  it.effect("derives blockers live from persisted tasks and hides them once resolved", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-delivery-" });
      const botThreadId = ThreadId.make("bot:delivery");
      const projectId = ProjectId.make("project:app");
      const targetThreadId = ThreadId.make("thread:delivery");
      const shells = [
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Router",
          worktreePath: `${baseDir}/scratch/bot`,
          activeRunId: RunId.make("run:bot"),
        }),
        makeThreadShell({
          id: targetThreadId,
          projectId,
          title: "Ship",
          status: "running",
          activeRunId: RunId.make("run:target"),
        }),
      ];
      const settings: ServerSettingsType = {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
        meituanIntegrationEnabled: true,
        meituanRequirementsEnabled: false,
      };
      const meituanBase = makeDeliveryWorkItem({
        threadId: targetThreadId,
        confirmed: true,
        merged: true,
        provider: "meituan",
      });
      const meituanBlockerItem: WorkItem = {
        ...meituanBase,
        delivery: {
          ...meituanBase.delivery!,
          scope: {
            ...meituanBase.delivery!.scope,
            changedServices: [{ appkey: "acme.api", target: "prod", revision: DELIVERY_PR_URL }],
          },
        },
      };
      let items: ReadonlyArray<WorkItem> = [
        makeDeliveryWorkItem({ threadId: targetThreadId }),
        meituanBlockerItem,
      ];
      const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });
      const layer = fixture.layer.pipe(
        Layer.provide(
          Layer.mock(WorkItems.WorkItemService)({
            listActiveFull: () => Effect.succeed(items),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const first = yield* lane.getRouterOverview();
        const firstBlockers = first.inboxItems.filter((item) => item.kind === "delivery_attention");
        assert.equal(firstBlockers.length, 2);
        const githubBlocker = firstBlockers.find((item) => item.delivery?.provider === "github");
        const meituanBlocker = firstBlockers.find((item) => item.delivery?.provider === "meituan");
        assert.equal(githubBlocker?.delivery?.reason, "needs_confirmation");
        assert.equal(githubBlocker?.targetThreadId, targetThreadId);
        assert.equal(githubBlocker?.delivery?.changedServices, 0);
        assert.equal(githubBlocker?.laneThreadId, botLaneThreadIdFor(targetThreadId));
        assert.equal(meituanBlocker?.delivery?.reason, "awaiting_plan");
        assert.equal(meituanBlocker?.delivery?.canCreateMcm, false);
        assert.equal(meituanBlocker?.delivery?.canSkipRelease, false);

        items = [
          makeDeliveryWorkItem({
            threadId: targetThreadId,
            confirmed: true,
            merged: true,
            synced: true,
          }),
        ];
        const second = yield* lane.getRouterOverview();
        assert.equal(
          second.inboxItems.filter((item) => item.kind === "delivery_attention").length,
          0,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "exposes bounded delivery previews, exact service release matches, and anomaly-first errors",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-delivery-fields-",
        });
        const botThreadId = ThreadId.make("bot:delivery-fields");
        const projectId = ProjectId.make("project:app");
        const targetThreadId = ThreadId.make("thread:delivery-fields");
        const shells = [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
            activeRunId: RunId.make("run:bot"),
          }),
          makeThreadShell({
            id: targetThreadId,
            projectId,
            title: "Ship",
            status: "running",
            activeRunId: RunId.make("run:target"),
          }),
        ];
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          meituanIntegrationEnabled: true,
          meituanRequirementsEnabled: true,
        };
        const prs = Array.from(
          { length: 8 },
          (_, index) => `https://github.com/acme/app/pull/${index + 1}`,
        );
        const services = Array.from({ length: 8 }, (_, index) => ({
          appkey: `acme.app${index}`,
          target: index === 0 ? "prod" : "staging",
          revision: `rev-${index}`,
        }));
        const base = makeDeliveryWorkItem({
          id: "delivery-fields-1",
          threadId: targetThreadId,
          provider: "meituan",
        });
        const anomalyItem: WorkItem = {
          ...base,
          delivery: {
            ...base.delivery!,
            syncError: "Sync error loses to anomaly",
            scope: {
              revision: 1,
              confirmedRevision: null,
              requiredPullRequests: prs,
              changedServices: services,
            },
            evidence: {
              pullRequests: prs.map((url, index) => ({ url, merged: index === 0 })),
              releases: [
                {
                  planId: "plan-1",
                  appkey: "acme.app0",
                  target: "prod",
                  revision: "rev-0",
                  completed: true,
                },
                {
                  planId: "plan-1",
                  appkey: "acme.app1",
                  target: "prod",
                  revision: "rev-1",
                  completed: true,
                },
                {
                  planId: "plan-1",
                  appkey: "acme.app2",
                  target: "staging",
                  revision: "rev-2",
                  completed: false,
                },
              ],
              planIds: ["plan-1"],
              anomaly: "Anomaly wins over sync error",
            },
          },
        } as unknown as WorkItem;
        const syncErrorBase = makeDeliveryWorkItem({
          id: "delivery-fields-2",
          threadId: targetThreadId,
          provider: "meituan",
        });
        const syncErrorItem: WorkItem = {
          ...syncErrorBase,
          title: "Ship with sync error",
          delivery: {
            ...syncErrorBase.delivery!,
            syncError: "Sync failed from provider",
            scope: {
              revision: 1,
              confirmedRevision: null,
              requiredPullRequests: [prs[0]!],
              changedServices: [],
            },
            evidence: {
              pullRequests: [{ url: prs[0]!, merged: false }],
              releases: [],
              planIds: [],
              anomaly: null,
            },
          },
        } as unknown as WorkItem;
        const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });
        const layer = fixture.layer.pipe(
          Layer.provide(
            Layer.mock(WorkItems.WorkItemService)({
              listActiveFull: () => Effect.succeed([anomalyItem, syncErrorItem]),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const overview = yield* lane.getRouterOverview();
          const cards = overview.inboxItems.filter((item) => item.kind === "delivery_attention");
          assert.equal(cards.length, 2);
          const anomalyCard = cards.find(
            (item) => item.delivery?.issueId === "123" && item.targetTitle === "Ship the app",
          );
          assert.equal(anomalyCard?.delivery?.reason, "delivery_exception");
          assert.equal(anomalyCard?.delivery?.requiredPullRequests, 8);
          assert.equal(anomalyCard?.delivery?.mergedPullRequests, 1);
          assert.equal(anomalyCard?.delivery?.changedServices, 8);
          assert.equal(anomalyCard?.delivery?.releasedServices, 1);
          assert.equal(anomalyCard?.delivery?.pullRequests?.length, 6);
          assert.deepEqual(anomalyCard?.delivery?.pullRequests?.[0], {
            url: prs[0],
            merged: true,
          });
          assert.equal(anomalyCard?.delivery?.pullRequests?.[1]?.merged, false);
          assert.equal(anomalyCard?.delivery?.services?.length, 6);
          assert.deepEqual(anomalyCard?.delivery?.services?.[0], {
            appkey: "acme.app0",
            target: "prod",
            released: true,
          });
          assert.deepEqual(anomalyCard?.delivery?.services?.[1], {
            appkey: "acme.app1",
            target: "staging",
            released: false,
          });
          assert.deepEqual(anomalyCard?.delivery?.services?.[2], {
            appkey: "acme.app2",
            target: "staging",
            released: false,
          });
          assert.equal(anomalyCard?.delivery?.errorDetail, "Anomaly wins over sync error");

          const syncErrorCard = cards.find((item) => item.targetTitle === "Ship with sync error");
          assert.equal(syncErrorCard?.delivery?.reason, "sync_error");
          assert.equal(syncErrorCard?.delivery?.errorDetail, "Sync failed from provider");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("creates, starts, archives, and unarchives a zero-form Todo through the Bot tool", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-todo-" });
      const botThreadId = ThreadId.make("bot:todo");
      const botProjectId = ProjectId.make("project:bot");
      const codeProjectId = ProjectId.make("project:app");
      const launchedThreadId = ThreadId.make("thread:todo-launched");
      const codingThreadId = ThreadId.make("thread:todo-coding");
      const botShell = makeThreadShell({
        id: botThreadId,
        projectId: botProjectId,
        title: "Router",
        worktreePath: `${baseDir}/scratch/bot`,
        activeRunId: RunId.make("run:bot"),
      });
      const codingShell = makeThreadShell({
        id: codingThreadId,
        projectId: codeProjectId,
        title: "Coding",
        activeRunId: RunId.make("run:coding"),
      });
      const store = new Map<string, WorkItem>();
      let sequence = 0;
      const workItems = Layer.mock(WorkItems.WorkItemService)({
        mutate: (input) =>
          Effect.sync(() => {
            if (input.type !== "create") throw new Error("unexpected mutation");
            sequence += 1;
            const item = makeTodoWorkItem({
              id: `todo-${sequence}`,
              projectId: input.projectId as never,
              title: input.title,
            });
            store.set(item.id, item);
            return { item };
          }) as never,
        get: (id) =>
          store.has(id) ? Effect.succeed(store.get(id)!) : Effect.die(new Error(`missing ${id}`)),
        listActiveFull: () => Effect.succeed([...store.values()].filter((item) => !item.archived)),
        listTodos: (input) =>
          Effect.succeed(
            [...store.values()]
              .filter(
                (item) =>
                  !item.archived &&
                  item.delivery === undefined &&
                  (input.projectId === undefined || item.projectId === input.projectId) &&
                  (input.includeDone === true || item.status !== "done"),
              )
              .slice(0, input.limit ?? 100),
          ),
        attachTodoThread: (input) =>
          Effect.sync(() => {
            const current = store.get(input.id)!;
            const next = {
              ...current,
              projectId: input.projectId,
              status: "in_progress" as const,
              sources: [...current.sources, { threadId: input.threadId, title: input.title }],
              version: current.version + 1,
            };
            store.set(input.id, next);
            return next;
          }),
        archiveTodo: (input) =>
          Effect.sync(() => {
            const current = store.get(input.id)!;
            const next = { ...current, archived: input.archived };
            store.set(input.id, next);
            return next;
          }),
      });
      const layer = McpHttpServer.layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(ServerConfig.ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(
          ServerSettings.layerTest({
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(
                id === botThreadId ? botShell : id === codingThreadId ? codingShell : null,
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Effect.succeed({
                threadId: launchedThreadId,
                projection: {},
                resumed: false,
              } as never),
          }),
        ),
        Layer.provide(workItems),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provide(NodeCrypto.layer),
      );
      const scope: McpInvocationScope = {
        environmentId: ENV_ID,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        requestNamespace: "bot-todo-test",
        thread: {
          threadId: botThreadId,
          providerSessionId: "sess:bot",
          providerInstanceId: CODEX_INSTANCE_ID,
        },
        client: undefined,
        botThreadId,
      };
      const mcpClient = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "bot-test", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "bot-test", version: "1" },
        },
        getClient: Effect.die("unused"),
      });
      const callTool = (
        name: string,
        args: Record<string, unknown>,
        callScope: McpInvocationScope = scope,
      ) =>
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const result = yield* server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, callScope),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );
          return { result, text: result.content[0]?.type === "text" ? result.content[0].text : "" };
        }).pipe(Effect.provide(layer));
      const call = (args: Record<string, unknown>) => callTool("t3_bot_todo", args);
      // A hidden tool fails the Effect; a handler-level refusal is an error result.
      const denial = (name: string, args: Record<string, unknown>, callScope: McpInvocationScope) =>
        Effect.result(callTool(name, args, callScope)).pipe(
          Effect.map((outcome) =>
            outcome._tag === "Success"
              ? { denied: outcome.success.result.isError === true, text: outcome.success.text }
              : {
                  denied: true,
                  text:
                    typeof (outcome.failure as { message?: unknown } | null)?.message === "string"
                      ? String((outcome.failure as { message: string }).message)
                      : "",
                },
          ),
        );

      const created = yield* call({ action: "create", title: "Write docs" });
      assert.notEqual(created.result.isError, true, created.text);
      const createdItem = (JSON.parse(created.text) as { item: WorkItem }).item;
      assert.equal(createdItem.projectId, botProjectId);

      const listed = yield* call({ action: "list" });
      assert.equal((JSON.parse(listed.text) as { items: ReadonlyArray<WorkItem> }).items.length, 1);

      const started = yield* call({
        action: "start",
        id: createdItem.id,
        projectId: codeProjectId,
        prompt: "Implement it",
      });
      assert.notEqual(started.result.isError, true, started.text);
      const startedPayload = JSON.parse(started.text) as {
        item: WorkItem;
        threadId: string;
        link: string;
      };
      assert.equal(startedPayload.threadId, launchedThreadId);
      assert.equal(startedPayload.item.projectId, codeProjectId);
      assert.equal(startedPayload.item.status, "in_progress");
      assert.match(startedPayload.link, /t3-thread:\/\//u);

      const refused = yield* call({
        action: "start",
        id: createdItem.id,
        projectId: botProjectId,
      });
      assert.equal(refused.result.isError, true);
      assert.match(refused.text, /coordination project/u);

      const archived = yield* call({ action: "archive", id: createdItem.id });
      assert.notEqual(archived.result.isError, true, archived.text);
      assert.equal((JSON.parse(archived.text) as { item: WorkItem }).item.archived, true);
      const empty = yield* call({ action: "list" });
      assert.equal((JSON.parse(empty.text) as { items: ReadonlyArray<WorkItem> }).items.length, 0);

      const unarchived = yield* call({ action: "unarchive", id: createdItem.id });
      assert.equal((JSON.parse(unarchived.text) as { item: WorkItem }).item.archived, false);

      // A normal coding thread may not use the Bot's tools. When the Bot thread is known,
      // EnabledWhen hides the tools even from a direct tools/call.
      const codingScope: McpInvocationScope = {
        ...scope,
        requestNamespace: "bot-todo-coding",
        thread: {
          threadId: codingThreadId,
          providerSessionId: "sess:coding",
          providerInstanceId: CODEX_INSTANCE_ID,
        },
      };
      for (const denied of [
        yield* denial("t3_bot_todo", { action: "list" }, codingScope),
        yield* denial("t3_bot_todo", { action: "create", title: "Sneak" }, codingScope),
        yield* denial("t3_bot_todo", { action: "start", id: createdItem.id }, codingScope),
        yield* denial(
          "t3_bot_propose_issue",
          { projectId: codeProjectId, title: "Sneak" },
          codingScope,
        ),
      ]) {
        assert.isTrue(denied.denied, denied.text);
      }

      // Without a Bot thread id the tool is offered, so the handler itself must refuse it.
      // This is the guard the list branch used to miss.
      const noBotScope: McpInvocationScope = {
        ...codingScope,
        requestNamespace: "bot-todo-no-bot",
        botThreadId: undefined,
      };
      for (const denied of [
        yield* denial("t3_bot_todo", { action: "list" }, noBotScope),
        yield* denial("t3_bot_todo", { action: "create", title: "Sneak" }, noBotScope),
        yield* denial("t3_bot_todo", { action: "start", id: createdItem.id }, noBotScope),
        yield* denial(
          "t3_bot_propose_issue",
          { projectId: codeProjectId, title: "Sneak" },
          noBotScope,
        ),
      ]) {
        assert.isTrue(denied.denied, denied.text);
        assert.match(denied.text, /Only the Bot or its supervision lanes/u);
      }

      // With the Bot off, the tools are refused too.
      const offScope: McpInvocationScope = { ...scope, botThreadId: null };
      for (const denied of [
        yield* denial("t3_bot_todo", { action: "list" }, offScope),
        yield* denial("t3_bot_propose_issue", { projectId: botProjectId, title: "Off" }, offScope),
      ]) {
        assert.isTrue(denied.denied, denied.text);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("proposes an ONES issue without filing it and confirms it exactly once", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-propose-" });
      const botThreadId = ThreadId.make("bot:propose");
      const projectId = ProjectId.make("project:app");
      const targetThreadId = ThreadId.make("thread:propose");
      const shells = [
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Router",
          worktreePath: `${baseDir}/scratch/bot`,
          activeRunId: RunId.make("run:bot"),
        }),
        makeThreadShell({ id: targetThreadId, projectId, title: "Ship" }),
      ];
      const settings: ServerSettingsType = {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
      };
      const createCalls: Array<{ readonly title: string }> = [];
      const createdItem = makeDeliveryWorkItem({
        threadId: targetThreadId,
        provider: "meituan",
      });
      const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });
      const layer = fixture.layer.pipe(
        Layer.provide(
          Layer.mock(DeliveryAutomation.DeliveryAutomationService)({
            createIssueFromProposal: (input) =>
              Effect.sync(() => {
                createCalls.push({ title: input.title });
                return { item: createdItem, threadId: ThreadId.make("side-chat") };
              }) as never,
          }),
        ),
        Layer.provide(
          Layer.mock(RequirementIssues.IssueService)({
            sources: () =>
              Effect.succeed([
                {
                  projectId,
                  repository: "123",
                  sources: [{ provider: "meituan", scope: "123", host: "mep.example" }],
                  manual: true,
                },
              ]),
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeedSome({
                id: projectId,
                title: "Release Project",
              } as never),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const card = yield* lane.proposeIssueCreate({
          projectId,
          tracker: IssueTrackerKind.make("meituan"),
          title: "Create the release ticket",
        });
        assert.equal(card.kind, "issue_create_confirm");
        assert.isNull(card.targetThreadId);
        assert.equal(card.issueCreate?.projectTitle, "Release Project");
        assert.equal(createCalls.length, 0);

        const results = yield* Effect.all(
          [lane.confirmIssueCreate(card.id), lane.confirmIssueCreate(card.id)],
          { concurrency: "unbounded" },
        );
        assert.equal(createCalls.length, 1);
        assert.equal(results.filter((result) => result.ok).length, 1);
        const ok = results.find((result) => result.ok)!;
        assert.equal(ok.sideChatThreadId, ThreadId.make("side-chat"));
        assert.equal(ok.workItemId, createdItem.id);

        const again = yield* lane.confirmIssueCreate(card.id);
        assert.isFalse(again.ok);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("creates one external issue when a confirm and a direct execution race", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-race-" });
      const botThreadId = ThreadId.make("bot:race");
      const projectId = ProjectId.make("project:race");
      const shells = [
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Router",
          worktreePath: `${baseDir}/scratch/bot`,
          activeRunId: RunId.make("run:bot-race"),
        }),
      ];
      const settings: ServerSettingsType = {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
      };
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let createCalls = 0;
      const createdItem = makeDeliveryWorkItem({ threadId: botThreadId, provider: "meituan" });
      const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });
      const layer = fixture.layer.pipe(
        Layer.provide(
          Layer.mock(DeliveryAutomation.DeliveryAutomationService)({
            createIssueFromProposal: () =>
              Effect.gen(function* () {
                createCalls += 1;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(gate);
                return { item: createdItem, threadId: ThreadId.make("race-side-chat") };
              }) as never,
          }),
        ),
        Layer.provide(
          Layer.mock(RequirementIssues.IssueService)({
            sources: () =>
              Effect.succeed([
                {
                  projectId,
                  repository: "123",
                  sources: [{ provider: "meituan", scope: "123", host: "mep.example" }],
                  manual: true,
                },
              ]),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const payload = {
          projectId,
          tracker: IssueTrackerKind.make("meituan"),
          title: "Race the creation",
        } as const;
        const card = yield* lane.proposeIssueCreate(payload);
        const confirmFiber = yield* lane.confirmIssueCreate(card.id).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const direct = yield* lane.executeIssueCreateProposal(payload);
        assert.isFalse(direct.ok);
        assert.match(direct.message ?? "", /already being created/u);
        yield* Deferred.succeed(gate, undefined);
        const confirmed = yield* Fiber.join(confirmFiber);
        assert.isTrue(confirmed.ok);
        assert.equal(createCalls, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("releases the in-flight claim when creation is interrupted", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-interrupt-" });
      const botThreadId = ThreadId.make("bot:interrupt");
      const projectId = ProjectId.make("project:interrupt");
      const shells = [
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Router",
          worktreePath: `${baseDir}/scratch/bot`,
          activeRunId: RunId.make("run:bot-interrupt"),
        }),
      ];
      const settings: ServerSettingsType = {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
      };
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let createCalls = 0;
      const createdItem = makeDeliveryWorkItem({ threadId: botThreadId, provider: "meituan" });
      const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });
      const layer = fixture.layer.pipe(
        Layer.provide(
          Layer.mock(DeliveryAutomation.DeliveryAutomationService)({
            createIssueFromProposal: () =>
              Effect.gen(function* () {
                createCalls += 1;
                if (createCalls === 1) {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(gate);
                }
                return { item: createdItem, threadId: ThreadId.make("interrupt-side-chat") };
              }) as never,
          }),
        ),
        Layer.provide(
          Layer.mock(RequirementIssues.IssueService)({
            sources: () =>
              Effect.succeed([
                {
                  projectId,
                  repository: "123",
                  sources: [{ provider: "meituan", scope: "123", host: "mep.example" }],
                  manual: true,
                },
              ]),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const payload = {
          projectId,
          tracker: IssueTrackerKind.make("meituan"),
          title: "Interrupt the creation",
        } as const;
        const card = yield* lane.proposeIssueCreate(payload);
        const fiber = yield* lane.confirmIssueCreate(card.id).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        const retry = yield* lane.confirmIssueCreate(card.id);
        assert.isTrue(retry.ok);
        assert.equal(createCalls, 2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a created external issue successful when local linking fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-partial-" });
      const botThreadId = ThreadId.make("bot:partial");
      const projectId = ProjectId.make("project:partial");
      const shells = [
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Router",
          worktreePath: `${baseDir}/scratch/bot`,
          activeRunId: RunId.make("run:bot-partial"),
        }),
      ];
      const settings: ServerSettingsType = {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
      };
      let createCalls = 0;
      const item = {
        ...makeDeliveryWorkItem({ threadId: botThreadId, provider: "github" }),
        projectId,
      };
      const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });
      const layer = fixture.layer.pipe(
        Layer.provide(
          Layer.mock(TrackerIssues.IssueService)({
            projectScope: () =>
              Effect.succeed({
                projectId,
                tracker: IssueTrackerKind.make("github"),
                host: "github.com",
                scope: "acme/app",
              }),
            create: () => {
              createCalls += 1;
              return Effect.succeed({
                key: "acme/app#17",
                displayKey: "#17",
                url: "https://github.com/acme/app/issues/17",
              });
            },
          }),
        ),
        Layer.provide(
          Layer.mock(WorkItems.WorkItemService)({
            get: () => Effect.succeed(item),
            mutate: () =>
              Effect.fail(
                new WorkItemError({ code: "persistence", message: "Local write failed." }),
              ),
            listActiveFull: () => Effect.succeed([]),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const payload = {
          projectId,
          tracker: IssueTrackerKind.make("github"),
          title: "File the tracker issue",
          workItemId: WorkItemId.make("item"),
        } as const;
        const card = yield* lane.proposeIssueCreate(payload);
        const result = yield* lane.executeIssueCreateProposal(payload);
        assert.isTrue(result.ok);
        assert.equal(result.issueUrl, "https://github.com/acme/app/issues/17");
        assert.match(result.message ?? "", /linking it locally failed/u);
        assert.equal(createCalls, 1);
        const again = yield* lane.confirmIssueCreate(card.id);
        assert.isFalse(again.ok);
        assert.match(again.message ?? "", /no longer pending/u);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to link a created external issue to a task in another project", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-cross-link-" });
      const botThreadId = ThreadId.make("bot:cross-link");
      const projectId = ProjectId.make("project:cross-link");
      const shells = [
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Router",
          worktreePath: `${baseDir}/scratch/bot`,
          activeRunId: RunId.make("run:bot-cross-link"),
        }),
      ];
      const settings: ServerSettingsType = {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
      };
      let createCalls = 0;
      let mutateCalls = 0;
      // The task belongs to another project; the created issue must not be linked to it.
      const item = makeDeliveryWorkItem({ threadId: botThreadId, provider: "github" });
      const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });
      const layer = fixture.layer.pipe(
        Layer.provide(
          Layer.mock(TrackerIssues.IssueService)({
            projectScope: () =>
              Effect.succeed({
                projectId,
                tracker: IssueTrackerKind.make("github"),
                host: "github.com",
                scope: "acme/app",
              }),
            create: () => {
              createCalls += 1;
              return Effect.succeed({
                key: "acme/app#17",
                displayKey: "#17",
                url: "https://github.com/acme/app/issues/17",
              });
            },
          }),
        ),
        Layer.provide(
          Layer.mock(WorkItems.WorkItemService)({
            get: () => Effect.succeed(item),
            mutate: () =>
              Effect.sync(() => {
                mutateCalls += 1;
                return { item } as never;
              }),
            listActiveFull: () => Effect.succeed([]),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const payload = {
          projectId,
          tracker: IssueTrackerKind.make("github"),
          title: "File the tracker issue",
          workItemId: WorkItemId.make("item"),
        } as const;
        const card = yield* lane.proposeIssueCreate(payload);
        const result = yield* lane.executeIssueCreateProposal(payload);
        assert.isTrue(result.ok);
        assert.equal(result.issueUrl, "https://github.com/acme/app/issues/17");
        assert.isNull(result.workItemId);
        assert.match(result.message ?? "", /another project/u);
        assert.match(result.message ?? "", /linking it locally failed/u);
        assert.equal(mutateCalls, 0);
        assert.equal(createCalls, 1);
        const again = yield* lane.confirmIssueCreate(card.id);
        assert.isFalse(again.ok);
        assert.match(again.message ?? "", /no longer pending/u);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves the card before best-effort linking so an interrupted confirm cannot duplicate",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-link-interrupt-",
        });
        const botThreadId = ThreadId.make("bot:link-interrupt");
        const projectId = ProjectId.make("project:link-interrupt");
        const shells = [
          makeThreadShell({
            id: botThreadId,
            projectId,
            title: "Router",
            worktreePath: `${baseDir}/scratch/bot`,
            activeRunId: RunId.make("run:bot-link-interrupt"),
          }),
        ];
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        let createCalls = 0;
        const item = {
          ...makeDeliveryWorkItem({ threadId: botThreadId, provider: "github" }),
          projectId,
        };
        const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });
        const layer = fixture.layer.pipe(
          Layer.provide(
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- doubles the GitHub tracker to gate one issue creation during the interrupted-link race.
            Layer.mock(TrackerIssues.IssueService)({
              projectScope: () =>
                Effect.succeed({
                  projectId,
                  tracker: IssueTrackerKind.make("github"),
                  host: "github.com",
                  scope: "acme/app",
                }),
              create: () => {
                createCalls += 1;
                return Effect.succeed({
                  key: "acme/app#17",
                  displayKey: "#17",
                  url: "https://github.com/acme/app/issues/17",
                });
              },
            }),
          ),
          Layer.provide(
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- pauses the work-item link mutation on a Deferred to exercise the race.
            Layer.mock(WorkItems.WorkItemService)({
              get: () => Effect.succeed(item),
              mutate: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(gate);
                  return { item } as never;
                }),
              listActiveFull: () => Effect.succeed([]),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const payload = {
            projectId,
            tracker: IssueTrackerKind.make("github"),
            title: "File once",
            workItemId: WorkItemId.make("item"),
          } as const;
          const card = yield* lane.proposeIssueCreate(payload);
          const fiber = yield* lane.executeIssueCreateProposal(payload).pipe(Effect.forkChild);
          yield* Deferred.await(started);
          // Interrupt while the best-effort association is blocked. The card must already be resolved.
          const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(interrupting);
          assert.equal(createCalls, 1);
          const retry = yield* lane.confirmIssueCreate(card.id);
          assert.isFalse(retry.ok);
          assert.match(retry.message ?? "", /no longer pending/u);
          assert.equal(createCalls, 1);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refreshes a pending proposal's detail when it is proposed again", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-detail-" });
      const botThreadId = ThreadId.make("bot:detail");
      const projectId = ProjectId.make("project:detail");
      const shells = [
        makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Router",
          worktreePath: `${baseDir}/scratch/bot`,
          activeRunId: RunId.make("run:bot-detail"),
        }),
      ];
      const settings: ServerSettingsType = {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
      };
      const fixture = makeSupervisionLaneTestLayer({ baseDir, settings, shells });

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const first = yield* lane.proposeIssueCreate({
          projectId,
          tracker: IssueTrackerKind.make("meituan"),
          title: "Same proposal",
          body: "old body",
        });
        assert.equal(first.detail, "old body");
        const second = yield* lane.proposeIssueCreate({
          projectId,
          tracker: IssueTrackerKind.make("meituan"),
          title: "Same proposal",
          body: "new body",
        });
        assert.equal(second.id, first.id);
        assert.equal(second.detail, "new body");
        const cleared = yield* lane.proposeIssueCreate({
          projectId,
          tracker: IssueTrackerKind.make("meituan"),
          title: "Same proposal",
        });
        assert.equal(cleared.id, first.id);
        assert.isNull(cleared.detail);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

function makeFastLaneStoreLayer(baseDir: string) {
  const emptyRead = (threadId: ThreadId) => ({
    threadId,
    path: `${baseDir}/lanes/${String(threadId)}.md`,
    exists: false,
    content: null,
    updatedAt: null,
  });
  return Layer.succeed(
    BotLaneStateStore.BotLaneStateStore,
    BotLaneStateStore.BotLaneStateStore.of({
      lanePathFor: (threadId) => Effect.succeed(`${baseDir}/lanes/${String(threadId)}.md`),
      readLane: (threadId) => Effect.succeed(emptyRead(threadId)),
      syncLane: (syncInput) => Effect.succeed(emptyRead(syncInput.threadId)),
      flushBeforeCompaction: () => Effect.succeed(null),
      buildRecoveryAnchor: () => Effect.succeed(null),
    }),
  );
}

function makeSupervisionAppThreadPayload(
  shell: OrchestrationV2ThreadShell,
  patch?: {
    readonly archivedAt?: DateTime.Utc | null;
    readonly deletedAt?: DateTime.Utc | null;
    readonly settledAt?: DateTime.Utc | null;
    readonly settledOverride?: "active" | "settled" | null;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  },
): OrchestrationV2AppThread {
  return {
    id: shell.id,
    projectId: shell.projectId,
    title: TrimmedNonEmptyString.make(shell.title),
    providerInstanceId: shell.providerInstanceId,
    modelSelection: shell.modelSelection,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    branch: shell.branch,
    worktreePath: shell.worktreePath,
    activeProviderThreadId: shell.activeProviderThreadId,
    lineage: shell.lineage,
    forkedFrom: shell.forkedFrom,
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    createdAt: shell.createdAt,
    updatedAt: shell.updatedAt,
    archivedAt: patch?.archivedAt ?? shell.archivedAt,
    settledOverride: patch?.settledOverride ?? shell.settledOverride,
    settledAt: patch?.settledAt ?? shell.settledAt,
    deletedAt: patch?.deletedAt ?? shell.deletedAt,
    lastVisitedAt: null,
    autoSettleDisabledAt: shell.autoSettleDisabledAt,
    ...(patch?.pullRequests !== undefined
      ? { pullRequests: patch.pullRequests }
      : shell.pullRequests !== undefined
        ? { pullRequests: shell.pullRequests }
        : {}),
  } as OrchestrationV2AppThread;
}

function makeSupervisionRunEvent(input: {
  readonly type: "run.created" | "run.updated";
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly status: OrchestrationV2Run["status"];
  readonly userMessageId?: MessageId;
  readonly suffix: string;
  readonly requestedAt?: DateTime.Utc;
  readonly startedAt?: DateTime.Utc | null;
}): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`evt:${input.type}:${input.suffix}`),
    type: input.type,
    threadId: input.threadId,
    occurredAt: NOW_UTC,
    payload: {
      id: input.runId,
      threadId: input.threadId,
      ordinal: PositiveInt.make(1),
      providerInstanceId: CODEX_INSTANCE_ID,
      modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" },
      providerThreadId: null,
      userMessageId: input.userMessageId ?? MessageId.make(`msg:${input.suffix}`),
      rootNodeId: NodeId.make(`node:${input.suffix}`),
      activeAttemptId: RunAttemptId.make(`attempt:${input.suffix}`),
      status: input.status,
      requestedAt: input.requestedAt ?? NOW_UTC,
      startedAt: input.startedAt === undefined ? NOW_UTC : input.startedAt,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  } as OrchestrationV2DomainEvent;
}

describe("Bot inbox stale lifecycle and live titles", () => {
  it.effect(
    "clears supervision cards on thread.settled while keeping issue proposals, Bot self-health cards, and settled-target milestones inert",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-settled-event-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-settled-event");
        const workerThreadId = ThreadId.make("thread:worker-settled-event");
        const settledThreadId = ThreadId.make("thread:already-settled");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const workerShell = makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" });
        const settledShell = makeThreadShell({
          id: settledThreadId,
          projectId,
          title: "Settled",
          settledAt: NOW_UTC,
        });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell, settledShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const hub = yield* MilestoneHub.MilestoneHub;
          yield* reactor.start();
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Run settled",
            detail: "run:1",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready`,
          });
          yield* lane.recordEscalation({
            kind: "mention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Mentioned",
            dedupeKey: `${String(workerThreadId)}\0mention\0msg-1`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Blocked",
            dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:1`,
          });
          yield* lane.recordEscalation({
            kind: "approval",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Approval",
            requestId: RuntimeRequestId.make("req:settled"),
            dedupeKey: `${String(workerThreadId)}\0approval\0req:settled`,
          });
          yield* lane.proposeIssueCreate({
            projectId,
            tracker: IssueTrackerKind.make("github"),
            title: "Proposed issue title",
            sourceThreadId: workerThreadId,
          });
          yield* lane.recordEscalation({
            kind: "watchdog_circuit_open",
            targetThreadId: botThreadId,
            targetTitle: "Router",
            summary: "Bot self-heal reached the retry limit",
            detail: "bot_self_unhealthy",
            dedupeKey: `${String(botThreadId)}\0watchdog_circuit_open\0bot_self_unhealthy`,
          });

          yield* Queue.offer(harness.domainEvents, {
            id: EventId.make("evt:worker-settled"),
            type: "thread.settled",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(workerShell, {
              settledAt: NOW_UTC,
              settledOverride: "settled",
            }),
          } as OrchestrationV2DomainEvent);
          yield* TestClock.adjust(0);
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix CI",
              settledAt: NOW_UTC,
              settledOverride: "settled",
            }),
          );

          let overview = yield* lane.getRouterOverview();
          assert.deepEqual(overview.lanes, []);
          assert.deepEqual(overview.inboxItems.map((item) => item.kind).toSorted(), [
            "issue_create_confirm",
            "watchdog_circuit_open",
          ]);
          assert.equal(
            overview.inboxItems.find((item) => item.kind === "issue_create_confirm")?.targetTitle,
            "Proposed issue title",
          );

          // Milestones for an already settled target must not record cards or wake anyone.
          yield* hub.publish({
            id: MilestoneId.make("milestone:settled-pr-wake"),
            type: "pr.watch_wake",
            occurredAt: NOW_ISO,
            projectId,
            threadId: settledThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            pullRequests: [
              {
                host: TrimmedNonEmptyString.make("github.com"),
                repository: TrimmedNonEmptyString.make("acme/app"),
                number: PositiveInt.make(11),
              },
            ],
            outcome: "completed",
            summary: "CI passed",
            watchEnded: true,
          });
          yield* hub.publish({
            id: MilestoneId.make("milestone:settled-run"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: settledThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make("run:settled-target"),
            outcome: "completed",
          });
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 0);
          overview = yield* lane.getRouterOverview();
          assert.isFalse(
            overview.inboxItems.some((item) => item.targetThreadId === settledThreadId),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "clears PR milestone and lane attention cards on PR sync/link updates while preserving unrelated cards and multi-PR precision",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-pr-links-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-pr-links");
        const workerThreadId = ThreadId.make("thread:worker-pr-links");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const workerShell = makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();

          const seedCards = Effect.gen(function* () {
            yield* lane.recordEscalation({
              kind: "milestone_ready",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Run settled",
              detail: "run:1",
              dedupeKey: `${String(workerThreadId)}\0milestone_ready`,
            });
            yield* lane.recordEscalation({
              kind: "milestone_ready",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "PR #11 ready",
              detail: "acme/app#11",
              dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-11`,
            });
            yield* lane.recordEscalation({
              kind: "milestone_ready",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "PR #12 ready",
              detail: "acme/app#12",
              dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-12`,
            });
            yield* lane.recordEscalation({
              kind: "milestone_ready",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "PR pair ready",
              detail: "acme/app#11, acme/app#12",
              dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pair`,
            });
            yield* lane.recordEscalation({
              kind: "lane_attention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Lane blocked",
              detail: "run:1",
              dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:1`,
            });
            yield* lane.recordEscalation({
              kind: "mention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Mention one",
              dedupeKey: `${String(workerThreadId)}\0mention\0req:pr`,
            });
            yield* lane.recordEscalation({
              kind: "mention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Mention two",
              dedupeKey: `${String(workerThreadId)}\0mention\0req:q`,
            });
            yield* lane.recordEscalation({
              kind: "watchdog_circuit_open",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Circuit open",
              detail: "run:1",
              dedupeKey: `${String(workerThreadId)}\0watchdog_circuit_open\0run:1`,
            });
          });
          const remainingKinds = (items: ReadonlyArray<BotRouterInboxItem>) =>
            items.map((entry) => entry.summary).toSorted();
          const pushEvent = (event: OrchestrationV2DomainEvent) =>
            Queue.offer(harness.domainEvents, event).pipe(Effect.andThen(TestClock.adjust(0)));

          // Single merged PR: all milestone and lane attention cards clear, unrelated cards stay.
          yield* seedCards;
          yield* pushEvent({
            id: EventId.make("evt:synced-single-merged"),
            type: "thread.pull-request-synced",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(workerShell, {
              pullRequests: [makePullRequestLink(11, "merged")],
            }),
          } as OrchestrationV2DomainEvent);
          let overview = yield* lane.getRouterOverview();
          assert.deepEqual(remainingKinds(overview.inboxItems), [
            "Circuit open",
            "Mention one",
            "Mention two",
          ]);

          // Multi PR: one merged + one open clears only the merged PR's watch card.
          yield* seedCards;
          yield* pushEvent({
            id: EventId.make("evt:synced-multi"),
            type: "thread.pull-request-synced",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(workerShell, {
              pullRequests: [makePullRequestLink(11, "merged"), makePullRequestLink(12, "open")],
            }),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.deepEqual(
            overview.inboxItems
              .filter((item) => item.kind === "milestone_ready")
              .map((item) => item.detail)
              .toSorted(),
            ["acme/app#11, acme/app#12", "acme/app#12", "run:1"],
          );
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Lane blocked"));

          // A non-terminal link update must not clear anything.
          yield* pushEvent({
            id: EventId.make("evt:link-open"),
            type: "thread.pull-request-link-updated",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makePullRequestLink(12, "open"),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.equal(
            overview.inboxItems.filter((item) => item.kind === "milestone_ready").length,
            3,
          );
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Lane blocked"));

          // Once the remaining visible PR turns terminal, the rest clears too.
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix CI",
              pullRequests: [makePullRequestLink(11, "merged"), makePullRequestLink(12, "open")],
            }),
          );
          yield* pushEvent({
            id: EventId.make("evt:link-merged"),
            type: "thread.pull-request-link-updated",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makePullRequestLink(12, "merged"),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.deepEqual(remainingKinds(overview.inboxItems), [
            "Circuit open",
            "Mention one",
            "Mention two",
          ]);

          // A closed PR through a lane thread link update maps back to its target thread.
          yield* seedCards;
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix CI",
              pullRequests: [makePullRequestLink(13, "open")],
            }),
          );
          yield* pushEvent({
            id: EventId.make("evt:lane-link-closed"),
            type: "thread.pull-request-link-updated",
            threadId: botLaneThreadIdFor(workerThreadId),
            occurredAt: NOW_UTC,
            payload: makePullRequestLink(13, "closed"),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.deepEqual(remainingKinds(overview.inboxItems), [
            "Circuit open",
            "Mention one",
            "Mention two",
          ]);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps lane blockers reported after PR close across repeated terminal syncs and clears them on a fresh transition",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-pr-repeat-sync-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-pr-repeat-sync");
        const workerThreadId = ThreadId.make("thread:worker-pr-repeat-sync");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const workerShell = makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();
          const pushEvent = (event: OrchestrationV2DomainEvent) =>
            Queue.offer(harness.domainEvents, event).pipe(Effect.andThen(TestClock.adjust(0)));
          const setPullRequests = (pullRequests: ReadonlyArray<ThreadPullRequestLink>) =>
            Effect.sync(() => {
              laneFixture.shells.set(
                workerThreadId,
                makeThreadShell({
                  id: workerThreadId,
                  projectId,
                  title: "Fix CI",
                  pullRequests,
                }),
              );
            });

          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "PR 11 ready",
            detail: "acme/app#11",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-11`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Old blocker before merge",
            detail: "run:old",
            dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:old`,
          });

          // All PRs entering a terminal state clears the existing milestone and lane attention cards.
          yield* pushEvent({
            id: EventId.make("evt:repeat-sync-first-merged"),
            type: "thread.pull-request-synced",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(workerShell, {
              pullRequests: [makePullRequestLink(11, "merged")],
            }),
          } as OrchestrationV2DomainEvent);
          let overview = yield* lane.getRouterOverview();
          assert.isFalse(overview.inboxItems.some((item) => item.summary === "PR 11 ready"));
          assert.isFalse(
            overview.inboxItems.some((item) => item.summary === "Old blocker before merge"),
          );

          // A lane blocker reported after the PR closed must survive repeated terminal syncs.
          yield* TestClock.adjust("1 second");
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Blocker after close",
            detail: "run:after-close",
            dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:after-close`,
          });
          yield* pushEvent({
            id: EventId.make("evt:repeat-sync-synced"),
            type: "thread.pull-request-synced",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(workerShell, {
              pullRequests: [makePullRequestLink(11, "merged")],
            }),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Blocker after close"));

          yield* setPullRequests([makePullRequestLink(11, "merged")]);
          yield* pushEvent({
            id: EventId.make("evt:repeat-sync-link-merged"),
            type: "thread.pull-request-link-updated",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makePullRequestLink(11, "merged"),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Blocker after close"));

          // Reopening the PR resets the terminal marker, so merging it again is a fresh transition.
          yield* setPullRequests([makePullRequestLink(11, "open")]);
          yield* pushEvent({
            id: EventId.make("evt:repeat-sync-link-open"),
            type: "thread.pull-request-link-updated",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makePullRequestLink(11, "open"),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Blocker after close"));

          yield* TestClock.adjust("1 second");
          yield* setPullRequests([makePullRequestLink(11, "open")]);
          yield* pushEvent({
            id: EventId.make("evt:repeat-sync-link-remerged"),
            type: "thread.pull-request-link-updated",
            threadId: workerThreadId,
            occurredAt: DateTime.makeUnsafe("2026-08-20T00:00:02.000Z"),
            payload: makePullRequestLink(11, "merged"),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.isFalse(
            overview.inboxItems.some((item) => item.summary === "Blocker after close"),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps the all-terminal PR signature when stale non-terminal link updates lose to a fresher terminal snapshot",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-pr-stale-link-update-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-stale-pr-link");
        const workerThreadId = ThreadId.make("thread:worker-stale-pr-link");
        const laneThreadId = botLaneThreadIdFor(workerThreadId);
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const newerSyncedAt = IsoDateTime.make("2026-08-20T00:00:10.000Z");
        const staleSyncedAt = IsoDateTime.make("2026-08-20T00:00:05.000Z");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const workerShell = makeThreadShell({
          id: workerThreadId,
          projectId,
          title: "Fix CI",
          pullRequests: [makePullRequestLink(11, "merged", { syncedAt: newerSyncedAt })],
        });
        const laneShell = makeThreadShell({
          id: laneThreadId,
          projectId,
          title: "Fix CI",
          pullRequests: [makePullRequestLink(11, "merged", { syncedAt: newerSyncedAt })],
        });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell, laneShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();
          const pushEvent = (event: OrchestrationV2DomainEvent) =>
            Queue.offer(harness.domainEvents, event).pipe(Effect.andThen(TestClock.adjust(0)));
          const mergedSync = (id: string, occurredAt = NOW_UTC) =>
            pushEvent({
              id: EventId.make(id),
              type: "thread.pull-request-synced",
              threadId: workerThreadId,
              occurredAt,
              payload: makeSupervisionAppThreadPayload(workerShell, {
                pullRequests: [makePullRequestLink(11, "merged", { syncedAt: newerSyncedAt })],
              }),
            } as OrchestrationV2DomainEvent);

          yield* mergedSync("evt:stale-link-initial-merged");
          yield* TestClock.adjust("1 second");
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Blocker after close",
            detail: "run:after-close",
            dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:after-close`,
          });

          // A stale non-terminal update from the lane side loses to the fresher merged snapshot.
          yield* pushEvent({
            id: EventId.make("evt:stale-link-lane-open"),
            type: "thread.pull-request-link-updated",
            threadId: laneThreadId,
            occurredAt: NOW_UTC,
            payload: makePullRequestLink(11, "open", { syncedAt: staleSyncedAt }),
          } as OrchestrationV2DomainEvent);
          // A snapshot-less non-terminal update likewise keeps the non-null terminal snapshot.
          yield* pushEvent({
            id: EventId.make("evt:stale-link-null-snapshot"),
            type: "thread.pull-request-link-updated",
            threadId: laneThreadId,
            occurredAt: NOW_UTC,
            payload: {
              ...makePullRequestLink(11, "open", { syncedAt: staleSyncedAt }),
              snapshot: null,
            },
          } as OrchestrationV2DomainEvent);
          let overview = yield* lane.getRouterOverview();
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Blocker after close"));

          // The terminal signature survived, so a repeated terminal sync keeps the post-close blocker.
          yield* mergedSync("evt:stale-link-repeat-merged");
          overview = yield* lane.getRouterOverview();
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Blocker after close"));

          // A genuinely fresher reopen clears the signature, so the next terminal transition resets.
          yield* pushEvent({
            id: EventId.make("evt:stale-link-fresh-reopen"),
            type: "thread.pull-request-link-updated",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makePullRequestLink(11, "open", {
              syncedAt: IsoDateTime.make("2026-08-20T00:00:20.000Z"),
            }),
          } as OrchestrationV2DomainEvent);
          yield* pushEvent({
            id: EventId.make("evt:stale-link-fresh-remerged"),
            type: "thread.pull-request-link-updated",
            threadId: workerThreadId,
            occurredAt: DateTime.makeUnsafe("2026-08-20T00:00:05.000Z"),
            payload: makePullRequestLink(11, "merged", {
              syncedAt: IsoDateTime.make("2026-08-20T00:00:30.000Z"),
            }),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.isFalse(
            overview.inboxItems.some((item) => item.summary === "Blocker after close"),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "overrides supervision card target titles with live thread titles and falls back safely",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-live-title-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-live-title");
        const targetThreadId = ThreadId.make("thread:live-title");
        const projectId = ProjectId.make("project:app");
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: targetThreadId, projectId, title: "Alpha" }),
          ],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId,
            targetTitle: "Alpha",
            summary: "Run settled",
            detail: "run:1",
            dedupeKey: `${String(targetThreadId)}\0milestone_ready`,
          });
          yield* lane.recordEscalation({
            kind: "mention",
            targetThreadId,
            targetTitle: "Alpha",
            summary: "Mentioned",
            dedupeKey: `${String(targetThreadId)}\0mention\0msg-1`,
          });
          yield* lane.proposeIssueCreate({
            projectId,
            tracker: IssueTrackerKind.make("github"),
            title: "Proposed issue title",
            sourceThreadId: targetThreadId,
          });

          fixture.shells.set(
            targetThreadId,
            makeThreadShell({ id: targetThreadId, projectId, title: "Renamed" }),
          );
          let overview = yield* lane.getRouterOverview();
          assert.equal(
            overview.inboxItems.find((item) => item.kind === "milestone_ready")?.targetTitle,
            "Renamed",
          );
          assert.equal(
            overview.inboxItems.find((item) => item.kind === "mention")?.targetTitle,
            "Renamed",
          );
          assert.equal(
            overview.inboxItems.find((item) => item.kind === "issue_create_confirm")?.targetTitle,
            "Proposed issue title",
          );

          fixture.shells.set(
            targetThreadId,
            makeThreadShell({ id: targetThreadId, projectId, title: "   " }),
          );
          overview = yield* lane.getRouterOverview();
          assert.equal(
            overview.inboxItems.find((item) => item.kind === "milestone_ready")?.targetTitle,
            "Alpha",
          );

          yield* lane.recordEscalation({
            kind: "watchdog_circuit_open",
            targetThreadId: botThreadId,
            targetTitle: "Router snapshot",
            summary: "Bot self-heal reached the retry limit",
            detail: "bot_self_unhealthy",
            dedupeKey: `${String(botThreadId)}\0watchdog_circuit_open\0bot_self_unhealthy`,
          });
          fixture.shells.delete(targetThreadId);
          fixture.shells.delete(botThreadId);
          overview = yield* lane.getRouterOverview();
          assert.isFalse(
            overview.inboxItems.some(
              (item) => item.kind === "mention" || item.kind === "milestone_ready",
            ),
          );
          assert.equal(
            overview.inboxItems.find((item) => item.kind === "issue_create_confirm")?.targetTitle,
            "Proposed issue title",
          );
          assert.equal(
            overview.inboxItems.find((item) => item.kind === "watchdog_circuit_open")?.targetTitle,
            "Router snapshot",
          );
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "clears stale lane attention on new active runs and lane recovery without clearing same-run or cycle-limit cards",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-attention-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-lane-attention");
        const workerThreadId = ThreadId.make("thread:worker-lane-attention");
        const laneThreadId = botLaneThreadIdFor(workerThreadId);
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const workerShell = makeThreadShell({
          id: workerThreadId,
          projectId,
          title: "Fix CI",
          activeRunId: RunId.make("run:active"),
          latestRunId: RunId.make("run:latest"),
        });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const hub = yield* MilestoneHub.MilestoneHub;
          yield* reactor.start();
          const seedCards = Effect.gen(function* () {
            yield* lane.recordEscalation({
              kind: "lane_attention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Dispatch failed",
              detail: "evt:1",
              dedupeKey: BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(workerThreadId),
            });
            yield* lane.recordEscalation({
              kind: "lane_attention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Old blocker",
              detail: "run:old",
              dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:old`,
            });
            yield* lane.recordEscalation({
              kind: "lane_attention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Old cycle limit",
              detail: "run:old",
              dedupeKey: `${String(workerThreadId)}\0lane_cycle_limit\0run:old`,
            });
            yield* lane.recordEscalation({
              kind: "lane_attention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Same-run blocker",
              detail: "Human confirmation needed",
              dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:new`,
            });
            yield* lane.recordEscalation({
              kind: "lane_attention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Same-run cycle limit",
              detail: "cycle limit details",
              dedupeKey: `${String(workerThreadId)}\0lane_cycle_limit\0run:new`,
            });
            yield* lane.recordEscalation({
              kind: "lane_attention",
              targetThreadId: workerThreadId,
              targetTitle: "Fix CI",
              summary: "Detail-anchored blocker",
              detail: "run:new",
              dedupeKey: `${String(workerThreadId)}\0lane_blocker_extra\0run:new`,
            });
          });
          const summaries = (overview: BotRouterOverviewSnapshot) =>
            overview.inboxItems.map((item) => item.summary).toSorted();
          yield* seedCards;

          // Silent idle compaction and lane-thread runs never clear lane attention cards.
          yield* Queue.offer(
            harness.domainEvents,
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: workerThreadId,
              runId: RunId.make("run:compact-lane-attention"),
              status: "starting",
              userMessageId: MessageId.make(`idle-compact:${String(workerThreadId)}:x`),
              suffix: "compact-lane-attention",
            }),
          );
          yield* Queue.offer(
            harness.domainEvents,
            makeSupervisionRunEvent({
              type: "run.updated",
              threadId: laneThreadId,
              runId: RunId.make("run:lane-own"),
              status: "running",
              suffix: "lane-own",
            }),
          );
          yield* TestClock.adjust(0);
          let overview = yield* lane.getRouterOverview();
          assert.equal(overview.inboxItems.length, 6);

          // A same-runId active update keeps awaiting blockers/cycle-limit cards for that run.
          yield* Queue.offer(
            harness.domainEvents,
            makeSupervisionRunEvent({
              type: "run.updated",
              threadId: workerThreadId,
              runId: RunId.make("run:new"),
              status: "running",
              suffix: "same-run-update",
            }),
          );
          yield* TestClock.adjust(0);
          overview = yield* lane.getRouterOverview();
          assert.deepEqual(summaries(overview), [
            "Detail-anchored blocker",
            "Same-run blocker",
            "Same-run cycle limit",
          ]);

          // A fresh run id clears all leftover lane attention cards.
          yield* Queue.offer(
            harness.domainEvents,
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: workerThreadId,
              runId: RunId.make("run:fresh"),
              status: "preparing",
              suffix: "fresh-run",
            }),
          );
          yield* TestClock.adjust(0);
          overview = yield* lane.getRouterOverview();
          assert.deepEqual(summaries(overview), []);

          // Lane completion clears dispatch-failure cards only, preserving blockers and cycle limits.
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Dispatch failed again",
            detail: "evt:2",
            dedupeKey: `${String(workerThreadId)}\0lane_dispatch_failed\0evt:2`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Active blocker",
            detail: "run:active",
            dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:active`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Active cycle limit",
            detail: "run:active",
            dedupeKey: `${String(workerThreadId)}\0lane_cycle_limit\0run:active`,
          });
          yield* hub.publish({
            id: MilestoneId.make("milestone:lane-completed"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: laneThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make("run:lane-done"),
            outcome: "completed",
          });
          yield* TestClock.adjust(0);
          overview = yield* lane.getRouterOverview();
          assert.deepEqual(summaries(overview), ["Active blocker", "Active cycle limit"]);

          // Blocker escalation anchors to the target's active run id when sourceRunId is omitted.
          const escalated = yield* lane.escalateFromLane({
            laneThreadId,
            kind: "blocker",
            summary: "Needs a human decision",
          });
          assert.isTrue(escalated.escalated);
          overview = yield* lane.getRouterOverview();
          assert.equal(
            overview.inboxItems.find((item) => item.summary === "Needs a human decision")?.detail,
            "run:active",
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "flushWakes resolves stale milestone cards including pr.watch_wake and protects a newer valid run card",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-router-stale-flush-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-stale-flush");
        const workerThreadId = ThreadId.make("thread:worker-stale-flush");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const workerShell = makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [
            botShell,
            workerShell,
            makeThreadShell({
              id: botLaneThreadIdFor(workerThreadId),
              projectId,
              title: "Lane: Fix CI",
            }),
          ],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const watchdogLayer = Layer.succeed(
          BotWatchdogService.BotWatchdogService,
          BotWatchdogService.BotWatchdogService.of({
            start: () => Effect.void,
            probeOnce: () => Effect.void,
            handleThreadMilestone: () => Effect.void,
            getSnapshot: () =>
              Effect.succeed({
                enabled: true,
                tier1IntervalSeconds: PositiveInt.make(45),
                botTarget: null,
                targets: [],
                logs: [],
                updatedAt: NOW_ISO,
                tier2Enabled: false,
              }),
            performAction: () => Effect.die("unused"),
            isCircuitOpen: (threadId) => Effect.succeed(isBotLaneThreadId(threadId)),
            isMuted: () => Effect.succeed(false),
          }),
        );
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
          watchdogLayer,
        });
        const settledEvent = (id: string, runId: RunId): MilestoneEvent => ({
          id: MilestoneId.make(id),
          type: "thread.run_settled",
          occurredAt: NOW_ISO,
          projectId,
          threadId: workerThreadId,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          runId,
          outcome: "completed",
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const hub = yield* MilestoneHub.MilestoneHub;
          yield* reactor.start();
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "PR #11 ready",
            detail: "acme/app#11",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-11`,
          });
          yield* lane.recordEscalation({
            kind: "mention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Mention kept",
            dedupeKey: `${String(workerThreadId)}\0mention\0req:flush`,
          });

          // Holding work starts during the coalesce window: all stale milestone cards clear.
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
          );
          yield* hub.publish(settledEvent("m:router-stale-hold", RunId.make("run:stale-hold")));
          yield* TestClock.adjust(0);
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix CI",
              runningSubagentCount: 1,
            }),
          );
          yield* TestClock.adjust("2 seconds");
          let overview = yield* lane.getRouterOverview();
          assert.equal(
            overview.inboxItems.filter((item) => item.kind === "milestone_ready").length,
            0,
          );
          assert.isTrue(overview.inboxItems.some((item) => item.kind === "mention"));
          assert.equal(yield* Queue.size(harness.wakes), 0);

          // A newer valid run completed during the window: excludeDetail keeps its own card.
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Newer run completed",
            detail: "run:newer",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready\0run:newer`,
          });
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Old PR ready",
            detail: "acme/app#12",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-12`,
          });
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
          );
          yield* hub.publish(settledEvent("m:router-stale-newer", RunId.make("run:old")));
          yield* TestClock.adjust(0);
          laneFixture.shells.set(
            workerThreadId,
            makeThreadShell({
              id: workerThreadId,
              projectId,
              title: "Fix CI",
              latestRunId: RunId.make("run:newer"),
            }),
          );
          yield* TestClock.adjust("2 seconds");
          overview = yield* lane.getRouterOverview();
          assert.deepEqual(
            overview.inboxItems
              .filter((item) => item.kind === "milestone_ready")
              .map((item) => item.detail),
            ["run:newer"],
          );
          assert.isTrue(overview.inboxItems.some((item) => item.kind === "mention"));
          assert.equal(yield* Queue.size(harness.wakes), 0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "merges target and lane PRs for terminal transitions and falls back to partial PR cleanup when shells are unreadable",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-pr-lane-merge-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-pr-lane-merge");
        const workerThreadId = ThreadId.make("thread:worker-pr-lane-merge");
        const laneThreadId = botLaneThreadIdFor(workerThreadId);
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const workerShell = makeThreadShell({
          id: workerThreadId,
          projectId,
          title: "Fix CI",
          pullRequests: [makePullRequestLink(11, "merged"), makePullRequestLink(12, "open")],
        });
        const laneShell = makeThreadShell({
          id: laneThreadId,
          projectId,
          title: "Fix CI",
          pullRequests: [makePullRequestLink(11, "merged")],
        });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell, laneShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        let unreadableThreadId: ThreadId | null = null;
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
          getThreadShell: (threadId) =>
            threadId === unreadableThreadId
              ? Effect.fail(new Error("projection unavailable") as never)
              : Effect.succeed(laneFixture.shells.get(threadId) ?? null),
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();
          const pushEvent = (event: OrchestrationV2DomainEvent) =>
            Queue.offer(harness.domainEvents, event).pipe(Effect.andThen(TestClock.adjust(0)));
          const summaries = (items: ReadonlyArray<BotRouterInboxItem>) =>
            items.map((item) => item.summary).toSorted();

          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "PR 11 ready",
            detail: "acme/app#11",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-11`,
          });
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "PR 12 ready",
            detail: "acme/app#12",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-12`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Lane blocked",
            detail: "run:1",
            dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:1`,
          });

          // The lane only watches PR #11, while the target still has an open PR #12.
          yield* pushEvent({
            id: EventId.make("evt:lane-synced-11-merged"),
            type: "thread.pull-request-synced",
            threadId: laneThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(laneShell, {
              pullRequests: [makePullRequestLink(11, "merged")],
            }),
          } as OrchestrationV2DomainEvent);
          let overview = yield* lane.getRouterOverview();
          assert.deepEqual(
            overview.inboxItems
              .filter((item) => item.kind === "milestone_ready")
              .map((item) => item.detail),
            ["acme/app#12"],
          );
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Lane blocked"));

          // Syncing from the target side keeps the same merged view and clears no extra cards.
          yield* pushEvent({
            id: EventId.make("evt:target-synced-11-merged-12-open"),
            type: "thread.pull-request-synced",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(workerShell, {
              pullRequests: [makePullRequestLink(11, "merged"), makePullRequestLink(12, "open")],
            }),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.isTrue(overview.inboxItems.some((item) => item.detail === "acme/app#12"));
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Lane blocked"));

          // Unreadable target shell: a terminal link update only sweeps its own PR watch card.
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "PR 13 ready",
            detail: "acme/app#13",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-13`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Lane blocked 2",
            detail: "run:2",
            dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:2`,
          });
          unreadableThreadId = workerThreadId;
          yield* pushEvent({
            id: EventId.make("evt:target-unreadable-link-merged"),
            type: "thread.pull-request-link-updated",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makePullRequestLink(13, "merged"),
          } as OrchestrationV2DomainEvent);
          overview = yield* lane.getRouterOverview();
          assert.isFalse(overview.inboxItems.some((item) => item.detail === "acme/app#13"));
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Lane blocked 2"));
          assert.isTrue(overview.inboxItems.some((item) => item.detail === "acme/app#12"));
          assert.deepEqual(
            summaries(overview.inboxItems).filter((summary) => summary === "Lane blocked 2"),
            ["Lane blocked 2"],
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "drops coalesced wakes queued before thread.settled or thread.archived and never degrades to lane_dispatch_failed",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-wake-lifecycle-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-wake-lifecycle");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const failedThreadId = ThreadId.make("thread:worker-failed-wake");
        const prThreadId = ThreadId.make("thread:worker-pr-wake");
        const inputThreadId = ThreadId.make("thread:worker-input-wake");
        const failedShell = makeThreadShell({ id: failedThreadId, projectId, title: "Failed" });
        const prShell = makeThreadShell({ id: prThreadId, projectId, title: "PR" });
        const coalescedRequestId = RuntimeRequestId.make("req:coalesced");
        const inputShell = makeThreadShell({
          id: inputThreadId,
          projectId,
          title: "Input",
          pendingRuntimeRequest: {
            id: coalescedRequestId,
            kind: "permission",
            createdAt: NOW_UTC,
          },
        });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, failedShell, prShell, inputShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
          recordsByThread: new Map([
            [
              inputThreadId,
              makePendingApprovalRecords({
                threadId: inputThreadId,
                requestId: coalescedRequestId,
                prompt: "Allow this command?",
                options: [{ decision: "accept", label: "Allow" }],
              }),
            ],
          ]),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const hub = yield* MilestoneHub.MilestoneHub;
          yield* reactor.start();
          yield* hub.publish({
            id: MilestoneId.make("m:failed-run-before-settle"),
            type: "thread.run_settled",
            occurredAt: NOW_ISO,
            projectId,
            threadId: failedThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make("run:failed-before-settle"),
            outcome: "failed",
          });
          yield* hub.publish({
            id: MilestoneId.make("m:pr-wake-before-archive"),
            type: "pr.watch_wake",
            occurredAt: NOW_ISO,
            projectId,
            threadId: prThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            pullRequests: [
              {
                host: TrimmedNonEmptyString.make("github.com"),
                repository: TrimmedNonEmptyString.make("acme/app"),
                number: PositiveInt.make(21),
              },
            ],
            outcome: "updated",
            summary: "CI failed",
            watchEnded: false,
          });
          yield* hub.publish({
            id: MilestoneId.make("m:input-before-settle"),
            type: "thread.needs_input",
            occurredAt: NOW_ISO,
            projectId,
            threadId: inputThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            requestId: RuntimeRequestId.make("req:coalesced"),
            kind: "approval",
          });
          yield* TestClock.adjust(0);
          let overview = yield* lane.getRouterOverview();
          assert.isTrue(overview.inboxItems.some((item) => item.kind === "approval"));
          assert.equal(yield* Queue.size(harness.wakes), 0);

          const settledFailedShell = makeThreadShell({
            id: failedThreadId,
            projectId,
            title: "Failed",
            settledAt: NOW_UTC,
            settledOverride: "settled",
          });
          const archivedPrShell = makeThreadShell({
            id: prThreadId,
            projectId,
            title: "PR",
            archivedAt: NOW_UTC,
          });
          const settledInputShell = makeThreadShell({
            id: inputThreadId,
            projectId,
            title: "Input",
            settledAt: NOW_UTC,
            settledOverride: "settled",
          });
          laneFixture.shells.set(failedThreadId, settledFailedShell);
          laneFixture.shells.set(prThreadId, archivedPrShell);
          laneFixture.shells.set(inputThreadId, settledInputShell);
          const queueEvent = (event: OrchestrationV2DomainEvent) =>
            Queue.offer(harness.domainEvents, event).pipe(Effect.andThen(TestClock.adjust(0)));
          yield* queueEvent({
            id: EventId.make("evt:failed-thread-settled"),
            type: "thread.settled",
            threadId: failedThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(failedShell, {
              settledAt: NOW_UTC,
              settledOverride: "settled",
            }),
          } as OrchestrationV2DomainEvent);
          yield* queueEvent({
            id: EventId.make("evt:pr-thread-archived"),
            type: "thread.archived",
            threadId: prThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(prShell, { archivedAt: NOW_UTC }),
          } as OrchestrationV2DomainEvent);
          yield* queueEvent({
            id: EventId.make("evt:input-thread-settled"),
            type: "thread.settled",
            threadId: inputThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(inputShell, {
              settledAt: NOW_UTC,
              settledOverride: "settled",
            }),
          } as OrchestrationV2DomainEvent);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 0);
          assert.equal(laneFixture.launchCalls.length, 0);
          assert.equal(laneFixture.dispatches.length, 0);
          overview = yield* lane.getRouterOverview();
          assert.isFalse(overview.inboxItems.some((item) => item.kind === "lane_attention"));
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects escalations from a lane whose target thread is already settled", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "bot-escalate-settled-",
      });
      yield* TestClock.setTime(WATCHDOG_NOW_MS);
      const botThreadId = ThreadId.make("bot:router-escalate-settled");
      const workerThreadId = ThreadId.make("thread:worker-escalate-settled");
      const projectId = ProjectId.make("project:app");
      const settings: ServerSettingsType = {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
      };
      const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
      const workerShell = makeThreadShell({
        id: workerThreadId,
        projectId,
        title: "Fix CI",
        settledAt: NOW_UTC,
        settledOverride: "settled",
      });
      const laneFixture = makeSupervisionLaneTestLayer({
        baseDir,
        settings,
        shells: [botShell, workerShell],
        laneStoreLayer: makeFastLaneStoreLayer(baseDir),
      });
      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const laneThreadId = botLaneThreadIdFor(workerThreadId);
        for (const kind of ["milestone_ready", "blocker"] as const) {
          const result = yield* lane.escalateFromLane({
            laneThreadId,
            kind,
            summary: kind === "milestone_ready" ? "Verified ready" : "Needs a human decision",
            detail: "acme/app#11",
            sourceRunId: RunId.make("run:settled-escalation"),
          });
          assert.isFalse(result.escalated);
          assert.equal(result.reason, "superseded");
          assert.equal(result.targetThreadId, workerThreadId);
        }
        const overview = yield* lane.getRouterOverview();
        assert.deepEqual(overview.inboxItems, []);
        assert.equal(laneFixture.commands.length, 0);
      }).pipe(Effect.provide(laneFixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves the all-terminal PR signature across settle and unsettle so repeated syncs keep new blocker cards",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-pr-signature-settle-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-pr-signature-settle");
        const workerThreadId = ThreadId.make("thread:worker-pr-signature-settle");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const workerShell = makeThreadShell({
          id: workerThreadId,
          projectId,
          title: "Fix CI",
          pullRequests: [makePullRequestLink(11, "merged")],
        });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();
          const pushEvent = (event: OrchestrationV2DomainEvent) =>
            Queue.offer(harness.domainEvents, event).pipe(Effect.andThen(TestClock.adjust(0)));
          const synced = (id: string) =>
            pushEvent({
              id: EventId.make(id),
              type: "thread.pull-request-synced",
              threadId: workerThreadId,
              occurredAt: NOW_UTC,
              payload: makeSupervisionAppThreadPayload(workerShell, {
                pullRequests: [makePullRequestLink(11, "merged")],
              }),
            } as OrchestrationV2DomainEvent);

          yield* synced("evt:settle-signature-first-merged");
          yield* pushEvent({
            id: EventId.make("evt:settle-signature-thread-settled"),
            type: "thread.settled",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(workerShell, {
              settledAt: NOW_UTC,
              settledOverride: "settled",
            }),
          } as OrchestrationV2DomainEvent);
          const reopenedShell = makeThreadShell({
            id: workerThreadId,
            projectId,
            title: "Fix CI",
            settledAt: NOW_UTC,
            settledOverride: "active",
            pullRequests: [makePullRequestLink(11, "merged")],
          });
          laneFixture.shells.set(workerThreadId, reopenedShell);
          yield* pushEvent({
            id: EventId.make("evt:settle-signature-thread-unsettled"),
            type: "thread.unsettled",
            threadId: workerThreadId,
            occurredAt: NOW_UTC,
            payload: makeSupervisionAppThreadPayload(reopenedShell, {
              settledAt: NOW_UTC,
              settledOverride: "active",
            }),
          } as OrchestrationV2DomainEvent);

          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Run settled after reopen",
            detail: "run:new",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready`,
          });
          yield* lane.recordEscalation({
            kind: "milestone_ready",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "PR 11 watch ready",
            detail: "acme/app#11",
            dedupeKey: `${String(workerThreadId)}\0milestone_ready\0m:pr-11`,
          });
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: workerThreadId,
            targetTitle: "Fix CI",
            summary: "Blocker after reopen",
            detail: "run:new",
            dedupeKey: `${String(workerThreadId)}\0lane_blocker\0run:new`,
          });

          yield* synced("evt:settle-signature-repeat-merged");
          const overview = yield* lane.getRouterOverview();
          const summaries = overview.inboxItems.map((item) => item.summary);
          assert.include(summaries, "Run settled after reopen");
          assert.include(summaries, "Blocker after reopen");
          assert.notInclude(summaries, "PR 11 watch ready");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Bot mention wake lifecycle", () => {
  it.effect(
    "resolves only the completed mention card and protects concurrent or queued mentions on mid-message mentions",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-mention-mid-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-mention-mid");
        const workerThreadId = ThreadId.make("thread:worker-mention-mid");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "哈基米",
          botGlobalSupervision: true,
          botWatchedThreadIds: [workerThreadId],
          botExcludedThreadIds: [],
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "哈基米" });
        const workerShell = makeThreadShell({ id: workerThreadId, projectId, title: "Fix auth" });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const dispatchedMentionWakeIds: Array<MessageId> = [];
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
          onCommand: (command) => {
            if (
              command.type === "message.dispatch" &&
              command.threadId === botThreadId &&
              String(command.messageId).startsWith("message:bot-mention:")
            ) {
              dispatchedMentionWakeIds.push(command.messageId);
            }
          },
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();
          const offerAndSettle = (event: OrchestrationV2DomainEvent) =>
            Queue.offer(harness.domainEvents, event).pipe(
              Effect.andThen(TestClock.adjust(0)),
              Effect.andThen(TestClock.adjust(0)),
            );
          const mentionDetails = Effect.gen(function* () {
            const overview = yield* lane.getRouterOverview();
            return overview.inboxItems
              .filter((item) => item.kind === "mention")
              .map((item) => item.detail ?? "");
          });

          yield* offerAndSettle(
            makeUserMessageEvent({
              id: MessageId.make("msg:mention-first"),
              threadId: workerThreadId,
              text: "请@哈基米 first",
            }),
          );
          yield* offerAndSettle(
            makeUserMessageEvent({
              id: MessageId.make("msg:mention-second"),
              threadId: workerThreadId,
              text: "请@哈基米 second",
            }),
          );
          assert.equal(dispatchedMentionWakeIds.length, 2);
          const firstWakeId = dispatchedMentionWakeIds[0]!;
          const secondWakeId = dispatchedMentionWakeIds[1]!;
          assert.deepEqual((yield* mentionDetails).toSorted(), [
            "请@哈基米 first",
            "请@哈基米 second",
          ]);

          // Completing the first Bot run (same clock millisecond) clears only its mention card.
          yield* offerAndSettle(
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: botThreadId,
              runId: RunId.make("run:mention-first"),
              status: "running",
              userMessageId: firstWakeId,
              suffix: "mention-first-created",
            }),
          );
          yield* offerAndSettle(
            makeSupervisionRunEvent({
              type: "run.updated",
              threadId: botThreadId,
              runId: RunId.make("run:mention-first"),
              status: "completed",
              userMessageId: firstWakeId,
              suffix: "mention-first-completed",
            }),
          );
          assert.deepEqual(yield* mentionDetails, ["请@哈基米 second"]);

          // An active Bot run consumes the older mention on reply while a queued mention stays.
          yield* offerAndSettle(
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: botThreadId,
              runId: RunId.make("run:mention-second"),
              status: "running",
              userMessageId: secondWakeId,
              suffix: "mention-second-created",
            }),
          );
          yield* offerAndSettle(
            makeUserMessageEvent({
              id: MessageId.make("msg:mention-third"),
              threadId: workerThreadId,
              text: "请@哈基米 third",
            }),
          );
          assert.equal(dispatchedMentionWakeIds.length, 3);
          const thirdWakeId = dispatchedMentionWakeIds[2]!;
          yield* offerAndSettle(
            makeUserMessageEvent({
              id: MessageId.make("msg:bot-reply"),
              threadId: workerThreadId,
              text: "Working on it",
              createdBy: "agent",
              senderThreadId: botThreadId,
            }),
          );
          assert.deepEqual(yield* mentionDetails, ["请@哈基米 third"]);

          // Completing the second run still leaves the newly queued mention untouched.
          yield* offerAndSettle(
            makeSupervisionRunEvent({
              type: "run.updated",
              threadId: botThreadId,
              runId: RunId.make("run:mention-second"),
              status: "completed",
              userMessageId: secondWakeId,
              suffix: "mention-second-completed",
            }),
          );
          assert.deepEqual(yield* mentionDetails, ["请@哈基米 third"]);

          // A failed Bot run does not resolve its mention card.
          yield* offerAndSettle(
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: botThreadId,
              runId: RunId.make("run:mention-third"),
              status: "running",
              userMessageId: thirdWakeId,
              suffix: "mention-third-created",
            }),
          );
          yield* offerAndSettle(
            makeSupervisionRunEvent({
              type: "run.updated",
              threadId: botThreadId,
              runId: RunId.make("run:mention-third"),
              status: "failed",
              userMessageId: thirdWakeId,
              suffix: "mention-third-failed",
            }),
          );
          assert.deepEqual(yield* mentionDetails, ["请@哈基米 third"]);

          // Without an observed active Bot run, the reply falls back to the message timestamp.
          yield* offerAndSettle(
            makeUserMessageEvent({
              id: MessageId.make("msg:bot-reply-fallback"),
              threadId: workerThreadId,
              text: "Follow-up",
              createdBy: "agent",
              senderThreadId: botThreadId,
            }),
          );
          assert.deepEqual(yield* mentionDetails, []);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves only the completed leading mention card and protects concurrent or failed leading mentions",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-mention-leading-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-mention-leading");
        const codingThreadId = ThreadId.make("thread:coding-mention-leading");
        const projectId = ProjectId.make("project:app");
        const settingsRef = yield* Ref.make<ServerSettingsType>({
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "七喜",
          botGlobalSupervision: false,
          botWatchedThreadIds: [codingThreadId],
          botExcludedThreadIds: [],
        });
        const settingsSnapshot: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "七喜",
          botGlobalSupervision: false,
          botWatchedThreadIds: [codingThreadId],
          botExcludedThreadIds: [],
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "七喜" });
        const codingShell = makeThreadShell({
          id: codingThreadId,
          projectId,
          title: "Fix auth bug",
          latestRunId: RunId.make("run-1"),
        });
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [botThreadId, botShell],
          [codingThreadId, codingShell],
        ]);
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings: settingsSnapshot,
          shells: [botShell, codingShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const { layer: baseLayer, wakes } = makeLeadingMentionHarness({
          botThreadId,
          codingThreadId,
          settingsRef,
          shells,
          domainEvents,
        });
        const layer = baseLayer.pipe(Layer.provideMerge(laneFixture.layer));

        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();
          const route = (command: string, message: string, text: string) =>
            reactor.routeLeadingMention({
              commandId: CommandId.make(command),
              messageId: MessageId.make(message),
              threadId: codingThreadId,
              text,
            });
          const settle = (event: OrchestrationV2DomainEvent) =>
            Queue.offer(domainEvents, event).pipe(
              Effect.andThen(TestClock.adjust(0)),
              Effect.andThen(TestClock.adjust(0)),
            );
          const mentionDetails = Effect.gen(function* () {
            const overview = yield* lane.getRouterOverview();
            return overview.inboxItems
              .filter((item) => item.kind === "mention")
              .map((item) => item.detail ?? "");
          });

          const first = yield* route("cmd:l1", "msg:l1", "@七喜 first-task");
          assert.isNotNull(first);
          assert.equal(wakes.length, 1);
          const firstWakeId = wakes[0]!.messageId;
          assert.deepEqual(yield* mentionDetails, ["first-task"]);
          yield* settle(
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: botThreadId,
              runId: RunId.make("run:l1"),
              status: "running",
              userMessageId: firstWakeId,
              suffix: "l1-created",
            }),
          );
          yield* settle(
            makeSupervisionRunEvent({
              type: "run.updated",
              threadId: botThreadId,
              runId: RunId.make("run:l1"),
              status: "completed",
              userMessageId: firstWakeId,
              suffix: "l1-completed",
            }),
          );
          assert.deepEqual(yield* mentionDetails, []);

          const second = yield* route("cmd:l2", "msg:l2", "@七喜 second-task");
          const third = yield* route("cmd:l3", "msg:l3", "@七喜 third-task");
          assert.isNotNull(second);
          assert.isNotNull(third);
          assert.equal(wakes.length, 3);
          const secondWakeId = wakes[1]!.messageId;
          const thirdWakeId = wakes[2]!.messageId;
          assert.deepEqual((yield* mentionDetails).toSorted(), ["second-task", "third-task"]);
          yield* settle(
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: botThreadId,
              runId: RunId.make("run:l2"),
              status: "running",
              userMessageId: secondWakeId,
              suffix: "l2-created",
            }),
          );
          yield* settle(
            makeSupervisionRunEvent({
              type: "run.updated",
              threadId: botThreadId,
              runId: RunId.make("run:l2"),
              status: "completed",
              userMessageId: secondWakeId,
              suffix: "l2-completed",
            }),
          );
          assert.deepEqual(yield* mentionDetails, ["third-task"]);

          const fourth = yield* route("cmd:l4", "msg:l4", "@七喜 fourth-task");
          assert.isNotNull(fourth);
          assert.equal(wakes.length, 4);
          const fourthWakeId = wakes[3]!.messageId;
          yield* settle(
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: botThreadId,
              runId: RunId.make("run:l4"),
              status: "running",
              userMessageId: fourthWakeId,
              suffix: "l4-created",
            }),
          );
          yield* settle(
            makeSupervisionRunEvent({
              type: "run.updated",
              threadId: botThreadId,
              runId: RunId.make("run:l4"),
              status: "failed",
              userMessageId: fourthWakeId,
              suffix: "l4-failed",
            }),
          );
          assert.deepEqual((yield* mentionDetails).toSorted(), ["fourth-task", "third-task"]);
          assert.equal(thirdWakeId, wakes[2]!.messageId);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "protects queued mentions in the fallback reply branch and uses active Bot run startedAt for stale mentions",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-mention-started-at-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-mention-started-at");
        const workerThreadId = ThreadId.make("thread:worker-mention-started-at");
        const projectId = ProjectId.make("project:app");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botName: "哈基米",
          botGlobalSupervision: true,
          botWatchedThreadIds: [workerThreadId],
          botExcludedThreadIds: [],
        };
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "哈基米" });
        const workerShell = makeThreadShell({ id: workerThreadId, projectId, title: "Fix auth" });
        const laneFixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, workerShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        const dispatchedMentionWakeIds: Array<MessageId> = [];
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: laneFixture.shells,
          laneServiceLayer: laneFixture.layer,
          onCommand: (command) => {
            if (
              command.type === "message.dispatch" &&
              command.threadId === botThreadId &&
              String(command.messageId).startsWith("message:bot-mention:")
            ) {
              dispatchedMentionWakeIds.push(command.messageId);
            }
          },
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* reactor.start();
          const offerAndSettle = (event: OrchestrationV2DomainEvent) =>
            Queue.offer(harness.domainEvents, event).pipe(
              Effect.andThen(TestClock.adjust(0)),
              Effect.andThen(TestClock.adjust(0)),
            );
          const mentionDetails = Effect.gen(function* () {
            const overview = yield* lane.getRouterOverview();
            return overview.inboxItems
              .filter((item) => item.kind === "mention")
              .map((item) => item.detail ?? "");
          });

          // No active Bot run is observed: the fallback reply must not clear a queued mention.
          yield* offerAndSettle(
            makeUserMessageEvent({
              id: MessageId.make("msg:mention-queued-protected"),
              threadId: workerThreadId,
              text: "请@哈基米 queued",
            }),
          );
          assert.equal(dispatchedMentionWakeIds.length, 1);
          yield* offerAndSettle(
            makeUserMessageEvent({
              id: MessageId.make("msg:bot-reply-fallback-queued"),
              threadId: workerThreadId,
              text: "Working on it",
              createdBy: "agent",
              senderThreadId: botThreadId,
            }),
          );
          assert.deepEqual(yield* mentionDetails, ["请@哈基米 queued"]);

          // A mention left behind by a failed run (between requestedAt and startedAt).
          yield* TestClock.adjust("1 second");
          yield* offerAndSettle(
            makeUserMessageEvent({
              id: MessageId.make("msg:mention-failed-before-start"),
              threadId: workerThreadId,
              text: "请@哈基米 failed-old",
            }),
          );
          assert.equal(dispatchedMentionWakeIds.length, 2);
          const failedWakeId = dispatchedMentionWakeIds[1]!;
          yield* offerAndSettle(
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: botThreadId,
              runId: RunId.make("run:mention-old-failed"),
              status: "running",
              userMessageId: failedWakeId,
              suffix: "mention-old-failed-created",
            }),
          );
          yield* offerAndSettle(
            makeSupervisionRunEvent({
              type: "run.updated",
              threadId: botThreadId,
              runId: RunId.make("run:mention-old-failed"),
              status: "failed",
              userMessageId: failedWakeId,
              suffix: "mention-old-failed-updated",
            }),
          );
          assert.deepEqual((yield* mentionDetails).toSorted(), [
            "请@哈基米 failed-old",
            "请@哈基米 queued",
          ]);

          // An active run started later than that stale mention clears it using startedAt.
          yield* TestClock.adjust("1 second");
          yield* offerAndSettle(
            makeSupervisionRunEvent({
              type: "run.created",
              threadId: botThreadId,
              runId: RunId.make("run:mention-active-new"),
              status: "running",
              userMessageId: MessageId.make("msg:untracked-active-run"),
              requestedAt: NOW_UTC,
              startedAt: DateTime.makeUnsafe("2026-08-20T00:00:02.000Z"),
              suffix: "mention-active-new-created",
            }),
          );
          yield* offerAndSettle(
            makeUserMessageEvent({
              id: MessageId.make("msg:bot-reply-started-at"),
              threadId: workerThreadId,
              text: "Working on it",
              createdBy: "agent",
              senderThreadId: botThreadId,
            }),
          );
          assert.deepEqual(yield* mentionDetails, ["请@哈基米 queued"]);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Bot Wave 2 supervision regressions", () => {
  it.effect(
    "prefers botLaneModelSelection for supervision lane creation and falls back when unavailable",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-lane-model-" });
        const fallbackBaseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-lane-model-fallback-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-lane-model");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:lane-model-target");
        const fallbackTarget = ThreadId.make("thread:lane-model-fallback");
        const codexSelection = { instanceId: CODEX_INSTANCE_ID, model: "gpt-5.4" };
        const claudeSelection = { instanceId: CLAUDE_INSTANCE_ID, model: "claude-sonnet-4-6" };
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botModelSelection: codexSelection,
          botLaneModelSelection: claudeSelection,
        };
        const botShell = makeThreadShell({
          id: botThreadId,
          projectId,
          title: "Router",
          worktreePath: `${baseDir}/scratch/bot`,
          providerInstanceId: CODEX_INSTANCE_ID,
          modelSlug: "gpt-5.4",
        });
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [
            botShell,
            makeThreadShell({ id: target, projectId, title: "Fix", status: "running" }),
          ],
          providers: [
            makeProvider(CODEX_INSTANCE_ID, "gpt-5.4"),
            makeProvider(CLAUDE_INSTANCE_ID, "claude-sonnet-4-6"),
          ],
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const ensured = yield* lane.ensureLane({ targetThreadId: target });
          assert.isTrue(ensured.created);
          assert.lengthOf(fixture.launchCalls, 1);
          assert.deepEqual(fixture.launchCalls[0]?.modelSelection, claudeSelection);
        }).pipe(Effect.provide(fixture.layer));

        const fallbackFixture = makeSupervisionLaneTestLayer({
          baseDir: fallbackBaseDir,
          settings,
          shells: [
            makeThreadShell({
              id: botThreadId,
              projectId,
              title: "Router",
              worktreePath: `${fallbackBaseDir}/scratch/bot`,
              providerInstanceId: CODEX_INSTANCE_ID,
              modelSlug: "gpt-5.4",
            }),
            makeThreadShell({
              id: fallbackTarget,
              projectId,
              title: "Fix fallback",
              status: "running",
            }),
          ],
          providers: [makeProvider(CODEX_INSTANCE_ID, "gpt-5.4")],
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.ensureLane({ targetThreadId: fallbackTarget });
          assert.lengthOf(fallbackFixture.launchCalls, 1);
          assert.deepEqual(fallbackFixture.launchCalls[0]?.modelSelection, codexSelection);
        }).pipe(Effect.provide(fallbackFixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "derives approval and user_input cards live without waking the router and clears them on resolution",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "bot-pending-live-" });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-pending-live");
        const targetThreadId = ThreadId.make("thread:pending-live-target");
        const laneThreadId = botLaneThreadIdFor(targetThreadId);
        const projectId = ProjectId.make("project:app");
        const approvalRequestId = RuntimeRequestId.make("req:approval-live");
        const userInputRequestId = RuntimeRequestId.make("req:input-live");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const shellWithPending = (
          id: ThreadId,
          title: string,
          pending: {
            readonly id: RuntimeRequestId;
            readonly kind: "permission" | "user_input";
          },
        ) =>
          makeThreadShell({
            id,
            projectId,
            title,
            pendingRuntimeRequest: {
              id: pending.id,
              kind: pending.kind,
              createdAt: NOW_UTC,
            },
          });
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Router" });
        const targetShell = shellWithPending(targetThreadId, "Fix CI", {
          id: approvalRequestId,
          kind: "permission",
        });
        const laneShell = shellWithPending(laneThreadId, "Lane: Fix CI", {
          id: userInputRequestId,
          kind: "user_input",
        });
        const fixture = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells: [botShell, targetShell, laneShell],
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
          recordsByThread: new Map([
            [
              targetThreadId,
              makePendingApprovalRecords({
                threadId: targetThreadId,
                requestId: approvalRequestId,
                requestKind: "command",
                prompt: "Run the deploy?",
                reason: "Needs network access",
                appName: "Shell",
                options: [
                  { decision: "accept", label: "Allow" },
                  { decision: "decline", label: "Decline" },
                ],
              }),
            ],
            [
              laneThreadId,
              makePendingUserInputRecords({
                threadId: laneThreadId,
                requestId: userInputRequestId,
                question: "Ship it?",
                responseMode: "message",
              }),
            ],
          ]),
        });
        const harness = yield* makeReactorRoutingHarness({
          settings,
          shells: fixture.shells,
          laneServiceLayer: fixture.layer,
        });
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const hub = yield* MilestoneHub.MilestoneHub;
          yield* reactor.start();

          yield* hub.publish({
            id: MilestoneId.make("milestone:approval-live"),
            type: "thread.needs_input",
            occurredAt: NOW_ISO,
            projectId,
            threadId: targetThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            requestId: approvalRequestId,
            kind: "approval",
          } as MilestoneEvent);
          yield* hub.publish({
            id: MilestoneId.make("milestone:input-live"),
            type: "thread.needs_input",
            occurredAt: NOW_ISO,
            projectId,
            threadId: laneThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            requestId: userInputRequestId,
            kind: "user_input",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 0);

          let overview = yield* lane.getRouterOverview();
          const approval = overview.inboxItems.find((item) => item.kind === "approval");
          assert.isDefined(approval);
          assert.equal(
            approval?.id,
            `pending:${String(targetThreadId)}:${String(approvalRequestId)}`,
          );
          assert.equal(approval?.targetThreadId, targetThreadId);
          assert.equal(approval?.requestThreadId, targetThreadId);
          assert.equal(approval?.laneThreadId, laneThreadId);
          assert.equal(approval?.requestId, approvalRequestId);
          assert.equal(approval?.approval?.requestId, approvalRequestId);
          assert.equal(approval?.approval?.requestKind, "command");
          assert.equal(approval?.approval?.prompt, "Run the deploy?");
          assert.equal(approval?.approval?.reason, "Needs network access");
          assert.equal(approval?.approval?.appName, "Shell");
          assert.equal(approval?.approval?.responseCapability, "live");
          assert.deepEqual(approval?.approval?.options, [
            { decision: "accept", label: "Allow" },
            { decision: "decline", label: "Decline" },
          ]);

          const userInput = overview.inboxItems.find((item) => item.kind === "user_input");
          assert.isDefined(userInput);
          assert.equal(
            userInput?.id,
            `pending:${String(laneThreadId)}:${String(userInputRequestId)}`,
          );
          assert.equal(userInput?.targetThreadId, targetThreadId);
          assert.equal(userInput?.requestThreadId, laneThreadId);
          assert.equal(userInput?.laneThreadId, laneThreadId);
          assert.equal(userInput?.requestId, userInputRequestId);
          assert.equal(userInput?.userInput?.requestId, userInputRequestId);
          assert.equal(userInput?.userInput?.responseCapability, "message");
          assert.equal(userInput?.userInput?.questions.length, 1);
          assert.equal(userInput?.userInput?.questions[0]?.question, "Ship it?");
          assert.equal(userInput?.userInput?.questions[0]?.multiSelect, false);

          const stateFile = `${baseDir}/scratch/bot/router-inbox-state.json`;
          const persisted = yield* fileSystem
            .readFileString(stateFile)
            .pipe(Effect.orElseSucceed(() => ""));
          assert.notInclude(persisted, String(approvalRequestId));
          assert.notInclude(persisted, String(userInputRequestId));

          fixture.shells.set(
            targetThreadId,
            makeThreadShell({ id: targetThreadId, projectId, title: "Fix CI" }),
          );
          fixture.shells.set(
            laneThreadId,
            makeThreadShell({ id: laneThreadId, projectId, title: "Lane: Fix CI" }),
          );
          yield* hub.publish({
            id: MilestoneId.make("milestone:approval-resolved"),
            type: "thread.input_resolved",
            occurredAt: NOW_ISO,
            projectId,
            threadId: targetThreadId,
            parentThreadId: null,
            actor: { type: "user" },
            isSubagentChild: false,
            requestId: approvalRequestId,
            kind: "approval",
            resolution: "resolved",
          } as MilestoneEvent);
          yield* hub.publish({
            id: MilestoneId.make("milestone:input-resolved"),
            type: "thread.input_resolved",
            occurredAt: NOW_ISO,
            projectId,
            threadId: laneThreadId,
            parentThreadId: null,
            actor: { type: "user" },
            isSubagentChild: false,
            requestId: userInputRequestId,
            kind: "user_input",
            resolution: "resolved",
          } as MilestoneEvent);
          yield* TestClock.adjust(0);
          assert.equal(yield* Queue.size(harness.wakes), 0);
          overview = yield* lane.getRouterOverview();
          assert.isFalse(
            overview.inboxItems.some(
              (item) => item.kind === "approval" || item.kind === "user_input",
            ),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "ignores non-watchEnded pr.watch_wake events and records a completed watch silently",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:router-pr-watch");
        const workerThreadId = ThreadId.make("thread:pr-watch");
        const projectId = ProjectId.make("project:app");
        const dispatchesRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionLaneDispatchInput>
        >([]);
        const escalationsRef = yield* Ref.make<
          ReadonlyArray<BotSupervisionLaneService.BotSupervisionRecordEscalationInput>
        >([]);
        const laneServiceLayer = makeLaneMock({
          bypassRef: yield* Ref.make(0),
          dispatchesRef,
          escalationsRef,
          resolvedRef: yield* Ref.make<
            ReadonlyArray<BotSupervisionLaneService.BotSupervisionResolveInboxInput>
          >([]),
          botThreadId,
        });
        const harness = yield* makeReactorRoutingHarness({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [
            makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
            makeThreadShell({ id: workerThreadId, projectId, title: "Fix CI" }),
          ],
          laneServiceLayer,
        });
        const prWatchWake = (input: {
          readonly id: string;
          readonly outcome: "failed" | "updated" | "completed";
          readonly watchEnded: boolean;
        }): MilestoneEvent =>
          ({
            id: MilestoneId.make(input.id),
            type: "pr.watch_wake",
            occurredAt: NOW_ISO,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            pullRequests: [
              {
                host: TrimmedNonEmptyString.make("github.com"),
                repository: TrimmedNonEmptyString.make("acme/app"),
                number: PositiveInt.make(7),
              },
            ],
            outcome: input.outcome,
            summary: "CI is failing",
            watchEnded: input.watchEnded,
          }) as MilestoneEvent;
        yield* Effect.gen(function* () {
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          const hub = yield* MilestoneHub.MilestoneHub;
          yield* reactor.start();
          yield* hub.publish(
            prWatchWake({ id: "m:pr-live", outcome: "failed", watchEnded: false }),
          );
          yield* hub.publish(
            prWatchWake({ id: "m:pr-live-2", outcome: "updated", watchEnded: false }),
          );
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 0);
          assert.lengthOf(yield* Ref.get(dispatchesRef), 0);
          assert.lengthOf(yield* Ref.get(escalationsRef), 0);

          yield* hub.publish(
            prWatchWake({ id: "m:pr-ended", outcome: "completed", watchEnded: true }),
          );
          yield* TestClock.adjust(0);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Queue.size(harness.wakes), 0);
          assert.lengthOf(yield* Ref.get(dispatchesRef), 0);
          const escalations = yield* Ref.get(escalationsRef);
          assert.lengthOf(escalations, 1);
          assert.equal(escalations[0]?.kind, "milestone_ready");
          assert.equal(escalations[0]?.targetThreadId, workerThreadId);
          assert.equal(
            escalations[0]?.dedupeKey,
            `${String(workerThreadId)}\0milestone_ready\0m:pr-ended`,
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists non-derived inbox cards across restart with UUID ids and keeps blockers when trimming",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-inbox-restart-",
        });
        const trimBaseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-inbox-trim-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:router-inbox-restart");
        const projectId = ProjectId.make("project:app");
        const target = ThreadId.make("thread:inbox-restart");
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
        };
        const shells = [
          makeThreadShell({ id: botThreadId, projectId, title: "Router" }),
          makeThreadShell({ id: target, projectId, title: "Fix CI" }),
        ];
        const fixture1 = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells,
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        let persistedIds: ReadonlyArray<string> = [];
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          yield* lane.recordEscalation({
            kind: "lane_attention",
            targetThreadId: target,
            targetTitle: "Fix CI",
            summary: "Persisted blocker",
            detail: "run:1",
            dedupeKey: `${String(target)}\0lane_blocker\0run:1`,
          });
          const proposal = yield* lane.proposeIssueCreate({
            projectId,
            tracker: IssueTrackerKind.make("github"),
            title: "Persist this proposal",
            sourceThreadId: target,
          });
          const overview = yield* lane.getRouterOverview();
          const blocker = overview.inboxItems.find((item) => item.summary === "Persisted blocker");
          assert.isDefined(blocker);
          assert.equal(
            overview.inboxItems.find((item) => item.id === proposal.id)?.summary,
            "Create github issue: Persist this proposal",
          );
          persistedIds = [blocker!.id, proposal.id];
          const uuidPattern =
            /^bot-router-inbox:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
          for (const id of persistedIds) assert.isTrue(uuidPattern.test(id));
          const state = yield* fileSystem.readFileString(
            `${baseDir}/scratch/bot/router-inbox-state.json`,
          );
          assert.include(state, "Persisted blocker");
        }).pipe(Effect.provide(fixture1.layer));

        const fixture2 = makeSupervisionLaneTestLayer({
          baseDir,
          settings,
          shells,
          laneStoreLayer: makeFastLaneStoreLayer(baseDir),
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          const overview = yield* lane.getRouterOverview();
          assert.deepEqual(
            overview.inboxItems.map((item) => item.id).toSorted(),
            [...persistedIds].toSorted(),
          );
          assert.isTrue(
            overview.inboxItems.some(
              (item) => item.summary === "Persisted blocker" && item.kind === "lane_attention",
            ),
          );
          assert.isTrue(
            overview.inboxItems.some(
              (item) =>
                item.kind === "issue_create_confirm" &&
                item.summary === "Create github issue: Persist this proposal",
            ),
          );
        }).pipe(Effect.provide(fixture2.layer));

        const trimFixture = makeSupervisionLaneTestLayer({
          baseDir: trimBaseDir,
          settings,
          shells,
          laneStoreLayer: makeFastLaneStoreLayer(trimBaseDir),
        });
        yield* Effect.gen(function* () {
          const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
          for (const [kind, summary] of [
            ["watchdog_circuit_open", "Blocker circuit"],
            ["lane_attention", "Blocker lane"],
            ["issue_create_confirm", "Blocker issue"],
          ] as const) {
            yield* lane.recordEscalation({
              kind,
              targetThreadId: target,
              targetTitle: "Fix CI",
              summary,
              dedupeKey: `${String(target)}\0${kind}\0keep`,
            });
          }
          for (let index = 0; index < 105; index += 1) {
            yield* lane.recordEscalation({
              kind: "mention",
              targetThreadId: target,
              targetTitle: "Fix CI",
              summary: `Mention ${index}`,
              dedupeKey: `${String(target)}\0mention\0${index}`,
            });
          }
          const overview = yield* lane.getRouterOverview();
          assert.equal(overview.inboxItems.length, 100);
          for (const summary of ["Blocker circuit", "Blocker lane", "Blocker issue"]) {
            assert.isTrue(
              overview.inboxItems.some((item) => item.summary === summary),
              `${summary} must survive trimming`,
            );
          }
          assert.equal(overview.inboxItems.filter((item) => item.kind === "mention").length, 97);
          assert.isTrue(overview.inboxItems.some((item) => item.summary === "Mention 104"));
          assert.isFalse(overview.inboxItems.some((item) => item.summary === "Mention 0"));
        }).pipe(Effect.provide(trimFixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists watchdog circuits and mutes across restart and makes repeated resetTarget calls no-ops",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-restart-",
        });
        const resetBaseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "bot-watchdog-reset-noop-",
        });
        yield* TestClock.setTime(WATCHDOG_NOW_MS);
        const botThreadId = ThreadId.make("bot:watchdog-restart");
        const projectId = ProjectId.make("project:restart");
        const failingId = ThreadId.make("thread:watchdog-restart-failing");
        const mutedId = ThreadId.make("thread:watchdog-restart-muted");
        const botShell = makeThreadShell({ id: botThreadId, projectId, title: "Bot" });
        const failingShell = makeThreadShell({
          id: failingId,
          projectId,
          title: "Failing",
          status: "failed",
          latestRunId: RunId.make("run:restart-0"),
          lastError: "Provider failed",
          updatedAt: WATCHDOG_NOW,
        });
        const mutedShell = makeThreadShell({
          id: mutedId,
          projectId,
          title: "Muted",
          status: "running",
          updatedAt: WATCHDOG_NOW,
        });
        const settings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          botEnabled: true,
          botThreadId,
          botGlobalSupervision: true,
          botAutoRemediate: true,
        };
        const fixture1 = makeWatchdogTestLayer({
          baseDir,
          settings,
          shells: [botShell, failingShell, mutedShell],
        });
        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            yield* watchdog.handleThreadMilestone(
              makeSettledMilestone({
                threadId: failingId,
                projectId,
                runId: RunId.make(`run:restart-${attempt}`),
                outcome: "failed",
              }),
            );
          }
          yield* watchdog.performAction({
            threadId: mutedId,
            action: "mute",
            durationMinutes: 30,
          });
          const state = yield* fileSystem.readFileString(
            `${baseDir}/scratch/bot/watchdog-state.json`,
          );
          assert.include(state, String(failingId));
          assert.include(state, String(mutedId));
        }).pipe(Effect.provide(fixture1.layer));

        const fixture2 = makeWatchdogTestLayer({
          baseDir,
          settings,
          shells: [botShell, failingShell, mutedShell],
        });
        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          const snapshot = yield* watchdog.getSnapshot();
          const failing = snapshot.targets.find((target) => target.threadId === failingId);
          assert.equal(failing?.circuitState, "open");
          assert.equal(failing?.healthStatus, "circuit_open");
          const muted = snapshot.targets.find((target) => target.threadId === mutedId);
          assert.equal(muted?.healthStatus, "muted");
          assert.isNotNull(muted?.mutedUntil);
          assert.isTrue(yield* watchdog.isCircuitOpen(failingId));
          assert.isTrue(yield* watchdog.isMuted(mutedId));

          // Once a mute expires, a completed run must clear the stale mute instead of skipping reset.
          yield* TestClock.adjust("31 minutes");
          yield* watchdog.handleThreadMilestone(
            makeSettledMilestone({
              threadId: mutedId,
              projectId,
              runId: RunId.make("run:muted-expired-done"),
              outcome: "completed",
            }),
          );
          const unmuted = (yield* watchdog.getSnapshot()).targets.find(
            (target) => target.threadId === mutedId,
          );
          assert.equal(unmuted?.healthStatus, "healthy");
          assert.isNull(unmuted?.mutedUntil);
        }).pipe(Effect.provide(fixture2.layer));

        const resetThreadId = ThreadId.make("thread:watchdog-reset-noop");
        const resetShell = makeThreadShell({
          id: resetThreadId,
          projectId,
          title: "Reset",
          status: "failed",
          latestRunId: RunId.make("run:reset-0"),
          lastError: "Provider failed",
          updatedAt: WATCHDOG_NOW,
        });
        const done = yield* Deferred.make<void>();
        const resetFixture = makeWatchdogTestLayer({
          baseDir: resetBaseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
            botGlobalSupervision: true,
            botAutoRemediate: true,
          },
          shells: [botShell, resetShell],
          domainEvents: Stream.fromIterable([
            makeRunUpdatedEvent({ threadId: resetThreadId, status: "completed" }),
          ]).pipe(
            Stream.concat(Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain)),
          ),
        });
        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            yield* watchdog.handleThreadMilestone(
              makeSettledMilestone({
                threadId: resetThreadId,
                projectId,
                runId: RunId.make(`run:reset-${attempt}`),
                outcome: "failed",
              }),
            );
          }
          const beforeReset = yield* watchdog.getSnapshot();
          assert.equal(
            beforeReset.logs.filter((entry) => entry.action === "circuit_reset").length,
            0,
          );
          yield* watchdog.handleThreadMilestone(
            makeSettledMilestone({
              threadId: resetThreadId,
              projectId,
              runId: RunId.make("run:reset-done"),
              outcome: "completed",
            }),
          );
          let resets = (yield* watchdog.getSnapshot()).logs.filter(
            (entry) => entry.action === "circuit_reset",
          );
          assert.lengthOf(resets, 1);

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* watchdog.start();
              yield* Deferred.await(done);
            }),
          );
          resets = (yield* watchdog.getSnapshot()).logs.filter(
            (entry) => entry.action === "circuit_reset",
          );
          assert.lengthOf(resets, 1);
        }).pipe(Effect.provide(resetFixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
