// @effect-diagnostics nodeBuiltinImport:off -- The release CLI reads its thread bindings from SQLite.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeFSP from "node:fs/promises";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  OPTION_NOT_SUPPORTED_FAILURE_CODE,
  ProviderOptionSelectionError,
} from "@t3tools/provider-core/server/failure";
import * as AccountRouting from "./AccountRouting.ts";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSkillsTestkit from "../provider/ProviderSkills.testkit.ts";
import * as ProviderSkills from "../provider/ProviderSkills.ts";
import {
  serializeAssistantCitation,
  expandAssistantCitationsForProvider,
} from "@t3tools/shared/assistantCitations";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import { makeFixtureDirectory, removeFixtureDirectory } from "../testUtils/fixtureDirectory.ts";
import {
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  ProjectId,
  GuestMessageId,
  GuestShareId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  AUTH_REFRESH_FAILED_FAILURE_CODE,
  ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { AwakeSinceWake } from "@t3tools/shared/AwakeTime";
import { gitOutputLine } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Command } from "effect/cli";

import { threadCommand } from "../cli/thread.ts";
import * as ServerConfig from "../config.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import {
  decodeReleaseRequest,
  listWorktreeBackups,
  queueWorktreeRelease,
  releaseHold,
  releasePath,
  restoreStagedWindowsCheckout,
} from "../workspace/worktreeRelease.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
  withWorkspaceProcessStart,
} from "../workspace/workspaceLease.ts";
import {
  getWorkspaceInDatabase,
  queueReleaseInDatabase,
  releaseDigest,
  rememberBackupInDatabase,
  setReleaseStageInDatabase,
  validateRequest,
  type ReleaseStage,
  type WorkspaceState,
} from "../workspace/WorktreeOwnershipStore.ts";
import { WORKTREE_OWNERSHIP_SCHEMA_SQL } from "../persistence/CodeShipMigrations/078_WorktreeOwnership.ts";
import {
  sealSetupMarkers,
  sealSetupTrees,
  setupFileStamp,
  writeSetupProof,
} from "../../../../scripts/lib/worktree-setup-proof.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as WorkspaceGuard from "../workspace/WorkspaceGuard.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  familyHookOperation,
  pendingFamilyCheckoutHook,
  runningFamilyCheckoutHook,
} from "../vcs/familyWorktreeCheckout.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { prepareLinkedWorktreeRemoval, windowsRemovalStage } from "../vcs/worktreeRemoval.ts";
import { layerNoTaskFolders, layerRealGit } from "./ProviderTurnStartService.testkit.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import * as ServerSettings from "../serverSettings.ts";
import { AutoQuotaRouting, QuotaRouteUnavailable } from "./AutoQuotaRouting.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { withInlineContext } from "./ContextHandoffDelivery.ts";
import {
  RESTART_RESEND_NOTE,
  type RestartRetryDelivery,
  restartCancelledBackgroundWorkNote,
  restartDelegatedTasksNote,
  restartRetryNoticeId,
} from "./RestartBackgroundNote.ts";
import { CONTINUE_PROMPT } from "./RestartContinuation.ts";
import * as EventSink from "./EventSink.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeAppendSystemPromptMissingValueError,
  ClaudeMcpRegistrationTimeoutError,
} from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import { ClaudeSettingsResolveError } from "../provider/Drivers/ClaudeSettingsCascade.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import { sleepingTestClock } from "./testkit/DeterministicRuntime.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);
const decodeCommand = Schema.decodeEffect(OrchestrationV2Command);
const encodeShellBranch = Schema.encodeEffect(OrchestrationV2ThreadShell.fields.branch);
const decodeAppBranch = Schema.decodeEffect(OrchestrationV2AppThread.fields.branch);

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
const initOwnershipDb = Effect.fn("test.initOwnershipDb")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, "statev2.sqlite");
  yield* Effect.acquireUseRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
    (db) =>
      Effect.sync(() => {
        for (const stmt of WORKTREE_OWNERSHIP_SCHEMA_SQL) db.exec(stmt);
      }),
    (db) => Effect.sync(() => db.close()),
  );
  return dbPath;
});

const seedReleaseStageInDatabase = Effect.fn("test.seedReleaseStageInDatabase")(function* (
  dbPath: string,
  input: {
    readonly worktreePath: string;
    readonly state: WorkspaceState;
    readonly releaseStage: ReleaseStage | null;
    readonly request: Parameters<typeof validateRequest>[0];
    readonly requestJson?: string;
  },
) {
  const validated = yield* validateRequest(input.request);
  const body = input.requestJson ?? JSON.stringify(validated);
  yield* queueReleaseInDatabase(dbPath, validated, body);
  if (input.state !== "active" || input.releaseStage !== "queued") {
    yield* setReleaseStageInDatabase(dbPath, {
      worktreePath: input.worktreePath,
      state: input.state,
      releaseStage: input.releaseStage,
      requestJson: body,
    });
  }
  return body;
});

const layerWorktreeLocation = (
  worktreesDir = managedWorktreesDir,
  skillFailure?: ProviderSkills.ProviderSkillInvocationError,
  pathLayer: Layer.Layer<Path.Path> = Path.layer,
  stateDir = `${worktreesDir}/../state`,
) =>
  Layer.mergeAll(
    pathLayer,
    Layer.mock(ServerConfig.ServerConfig)({
      worktreesDir,
      stateDir,
      dbPath: `${stateDir}/statev2.sqlite`,
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest({
      providerInstances: {
        [ProviderInstanceId.make("codex-personal")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
        },
        [ProviderInstanceId.make("codex-other")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
        },
        [ProviderInstanceId.make("claude_work")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
        },
      },
    }),
    skillFailure === undefined
      ? ProviderSkillsTestkit.layer
      : Layer.mock(ProviderSkills.ProviderSkills)({
          expandSkillMentions: () => Effect.fail(skillFailure),
        }),
  );

/** What an adapter fails with when this account may not replay a conversation's history. */
const foreignHistoryCause = () =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver: ProviderDriverKind.make("claudeAgent"),
    reason: "history_from_another_account",
    detail: "The session holds another account's thinking.",
  });

const gitSync = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const makeGitProject = (workspaceRoot: string) => {
  gitSync(workspaceRoot, ["init", "-q", "-b", "main"]);
  gitSync(workspaceRoot, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "base",
  ]);
};
// The workspace guard only accepts a real linked checkout of the project as live.
const addLiveWorktree = (workspaceRoot: string, worktreePath: string) =>
  Effect.sync(() =>
    gitSync(workspaceRoot, ["worktree", "add", "-q", "-f", "--detach", worktreePath]),
  );

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly manualContinuation?: boolean;
  readonly automaticContinuation?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly nativeGoals?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly exposesNativeTurnId?: boolean;
  readonly goalDriver?: "opencode" | "antigravity";
  readonly worktreePath?: string;
  readonly branch?: string | null;
  readonly requireWorkspaceOnOpen?: boolean;
  readonly worktreesDir?: string;
  readonly stateDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly gitWorkflowMock?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  /** Runs the real workspace guard over the mocked Git workflow instead of the no-op one. */
  readonly realGuard?: boolean;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly recreatedBeforeDispatch?: boolean;
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  readonly createdBy?: "agent" | "system";
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  readonly skillFailure?: ProviderSkills.ProviderSkillInvocationError;
  readonly ensureThreadFailure?: unknown;
  readonly retryAuto?: AutoQuotaRouting["Service"]["select"];
  readonly historyReadFailureAfterFallback?: unknown;
  readonly resumeThread?: ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"];
  readonly hostLoadPerCpu?: number;
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterV2Error;
  /** Whether another session of this server let go of the native thread when asked. */
  readonly releaseProviderThreadElsewhere?: ProviderSessionManager.ProviderSessionManagerV2["Service"]["releaseProviderThreadElsewhere"];
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly beforeOpenFailure?: () => void;
  readonly writeFailure?: unknown;
  readonly failReadsAfterRunning?: boolean;
  readonly missingProviderSession?: boolean;
  readonly recoveryReadFailure?: string;
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly differentThread?: boolean;
    readonly liveSession?: boolean;
    /** `true` fails the interrupt; an object is the cause it fails with. */
    readonly interruptFailure?: true | { readonly status: number };
    readonly interruptCurrentRun?: boolean;
    /** Puts the running turn on an attempt a steering restart superseded. */
    readonly supersededTurn?: boolean;
  };
  /**
   * A side chat whose context targets this run, an earlier run that failed or was cancelled before
   * the provider, or an earlier run that delivered it. `nativeForkFrom` plans a native fork of the
   * parent. `switchedProvider` puts the earlier run and its context on another provider thread.
   */
  readonly sideChat?: {
    readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
    readonly unsentResume?: boolean;
    readonly repeatedResume?: boolean;
    readonly acceptedResume?: boolean;
    readonly restartedResume?: boolean;
    readonly nativeForkFrom?: "idle" | "busy";
    readonly sourceBoundary?: "native" | "synthetic";
    readonly sourceRolledBack?: boolean;
    /** The provider refuses to copy the parent's native history to this account. */
    readonly forkRefused?: boolean;
    readonly switchedProvider?: boolean;
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
  /** Opens a session and starts an ordinary provider turn, like a prompt. */
  readonly nativeTurn?: boolean;
  readonly quotaAwareAuto?: boolean;
  /** The thread is a delegated task's child. */
  readonly delegatedChild?: boolean;
  /** The thread is a delegated review pinned to this commit, and the run owes its verdict. */
  readonly pinnedReviewHead?: string;
  readonly pinnedReviewPath?: string;
  readonly pinnedReviewWorktree?: true;
  /** The thread runs a review a linked environment delegated here, pinned to this commit. */
  readonly linkedReviewHead?: string;
  readonly reviewCheckoutProblem?: WorkspaceGuard.WorkspaceGuard["Service"]["reviewCheckoutProblem"];
  /** The thread is an assignment-isolated review. */
  readonly reviewAssignment?: boolean;
  /** A restart cut this run before its provider turn was recorded, and it starts again. */
  readonly restartRetry?: RestartRetryDelivery;
  /** The thread's provider session was already running when this turn started. */
  readonly sessionLive?: boolean;
  /** Account routing says this turn would spend prepaid credits the user did not allow it. */
  readonly creditRefusal?: AccountRouting.CreditRefusal;
  readonly activeTerminalWorkspaces?: ReadonlyArray<string>;
  readonly activeCommandCwds?: ReadonlyArray<string>;
  readonly occupiedWorkspaces?: ReadonlyArray<string>;
}) {
  const settledRuns: Array<string> = [];
  const recordedSilentRefusals: Array<
    Parameters<ProjectionStore.ProjectionStoreV2Shape["recordUsageLimitRefusal"]>[0]
  > = [];
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make("message-native-account-command");
  const reviewTaskId = NodeId.make("review-task");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.automaticContinuation
      ? { automaticContinuationOfRunId: RunId.make("stopped-run") }
      : {}),
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    ...(input.pinnedReviewHead === undefined && input.linkedReviewHead === undefined
      ? {}
      : { outputSchema: { type: "object" } }),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: {
      instanceId: newInstanceId,
      model: "gpt-5.4",
      ...(input.quotaAwareAuto ? { quotaAwareAuto: true } : {}),
    },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make(
      input.nativeGoals === undefined ? "codex" : (input.goalDriver ?? "opencode"),
    ),
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession === true ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === undefined ? "web" : "mcp",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-native-account-command"),
      runtimeMode: "full-access",
      interactionMode: "default",
      branch:
        input.branch !== undefined
          ? input.branch
          : input.worktreePath === undefined
            ? null
            : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage: input.delegatedChild
        ? {
            parentThreadId: ThreadId.make("thread-parent"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("thread-parent"),
          }
        : { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      ...(input.reviewAssignment ? { reviewAssignment: { handle: "assignment-1" } } : {}),
      ...(input.pinnedReviewHead === undefined
        ? {}
        : { forkedFrom: { type: "node", nodeId: reviewTaskId } }),
      ...(input.linkedReviewHead === undefined
        ? {}
        : {
            delegatedFrom: {
              environmentId: EnvironmentId.make("environment-laptop"),
              threadId: ThreadId.make("thread-laptop-parent"),
              title: "Laptop parent",
              reviewHead: input.linkedReviewHead,
            },
          }),
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems:
      input.restartRetry === undefined
        ? []
        : [
            {
              id: restartRetryNoticeId(runId, 1, input.restartRetry),
              type: "system_notice",
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "Message sent again",
              message: "T3.CodeShip restarted, so it sent this message again.",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          ],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const parentProviderTurn = (ordinal: number, attemptRunId: RunId) => ({
    attempt: {
      ...projection.attempts[0]!,
      id: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      runId: attemptRunId,
      providerThreadId: parentProviderThread.id,
      status: "completed" as const,
    },
    turn: {
      id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
      providerThreadId: parentProviderThread.id,
      nodeId: rootNodeId,
      runAttemptId: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      nativeTurnRef:
        ordinal === 1 && input.sideChat?.sourceBoundary === "synthetic"
          ? null
          : {
              driver: providerThread.driver,
              nativeId: `side-chat-parent-native-turn-${ordinal}`,
              strength: "strong" as const,
            },
      ordinal,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    },
  });
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [
    parentProviderTurn(1, parentRunId),
    parentProviderTurn(2, parentRolledBackRunId),
  ];
  const parentRecords = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...run,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status:
          input.sideChat?.sourceRolledBack === true
            ? ("rolled_back" as const)
            : ("completed" as const),
        completedAt: now,
      },
      {
        ...run,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back" as const,
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...run,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };
  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        runtimeMode: input.sideChat.threadRuntimeMode ?? "full-access",
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...run,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                ...(input.sideChat.switchedProvider
                  ? { providerThreadId: oldProviderThreadId }
                  : {}),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              run,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.sideChat.switchedProvider
            ? oldProviderThreadId
            : providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
  }
  if (input.sideChat?.unsentResume) {
    const originalMessageId = MessageId.make("original-unsent-message");
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: RunId.make("stopped-run"),
          manualContinuationOfRunId: undefined,
          userMessageId: originalMessageId,
          status: "interrupted",
          ordinal: 1,
        },
        ...projection.runs,
      ],
      messages: [
        { ...message, id: originalMessageId, text: "Original request" },
        ...projection.messages,
      ],
    };
  }
  if (input.sideChat?.repeatedResume) {
    const retry = RunId.make("stopped-resume");
    projection = {
      ...projection,
      runs: projection.runs
        .map((r) => (r.id === runId ? { ...r, manualContinuationOfRunId: retry } : r))
        .concat({
          ...run,
          id: retry,
          manualContinuationOfRunId: RunId.make("stopped-run"),
          status: "interrupted",
        }),
    };
  }
  if (input.sideChat?.acceptedResume) {
    const acceptedId = RunAttemptId.make("accepted-original");
    projection = {
      ...projection,
      attempts: [
        ...projection.attempts,
        {
          ...projection.attempts[0]!,
          id: acceptedId,
          runId: RunId.make("stopped-run"),
          providerThreadId: oldProviderThreadId,
          status: "interrupted",
        },
        ...(input.sideChat.restartedResume
          ? [
              {
                ...projection.attempts[0]!,
                id: RunAttemptId.make("unaccepted-replacement"),
                runId: RunId.make("stopped-run"),
                attemptOrdinal: 2,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
              },
            ]
          : []),
      ],
      providerTurns: [
        ...projection.providerTurns,
        {
          id: ProviderTurnId.make("accepted-original-turn"),
          runAttemptId: acceptedId,
          providerThreadId: oldProviderThreadId,
          nodeId: rootNodeId,
          ordinal: 1,
          nativeTurnRef: null,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      ],
    };
  }
  const resumesNativeThread =
    "historyReadFailureAfterFallback" in input ||
    input.resumeThread !== undefined ||
    "resumeFailure" in input;
  if (resumesNativeThread) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const previousRunId = RunId.make("previous-failed-run");
    const previousAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const previousProviderThreadId = input.previousTurn.differentThread
      ? oldProviderThreadId
      : providerThreadId;
    projection = {
      ...projection,
      attempts: [
        {
          id: previousAttemptId,
          runId: previousRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId: previousProviderThreadId,
          providerTurnId: null,
          reason: "initial",
          status: input.previousTurn.supersededTurn === true ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: steeredAttemptId,
                runId: previousRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId: previousProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...run,
          id: previousRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId:
            input.previousTurn.supersededTurn === true
              ? NodeId.make("previous-steered-root")
              : NodeId.make("previous-root"),
          activeAttemptId:
            input.previousTurn.supersededTurn === true ? steeredAttemptId : previousAttemptId,
          providerThreadId: previousProviderThreadId,
          completedAt: now,
        },
        run,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        // The steered attempt reached the provider once; only the earlier attempt's
        // turn is still running when the run was interrupted.
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId: previousProviderThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId: previousProviderThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: previousAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
      turnItems: [
        ...projection.turnItems,
        {
          id: TurnItemId.make("previous-tool-call"),
          type: "dynamic_tool",
          threadId,
          runId: previousRunId,
          nodeId: NodeId.make("previous-root"),
          providerThreadId: previousProviderThreadId,
          providerTurnId: previousTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: "Hand off to a worktree",
          toolName: "mcp__t3-code__t3_worktree_handoff",
          input: {},
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      ],
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause:
            input.previousTurn.interruptFailure === true
              ? "provider interrupt failed"
              : input.previousTurn.interruptFailure,
        });
      }
      providerBusy = false;
      if (input.previousTurn?.interruptCurrentRun) interruptRun();
    }),
  );
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: newInstanceId,
    status: "ready",
    cwd: "/tmp/native-account-command",
    model: null,
    capabilities: {
      ...CodexProviderCapabilitiesV2,
      threads: {
        ...CodexProviderCapabilitiesV2.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilitiesV2.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilitiesV2.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread:
      input.resumeThread ??
      (() =>
        Effect.fail(
          input.resumeFailure ??
            new ProviderAdapter.ProviderAdapterEventStreamError({
              driver: providerThread.driver,
              providerSessionId,
              cause: "native thread is gone",
            }),
        )),
    ensureThread: fallbackEnsureThread,
  };
  const startTurn = vi.fn((_turn: ProviderAdapter.ProviderAdapterV2TurnInput) => Effect.void);
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"]>(() =>
    input.sideChat?.forkRefused === true
      ? Effect.fail(
          new ProviderAdapter.ProviderAdapterForkThreadError({
            driver: providerThread.driver,
            providerThreadId,
            cause: foreignHistoryCause(),
          }),
        )
      : Effect.succeed(sideChatThread),
  );
  const sideChatSession = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(sideChatThread),
    resumeThread: () => Effect.succeed(sideChatThread),
    forkThread,
    startTurn,
    resumeTurn: input.nativeResumeUnsupported
      ? undefined
      : (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
          startTurn(ProviderAdapter.resumeTurnInput(input)),
  };
  const releaseIfSilent = vi.fn<
    ProviderSessionManager.ProviderSessionManagerV2Shape["releaseIfSilent"]
  >(() => Effect.succeed(true));
  const open = vi.fn(
    (openInput?: { readonly runtimePolicy?: { readonly cwd?: string | null } }) => {
      const baseOpen =
        input.sideChat !== undefined
          ? Effect.succeed(sideChatSession as never)
          : input.nativeTurn === true
            ? Effect.succeed({
                driver: providerThread.driver,
                providerSession,
                ensureThread: () => Effect.succeed(providerThread),
                resumeThread: (
                  input: Parameters<
                    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
                  >[0],
                ) => Effect.succeed(input.providerThread),
                startTurn,
              } as never)
            : input.interruptOpen === true
              ? Effect.interrupt
              : resumesNativeThread
                ? Effect.succeed(resumeFallbackSession as never)
                : "ensureThreadFailure" in input
                  ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
                  : "openFailure" in input
                    ? Effect.sync(() => {
                        if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                        input.beforeOpenFailure?.();
                      }).pipe(
                        Effect.andThen(
                          Effect.fail(
                            new ProviderSessionManager.ProviderSessionOpenError({
                              instanceId: newInstanceId,
                              providerSessionId,
                              cause: input.openFailure,
                            }),
                          ),
                        ),
                      )
                    : input.failReadsAfterRunning === true || input.previousTurn !== undefined
                      ? Effect.succeed({
                          driver: providerThread.driver,
                          providerSession,
                          ensureThread: () => Effect.succeed(providerThread),
                          resumeThread: () => Effect.succeed(projection.providerThreads[0]),
                        } as never)
                      : Effect.die("A local command must not open a native session.");
      const cwd = openInput?.runtimePolicy?.cwd;
      if (input.requireWorkspaceOnOpen !== true || input.fileSystem === undefined || cwd == null) {
        return baseOpen;
      }
      return input.fileSystem.stat(cwd).pipe(
        Effect.matchEffect({
          onFailure: () =>
            Effect.fail(
              new ProviderSessionManager.ProviderSessionOpenError({
                instanceId: newInstanceId,
                providerSessionId,
                cause: new ProviderWorkspaceMissingError({ threadId, cwd }),
              }),
            ),
          onSuccess: (info) =>
            info.type === "Directory"
              ? baseOpen
              : Effect.fail(
                  new ProviderSessionManager.ProviderSessionOpenError({
                    instanceId: newInstanceId,
                    providerSessionId,
                    cause: new ProviderWorkspaceMissingError({ threadId, cwd }),
                  }),
                ),
        }),
      );
    },
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.sideChat !== undefined || input.nativeTurn === true
      ? Effect.gen(function* () {
          const turn = yield* runInput.prepareTurn!(
            {
              ...runInput,
              ...(runInput.run.restartContinuationOfRunId === undefined
                ? {}
                : { restartContinuationOfRunId: runInput.run.restartContinuationOfRunId }),
            } as never,
            false,
          );
          yield* (
            turn.turnInput.resume === true
              ? runInput.session.resumeTurn!({
                  ...turn.turnInput,
                  messageId: turn.turnInput.message.messageId,
                } as never)
              : runInput.session.startTurn(turn.turnInput)
          ).pipe(Effect.tapError(turn.notAccepted), Effect.andThen(turn.accepted));
        }).pipe(Effect.orDie)
      : input.failReadsAfterRunning === true || input.previousTurn !== undefined
        ? Effect.suspend(() =>
            providerBusy ? Effect.die("The previous provider turn is still running.") : Effect.void,
          )
        : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? Effect.succeed(true)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ events: incoming, activeAttemptId, expectedStatus }) =>
      "writeFailure" in input
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.sync(() => {
            const current = projection.runs.find((candidate) => candidate.id === runId);
            const committed =
              current !== undefined &&
              current.activeAttemptId === activeAttemptId &&
              current.status === expectedStatus;
            if (committed) {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
            }
            return { committed, storedEvents: [] };
          }),
  );
  const resolveRuntimePolicy = vi.fn<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>(({ thread }) =>
    Effect.succeed({
      cwd: thread.worktreePath ?? "/tmp/native-account-command",
      runtimeMode: thread.runtimeMode,
    } as never),
  );
  const getProject = vi.fn<ProjectService.ProjectService["Service"]["getById"]>(() =>
    Effect.succeedSome({
      workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
    } as never),
  );
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(
      input.pinnedReviewHead !== undefined && id === ThreadId.make("thread-parent")
        ? ({
            ...parentRecords,
            subagents: [
              {
                id: reviewTaskId,
                review: {
                  subject: {
                    head: input.pinnedReviewHead,
                    path: input.pinnedReviewPath,
                    pinnedWorktree: input.pinnedReviewWorktree,
                  },
                },
              },
            ],
          } as never)
        : id === parentThreadId
          ? parentRecords
          : projection,
    ),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.sideChat?.nativeForkFrom === undefined
      ? Effect.die("history read must fail first")
      : Effect.succeed({
          ...handoff,
          id: ContextHandoffId.make("side-chat-fork-context"),
          createdByProviderInstanceId: handoff.toProviderInstanceId,
          status: "ready",
          summaryMessageId: null,
          summaryText: "PARENT_HISTORY",
          updatedAt: handoff.createdAt,
        }),
  );
  const getTurnStartContext = vi.fn(() =>
    Effect.succeed({
      ...projection,
      hasConversation: projection.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
      ),
    }),
  );
  const getRuntimeRecoveryProjection = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getRuntimeRecoveryProjection"]
  >(() =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : Effect.as(failReadIfRunning, {
          ...projection,
          hasConversation: projection.messages.some(
            (m) =>
              m.role === "user" &&
              (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
          ),
        }),
  );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  const recreatedBeforeDispatch = { pending: input.recreatedBeforeDispatch === true };
  const gitWorkflowLayer =
    input.gitWorkflow === undefined
      ? Layer.mock(GitWorkflow.GitWorkflowService)(
          input.gitWorkflowMock ?? {
            pruneWorktrees: () => Effect.void,
            listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
            currentBranch: () => Effect.succeed("feature/restore"),
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            createWorktree,
          },
        )
      : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow);
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provideMerge(WorktreeSetupTracker.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff,
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        IdAllocator.layer,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        layerNoTaskFolders,
        Layer.effect(
          WorkspaceGuard.WorkspaceGuard,
          Effect.gen(function* () {
            const guard = yield* WorkspaceGuard.WorkspaceGuard;
            return {
              ...guard,
              ...(input.reviewCheckoutProblem === undefined
                ? {}
                : { reviewCheckoutProblem: input.reviewCheckoutProblem }),
              takeRecreated: () =>
                Effect.sync(() => {
                  if (!recreatedBeforeDispatch.pending || input.worktreePath === undefined) return;
                  recreatedBeforeDispatch.pending = false;
                  return {
                    project: {
                      workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
                    } as never,
                    worktreePath: input.worktreePath,
                    notice: undefined,
                  };
                }),
            };
          }),
        ).pipe(
          Layer.provide(
            input.gitWorkflow === undefined && !input.realGuard
              ? WorkspaceGuard.layerNoop
              : WorkspaceGuard.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      gitWorkflowLayer,
                      GitVcsDriver.layer.pipe(
                        Layer.provide(
                          ServerConfig.layerTest(process.cwd(), { prefix: "t3-guard-git-" }),
                        ),
                        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                      ),
                      layerNoTaskFolders,
                      Layer.mock(ProjectService.ProjectService)({ getById: getProject }),
                      input.fileSystem === undefined
                        ? NodeServices.layer
                        : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
                    ),
                  ),
                ),
          ),
          Layer.provide(
            layerWorktreeLocation(input.worktreesDir, undefined, NodePath.layer, input.stateDir),
          ),
        ),
        layerWorktreeLocation(
          input.worktreesDir,
          input.skillFailure,
          NodePath.layer,
          input.stateDir,
        ),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([ProviderInstanceId.make("claude_work")]),
        }),
        input.retryAuto === undefined
          ? Layer.empty
          : Layer.mock(AutoQuotaRouting)({
              select: input.retryAuto,
              withAdmission: (effect) => effect,
            }),
        input.creditRefusal === undefined
          ? Layer.empty
          : Layer.mock(AccountRouting.AccountRouting)({
              creditRefusal: () => Effect.succeed(input.creditRefusal ?? null),
            }),
        layerNoTaskFolders,
        input.fileSystem === undefined
          ? FileSystem.layerNoop({
              exists: (target) =>
                Effect.succeed(!target.endsWith(ServerConfig.WORKTREE_RELEASE_DIRECTORY)),
            })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        gitWorkflowLayer,
        Layer.mock(ProjectService.ProjectService)({ getById: getProject }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          recordUsageLimitRefusal: (entry) =>
            Effect.sync(() => {
              recordedSilentRefusals.push(entry);
            }),
          getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((run) => run.id)),
          listActiveCommandCwds: () => Effect.succeed(input.activeCommandCwds ?? []),
          getThreadRecords,
          getTurnStartContext,
          getRuntimeRecoveryProjection,
          getRun,
          getTurnStartHistory: () =>
            input.sideChat !== undefined || input.previousTurn !== undefined
              ? Effect.succeed([])
              : Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId,
                    cause: input.historyReadFailureAfterFallback,
                  }),
                ),
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          activeWorkspaces: Effect.succeed(input.activeTerminalWorkspaces ?? []),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          occupiedWorkspaces: Effect.succeed(input.occupiedWorkspaces ?? []),
          open,
          releaseIfSilent,
          releaseProviderThreadElsewhere:
            input.releaseProviderThreadElsewhere ?? (() => Effect.succeed(false)),
          isLive: () => Effect.succeed(input.sessionLive === true),
          get: () =>
            Effect.succeed(
              input.previousTurn?.liveSession === false
                ? Option.none()
                : Option.some({
                    driver: providerThread.driver,
                    providerSessionId,
                    interruptTurn,
                  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            ),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
      ),
    ),
  );
  return {
    layer,
    interruptRun,
    settledRuns,
    recordedSilentRefusals,
    getProject,
    getThreadRecords,
    getTurnStartContext,
    getRuntimeRecoveryProjection,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    open,
    freshThread: fallbackEnsureThread,
    releaseIfSilent,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    forkThread,
    prepareProviderHandoff,
    interruptTurn,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    providerSessionId,
    projection: () => projection,
    withRuntime: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(layer)),
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(
        ProviderTurnStart.HostLoadPerCpu,
        Effect.succeed(input.hostLoadPerCpu ?? 0),
      ),
    ),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
  };
}

function layerStartEffectWorker(
  harness: ReturnType<typeof makeLocalCommandHarness>,
  control: Partial<ProviderTurnControlService.ProviderTurnControlServiceV2["Service"]> = {},
) {
  const executor = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)(control),
        Layer.mock(RunFinalizationService.RunFinalizationService)({}),
        Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
        Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
        Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest(),
      ),
    ),
  );
  return EffectWorker.layerWithOptions({ maxAttempts: 2 }).pipe(
    Layer.provideMerge(
      Layer.merge(executor, EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );
}

const enqueueStart = (
  projection: OrchestrationV2ThreadProjection,
  request?: EffectOutbox.OrchestrationEffectRequestV2,
) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const run = projection.runs.at(-1)!;
    yield* outbox.enqueue([
      {
        id: "effect:failed-start",
        commandId: CommandId.make("command:failed-start"),
        threadId: run.threadId,
        request: request ?? { type: "provider-turn.start", runId: run.id },
      },
    ]);
    return { storedEffect: outbox.get("effect:failed-start").pipe(Effect.map(Option.getOrThrow)) };
  });

effectIt.effect(
  "settles an exhausted start effect without claiming an external turn stopped",
  () => {
    const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
    const projection = harness.projection();
    const previousAttempt = {
      ...projection.attempts[0]!,
      id: RunAttemptId.make("superseded-attempt"),
      rootNodeId: NodeId.make("superseded-root"),
      status: "superseded" as const,
    };
    const externalTurn = {
      id: ProviderTurnId.make("still-running-provider-turn"),
      providerThreadId: projection.providerThreads[0]!.id,
      nodeId: previousAttempt.rootNodeId,
      runAttemptId: previousAttempt.id,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: projection.updatedAt,
      completedAt: null,
    };
    harness.setProjection({
      ...projection,
      attempts: [
        previousAttempt,
        { ...projection.attempts[0]!, attemptOrdinal: 2, reason: "steering_restart" },
      ],
      providerTurns: [externalTurn],
    });

    return Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { storedEffect } = yield* enqueueStart(harness.projection());
      expect(yield* worker.drain()).toBe(1);
      expect(yield* storedEffect).toMatchObject({ status: "pending", attemptCount: 1 });
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");
      expect(harness.events).toEqual([]);

      yield* TestClock.adjust("100 millis");
      expect(yield* worker.drain()).toBe(1);
      expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 2 });
      expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().attempts.at(-1)).toMatchObject({
        status: "failed",
        startedAt: null,
      });
      expect(harness.projection().nodes[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          title: "Turn failed to start",
          failure: {
            class: "unknown",
            message:
              "T3.CodeShip could not start this turn. Send the message again; if it keeps failing, check the server logs.",
          },
        },
      ]);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().providerTurns).toEqual([externalTurn]);
    }).pipe(Effect.provide(layerStartEffectWorker(harness)));
  },
);

effectIt.effect("retries a failed settlement past the start budget until it is persisted", () => {
  const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
  harness.writeIfRunCurrent.mockImplementationOnce(({ events }) =>
    Effect.fail(
      new EventSink.EventSinkWriteError({
        eventCount: events.length,
        cause: "storage unavailable",
      }),
    ),
  );

  return Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const { storedEffect } = yield* enqueueStart(harness.projection());
    yield* worker.drain();
    yield* TestClock.adjust("100 millis");
    expect(yield* worker.drain()).toBe(1);
    expect(yield* storedEffect).toMatchObject({ status: "pending", attemptCount: 2 });
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);

    yield* TestClock.adjust("200 millis");
    expect(yield* worker.drain()).toBe(1);
    expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 3 });
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toHaveLength(1);
  }).pipe(Effect.provide(layerStartEffectWorker(harness)));
});

effectIt.effect.each(["interrupt", "start"] as const)(
  "keeps a failed restart %s separate from starting-run settlement",
  (stage) => {
    const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
    const projection = harness.projection();
    const run = projection.runs.at(-1)!;
    const providerTurnId = ProviderTurnId.make("restart-interrupted-turn");
    return Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { storedEffect } = yield* enqueueStart(projection, {
        type: "provider-turn.restart",
        runId: run.id,
        providerSessionId: ProviderSessionId.make("restart-interrupted-session"),
        providerThreadId: projection.providerThreads[0]!.id,
        providerTurnId,
        interruptedAttemptId: RunAttemptId.make("restart-interrupted-attempt"),
      });
      yield* worker.drain();
      yield* TestClock.adjust("100 millis");
      expect(yield* worker.drain()).toBe(1);
      if (stage === "interrupt") {
        yield* TestClock.adjust("200 millis");
        expect(yield* worker.drain()).toBe(1);
        expect(yield* storedEffect).toMatchObject({ status: "pending", attemptCount: 3 });
        expect(harness.projection().runs.at(-1)?.status).toBe("starting");
        expect(harness.events).toEqual([]);
        expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
      } else {
        expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 2 });
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          { type: "error", title: "Turn failed to start" },
        ]);
      }
    }).pipe(
      Effect.provide(
        layerStartEffectWorker(harness, {
          interruptAndAwaitTerminal: () =>
            stage === "interrupt"
              ? Effect.fail(
                  new ProviderTurnControlService.ProviderTurnControlError({
                    threadId: run.threadId,
                    operation: "restart",
                    providerTurnId,
                    cause: "provider interrupt failed",
                  }),
                )
              : Effect.void,
        }),
      ),
    );
  },
);

effectIt.effect.each(["Stop", "a replacement attempt"] as const)(
  "does not overwrite %s committed during the final start failure write",
  (change) => {
    const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
    const write = harness.writeIfRunCurrent.getMockImplementation()!;
    let protectedProjection = harness.projection();
    harness.writeIfRunCurrent.mockImplementationOnce((input) =>
      Effect.suspend(() => {
        const projection = harness.projection();
        if (change === "Stop") harness.interruptRun();
        else {
          harness.setProjection({
            ...projection,
            runs: projection.runs.map((run) => ({
              ...run,
              activeAttemptId: RunAttemptId.make("replacement-attempt"),
              rootNodeId: NodeId.make("replacement-root"),
            })),
          });
        }
        protectedProjection = harness.projection();
        return write(input);
      }),
    );

    return Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { storedEffect } = yield* enqueueStart(harness.projection());
      yield* worker.drain();
      yield* TestClock.adjust("100 millis");
      expect(yield* worker.drain()).toBe(1);
      expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
      expect(harness.projection()).toEqual(protectedProjection);
      expect(harness.events).toEqual([]);
      expect(yield* storedEffect).toMatchObject({ status: "succeeded" });
    }).pipe(Effect.provide(layerStartEffectWorker(harness)));
  },
);

effectIt.effect("preserves a replacement committed after the final pre-running start read", () => {
  const harness = makeLocalCommandHarness({ text: "Continue", missingProviderSession: true });
  const read = harness.getTurnStartContext.getMockImplementation()!;
  let reads = 0;
  let replacement: OrchestrationV2ThreadProjection;
  harness.getTurnStartContext.mockImplementation(() =>
    Effect.suspend(() => {
      const snapshot = read();
      reads++;
      if (reads === 2) {
        const projection = harness.projection();
        const attemptId = RunAttemptId.make("replacement-before-fallback");
        const rootNodeId = NodeId.make("replacement-root-before-fallback");
        replacement = {
          ...projection,
          runs: projection.runs.map((run) => ({ ...run, activeAttemptId: attemptId, rootNodeId })),
          attempts: [
            ...projection.attempts,
            { ...projection.attempts[0]!, id: attemptId, rootNodeId },
          ],
          nodes: [...projection.nodes, { ...projection.nodes[0]!, id: rootNodeId }],
        };
        harness.setProjection(replacement);
      }
      return snapshot;
    }),
  );
  return Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const { storedEffect } = yield* enqueueStart(harness.projection());
    yield* worker.drain();
    yield* TestClock.adjust("100 millis");
    expect(yield* worker.drain()).toBe(1);
    expect(harness.projection()).toEqual(replacement!);
    expect(harness.events).toEqual([]);
    expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 2 });
  }).pipe(Effect.provide(layerStartEffectWorker(harness)));
});

effectIt.effect("preserves a replacement committed before exhausted start settlement reads", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });
    harness.getRuntimeRecoveryProjection.mockImplementation(() =>
      Effect.succeed(harness.projection()),
    );
    harness.getRun.mockImplementation((_threadId, id) =>
      Effect.succeed(harness.projection().runs.find((candidate) => candidate.id === id)),
    );
    const projection = harness.projection();
    const run = projection.runs[0]!;
    const replacementAttemptId = RunAttemptId.make("replacement-before-settlement");
    const replacementRootId = NodeId.make("replacement-root-before-settlement");
    const providerTurn = {
      id: ProviderTurnId.make("old-start-provider-turn"),
      providerThreadId: run.providerThreadId!,
      nodeId: run.rootNodeId!,
      runAttemptId: run.activeAttemptId!,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: projection.updatedAt,
      completedAt: null,
    };
    const turnIngested = yield* Deferred.make<void>();
    const storageFailure = new EventSink.EventSinkWriteError({
      eventCount: 5,
      cause: "terminal-write ownership query unavailable",
    });
    const write = harness.writeIfRunCurrent.getMockImplementation()!;
    harness.writeIfRunCurrent.mockImplementation((input) =>
      input.expectedStatus === "running" ? Effect.fail(storageFailure) : write(input),
    );
    harness.open.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderSessionManager.ProviderSessionOpenError({
          instanceId: harness.newInstanceId,
          providerSessionId: projection.providerThreads[0]!.providerSessionId!,
          cause: "transient session failure",
        }),
      ),
    );
    const executionLayer = RunExecutionService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          McpAppModelContext.layerEmpty,
          PreviewAgentActivity.layer,
          Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
          Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
          Layer.mock(EventSink.EventSinkV2)({
            consumeProviderEvents: (source, process, after) =>
              source.pipe(
                Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
                Stream.takeUntil(Boolean),
                Stream.runDrain,
              ),
            writeIfRunCurrent: harness.writeIfRunCurrent,
          }),
          IdAllocator.layer,
          ThreadCommandExecutor.layer,
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: () =>
              Effect.sync(() => {
                harness.setProjection({ ...harness.projection(), providerTurns: [providerTurn] });
              }).pipe(Effect.andThen(Deferred.succeed(turnIngested, undefined)), Effect.as([])),
          }),
          ServerSettings.layerTest(),
        ),
      ),
    );
    let protectedProjection = projection;
    let escapedStartError: RunExecutionService.RunExecutionServiceV2Error | undefined;
    return yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      harness.startRootRun.mockImplementation((input) =>
        Effect.gen(function* () {
          const execution = yield* RunExecutionService.RunExecutionServiceV2;
          yield* execution.startRootRun({
            ...input,
            session: {
              ...input.session,
              events: Stream.concat(
                Stream.succeed({
                  type: "provider_turn.updated" as const,
                  driver: input.providerThread.driver,
                  threadId: run.threadId,
                  providerTurn,
                }),
                Stream.never,
              ),
              startTurn: () =>
                Effect.gen(function* () {
                  yield* Deferred.await(turnIngested);
                  const current = harness.projection();
                  expect(current.runs[0]?.status).toBe("running");
                  // Steering commits a new attempt while the original start still owns the lane.
                  harness.setProjection({
                    ...current,
                    runs: [
                      {
                        ...current.runs[0]!,
                        status: "starting",
                        activeAttemptId: replacementAttemptId,
                        rootNodeId: replacementRootId,
                      },
                    ],
                    attempts: [
                      {
                        ...current.attempts[0]!,
                        status: "superseded",
                        completedAt: current.updatedAt,
                      },
                      {
                        ...projection.attempts[0]!,
                        id: replacementAttemptId,
                        rootNodeId: replacementRootId,
                        attemptOrdinal: 2,
                        reason: "steering_restart",
                      },
                    ],
                    nodes: [
                      {
                        ...current.nodes[0]!,
                        status: "interrupted",
                        completedAt: current.updatedAt,
                      },
                      {
                        ...projection.nodes[0]!,
                        id: replacementRootId,
                        rootNodeId: replacementRootId,
                      },
                    ],
                  });
                  protectedProjection = harness.projection();
                  yield* outbox
                    .enqueue([
                      {
                        id: "effect:replacement-restart",
                        commandId: CommandId.make("command:replacement-restart"),
                        threadId: run.threadId,
                        request: {
                          type: "provider-turn.restart",
                          runId: run.id,
                          providerSessionId: input.providerSessionId,
                          providerThreadId: run.providerThreadId!,
                          providerTurnId: providerTurn.id,
                          interruptedAttemptId: input.attemptId,
                        },
                      },
                    ])
                    .pipe(Effect.orDie);
                  return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: input.session.driver,
                    threadId: run.threadId,
                    providerThreadId: run.providerThreadId!,
                    runId: run.id,
                    cause: "provider start failed after publishing its turn",
                  });
                }),
            },
          });
        }).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              escapedStartError = error;
            }),
          ),
          Effect.provide(executionLayer.pipe(Layer.orDie)),
        ),
      );
      const { storedEffect } = yield* enqueueStart(projection);
      expect(yield* worker.drain()).toBe(1);
      yield* TestClock.adjust("100 millis");
      expect(yield* worker.drain(1)).toBe(1);
      expect(escapedStartError).toMatchObject({ cause: { write: storageFailure } });
      expect(yield* outbox.get("effect:replacement-restart")).toMatchObject({
        value: { status: "pending", attemptCount: 0 },
      });
      expect(yield* storedEffect).toMatchObject({ status: "succeeded", attemptCount: 2 });
      expect(harness.projection()).toEqual(protectedProjection);
    }).pipe(Effect.provide(layerStartEffectWorker(harness)));
  }),
);

effectIt.live(
  "recovers the local or pushed thread tip, else the current branch, remote default, or detached HEAD",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const root = yield* fileSystem.realPath(
        yield* makeFixtureDirectory({ prefix: "t3-recreate-repo-" }),
      );
      const workspaceRoot = path.join(root, "project");
      const originRoot = path.join(root, "origin.git");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      yield* fileSystem.makeDirectory(workspaceRoot);
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        // A recreated checkout's background index refresh briefly holds index.lock, which fails
        // a Git command here that writes the index.
        (cwd === worktreePath
          ? driver.awaitWorktreeIndexRefresh(path.join(workspaceRoot, ".git"))
          : Effect.void
        ).pipe(
          Effect.andThen(driver.execute({ operation: "test.worktreeRecovery", cwd, args })),
          Effect.map((result) => result.stdout.trim()),
        );
      const branchConfig = (key: string) =>
        git(workspaceRoot, ["config", "--get", `branch.feature/restore.${key}`]).pipe(
          Effect.orElseSucceed(() => ""),
        );
      yield* git(root, ["init", "--bare", "-b", "main", originRoot]);
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "base"]);
      const baseTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["remote", "add", "origin", originRoot]);
      yield* git(workspaceRoot, ["push", "origin", "main"]);
      yield* git(workspaceRoot, ["remote", "set-head", "origin", "main"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      yield* fileSystem.writeFileString(path.join(worktreePath, "thread.txt"), "thread work");
      yield* git(worktreePath, ["add", "."]);
      yield* git(worktreePath, ["commit", "-m", "thread tip"]);
      const threadTip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["switch", "-c", "project-current"]);
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "project.txt"),
        "new project code",
      );
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "project tip"]);
      const projectTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      expect(projectTip).not.toBe(threadTip);
      // Tags must neither hide the thread branch nor select a different recovery tip.
      yield* git(workspaceRoot, ["tag", "feature/restore", projectTip]);
      yield* git(workspaceRoot, ["tag", "project-current", threadTip]);
      yield* git(workspaceRoot, ["tag", "origin/feature/restore", threadTip]);

      const expectedTips = {
        retained: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        // A failed removal can leave the folder behind with only dependencies inside.
        leftover: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        released: { tip: projectTip, file: "project.txt", upstream: null, base: "" },
        "released-diverged-and-deleted": {
          tip: projectTip,
          file: "project.txt",
          upstream: null,
          base: "",
        },
        "released-async": { tip: projectTip, file: "project.txt", upstream: null, base: "" },
        deleted: { tip: projectTip, file: "project.txt", upstream: null, base: "project-current" },
        pushed: {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-detached": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-sole-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/upstream/feature/restore",
          base: "",
        },
        detached: { tip: baseTip, file: null, upstream: null, base: "main" },
        "detached-no-remote": { tip: projectTip, file: "project.txt", upstream: null, base: "" },
      } as const;
      // Reuse the workflow across turns so recovery cannot select a cached project branch.
      for (const scenario of Object.keys(expectedTips) as Array<keyof typeof expectedTips>) {
        const expected = expectedTips[scenario];
        if (scenario === "pushed") {
          yield* git(workspaceRoot, ["push", "origin", `${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed-detached") {
          yield* git(workspaceRoot, ["switch", "--detach"]);
          expect(yield* git(workspaceRoot, ["branch", "--show-current"])).toBe("");
        }
        if (scenario === "pushed-sole-remote") {
          yield* git(workspaceRoot, ["remote", "rename", "origin", "upstream"]);
        }
        if (scenario === "detached") {
          yield* git(workspaceRoot, ["remote", "rename", "upstream", "origin"]);
          yield* git(workspaceRoot, ["push", "origin", "--delete", "feature/restore"]);
        }
        if (scenario === "detached-no-remote") {
          yield* git(workspaceRoot, ["remote", "remove", "origin"]);
        }
        const asyncSetup = scenario === "released-async";
        const archived = scenario === "released-diverged-and-deleted";
        const released = scenario === "released" || asyncSetup || archived;
        const setupResult =
          yield* Deferred.make<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
        const stateDir = path.join(root, "state");
        let dbPath: string | undefined;
        if (released) {
          yield* git(worktreePath, ["reset", "--hard", archived ? threadTip : baseTip]);
          if (archived)
            yield* git(workspaceRoot, ["update-ref", "refs/archive/previous-task", threadTip]);
          dbPath = yield* initOwnershipDb(stateDir);
          yield* queueWorktreeRelease({
            threadId: "thread-native-account-command",
            runId: "finished",
            worktreePath,
            durableRef: archived ? "refs/archive/previous-task" : "refs/heads/project-current",
            stateDir,
          });
          if (scenario === "released") {
            const currentRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
            const current = yield* decodeReleaseRequest(currentRow!.requestJson!);
            const savedFiles = path.join(
              stateDir,
              ServerConfig.WORKTREE_RELEASE_DIRECTORY,
              "saved-legacy",
            );
            yield* fileSystem.makeDirectory(savedFiles, { recursive: true });
            yield* fileSystem.writeFileString(path.join(savedFiles, "private.txt"), "old backup");
            yield* rememberBackupInDatabase(dbPath, {
              ...current,
              runId: RunId.make("obsolete-release"),
              head: threadTip,
              savedFiles,
              savedAllocatedBytes: 4096,
            });
          }
          yield* setReleaseStageInDatabase(dbPath, {
            worktreePath,
            state: "released",
            releaseStage: "released",
          });
        }
        yield* removeFixtureDirectory(worktreePath);
        if (scenario === "leftover") {
          yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), {
            recursive: true,
          });
        }
        if (scenario !== "retained" && scenario !== "leftover" && (!released || archived)) {
          yield* git(workspaceRoot, ["worktree", "prune"]);
          yield* git(workspaceRoot, ["branch", "-D", "feature/restore"]);
        }
        let setupCalls = 0;
        let interruptRecreation = scenario === "released";
        const harness = makeLocalCommandHarness({
          text: "Continue",
          workspaceRoot,
          worktreePath,
          worktreesDir,
          fileSystem,
          gitWorkflow: {
            ...gitWorkflow,
            createWorktree: (...args) =>
              gitWorkflow.createWorktree(...args).pipe(
                Effect.flatMap((result) => {
                  if (!interruptRecreation) return Effect.succeed(result);
                  interruptRecreation = false;
                  return Effect.interrupt;
                }),
              ),
          },
          failReadsAfterRunning: true,
          runSetup: (input) =>
            !released
              ? Effect.succeed({ status: "no-script" as const })
              : withWorkspaceLease(
                  worktreePath,
                  Effect.gen(function* () {
                    expect(input.worktreePath).toBe(worktreePath);
                    expect(input.projectCwd).toBe(workspaceRoot);
                    expect(yield* fileSystem.exists(path.join(worktreePath, expected.file!))).toBe(
                      true,
                    );
                    setupCalls++;
                    if (asyncSetup || archived || setupCalls > 2) {
                      yield* fileSystem.writeFileString(
                        path.join(worktreePath, "setup-ran"),
                        "ready",
                      );
                    }
                    return {
                      status: "started",
                      scriptId: "install",
                      scriptName: "Install",
                      scriptCommand: "install",
                      terminalId: "setup-install",
                      cwd: worktreePath,
                      async: asyncSetup,
                      completion: asyncSetup
                        ? Deferred.await(setupResult)
                        : Effect.succeed({
                            exitCode: !archived && setupCalls <= 2 ? 2 : 0,
                            durationMs: 0,
                          }),
                    } as const;
                  }),
                ).pipe(Effect.orDie),
        });
        const open = harness.open.getMockImplementation()!;
        harness.open.mockImplementation(() =>
          Effect.gen(function* () {
            expect(yield* git(worktreePath, ["branch", "--show-current"])).toBe("feature/restore");
            expect(yield* git(worktreePath, ["rev-parse", "HEAD"])).toBe(expected.tip);
            expect(yield* fileSystem.exists(path.join(worktreePath, "setup-ran"))).toBe(released);
            for (const file of ["thread.txt", "project.txt"]) {
              expect(yield* fileSystem.exists(path.join(worktreePath, file))).toBe(
                file === expected.file,
              );
            }
            expect(yield* branchConfig("merge")).toBe(
              expected.upstream === null ? "" : "refs/heads/feature/restore",
            );
            if (expected.upstream !== null) {
              expect(
                yield* git(worktreePath, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
              ).toBe(expected.upstream);
            }
            expect(yield* branchConfig("t3-merge-base")).toBe(expected.base);
            if (archived) expect(yield* branchConfig("t3-merge-base-ref")).toBe("");
            return yield* open();
          }).pipe(Effect.orDie),
        );

        if (asyncSetup) {
          yield* harness.withRuntime(
            Effect.gen(function* () {
              const starter = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
              const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
              const { thread, runs } = harness.projection();
              const start = starter.start({ threadId: thread.id, runId: runs[0]!.id });
              const original = harness.projection();
              yield* start;
              expect(harness.open).toHaveBeenCalledOnce();
              expect((yield* tracker.get(thread.id))?.phase).toBe("running");
              harness.setProjection(original);
              yield* start;
              expect(setupCalls).toBe(1);
              expect(harness.startRootRun).toHaveBeenCalledTimes(2);
              yield* Deferred.succeed(setupResult, { exitCode: 2, durationMs: 0 });
              const snapshot = yield* tracker.stream(thread.id).pipe(
                Stream.filter((snapshot) => snapshot?.phase === "failed"),
                Stream.runHead,
              );
              expect(Option.getOrUndefined(snapshot)).toMatchObject({
                phase: "failed",
                error: expect.stringContaining("Install exited with 2"),
                setupScript: expect.objectContaining({ name: "Install", command: "install" }),
                stages: [
                  { id: "setup-script", status: "failed" },
                  { id: "agent", status: "done" },
                ],
              });
              const diagnostic = Option.getOrUndefined(snapshot)?.error;
              for (const detail of [worktreePath, "feature/restore", "Actions", "follow-up"])
                expect(diagnostic).toContain(detail);
              expect((yield* getWorkspaceInDatabase(dbPath!, worktreePath))?.releaseStage).toBe(
                "setup",
              );
              yield* git(worktreePath, ["switch", "-c", "user-branch"]);
              for (const branch of ["user-branch", ""]) {
                if (branch === "") yield* git(worktreePath, ["switch", "--detach"]);
                harness.setProjection(original);
                yield* start;
                expect(harness.projection().runs.at(-1)?.status).toBe("failed");
                const item = harness
                  .projection()
                  .turnItems.findLast((item) => item.type === "error");
                for (const detail of [branch || "detached HEAD", "feature/restore", worktreePath])
                  expect(item?.failure?.message).toContain(detail);
                expect(yield* git(worktreePath, ["branch", "--show-current"])).toBe(branch);
                expect(yield* git(worktreePath, ["rev-parse", "HEAD"])).toBe(projectTip);
                expect((yield* getWorkspaceInDatabase(dbPath!, worktreePath))?.releaseStage).toBe(
                  "setup",
                );
              }
              expect(setupCalls).toBe(1);
              yield* git(worktreePath, ["switch", "feature/restore"]);
              yield* setReleaseStageInDatabase(dbPath!, {
                worktreePath,
                state: "active",
                releaseStage: null,
                requestJson: null,
              });
            }),
          );
          continue;
        }
        if (scenario === "released") {
          const original = harness.projection();
          const interrupted = yield* Effect.exit(harness.startWithRetry);
          expect(interrupted._tag).toBe("Failure");
          if (interrupted._tag === "Failure")
            expect(Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
          expect(setupCalls).toBe(0);
          const setupRow = yield* getWorkspaceInDatabase(dbPath!, worktreePath);
          expect(setupRow?.releaseStage).toBe("setup");
          expect(JSON.parse(setupRow!.requestJson!).runId).toBe("finished");
          yield* harness.startWithRetry;
          expect(harness.projection().runs.at(-1)?.status).toBe("failed");
          yield* harness.startWithRetry;
          expect(setupCalls).toBe(1);
          expect(harness.open).not.toHaveBeenCalled();
          expect(yield* fileSystem.exists(worktreePath)).toBe(true);
          expect((yield* getWorkspaceInDatabase(dbPath!, worktreePath))?.releaseStage).toBe(
            "setup",
          );
          yield* fileSystem.writeFileString(
            path.join(worktreePath, "local.txt"),
            "retain on retry",
          );
          harness.setProjection(original);
          yield* harness.startWithRetry;
          expect(setupCalls).toBe(2);
          expect((yield* getWorkspaceInDatabase(dbPath!, worktreePath))?.releaseStage).toBe(
            "setup",
          );
          const item = harness.projection().turnItems.findLast((item) => item.type === "error");
          expect(item?.failure?.message).toContain(worktreePath);
          expect(harness.open).not.toHaveBeenCalled();
          harness.setProjection(original);
        }
        yield* harness.start;
        if (scenario === "released") {
          expect(yield* fileSystem.readFileString(path.join(worktreePath, "local.txt"))).toBe(
            "retain on retry",
          );
          expect(setupCalls).toBe(3);
          expect((yield* getWorkspaceInDatabase(dbPath!, worktreePath))?.releaseStage).toBeNull();
          const backups = yield* listWorktreeBackups(path.join(root, "state"));
          expect(backups).toEqual([
            expect.objectContaining({
              runId: "obsolete-release",
              worktreePath,
              savedAllocatedBytes: 4096,
            }),
          ]);
          expect(
            yield* fileSystem.readFileString(path.join(backups[0]!.savedFiles, "private.txt")),
          ).toBe("old backup");
        }

        expect(harness.open).toHaveBeenCalledOnce();
        expect(harness.startRootRun).toHaveBeenCalledWith(
          expect.objectContaining({
            runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
          }),
        );
        expect(harness.projection().runs.at(-1)?.status).toBe("running");
      }
    }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);

effectIt.effect("leaves a managed worktree folder without .git that holds user files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-leftover-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(worktreePath, "notes.md"), "keep me");
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      worktreesDir,
      fileSystem,
      failReadsAfterRunning: true,
    });
    yield* harness.start;
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(yield* fileSystem.readFileString(path.join(worktreePath, "notes.md"))).toBe("keep me");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

effectIt.effect.each([
  { async: false, exitCode: 0 },
  { async: false, exitCode: 1 },
  { async: true, exitCode: 0 },
])("restored setup respects async=$async and exitCode=$exitCode", (input) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-setup-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    const workspaceRoot = path.join(worktreesDir, "repo");
    yield* fileSystem.makeDirectory(workspaceRoot);
    makeGitProject(workspaceRoot);
    const setupStarted = yield* Deferred.make<void>();
    const setupDone = yield* Deferred.make<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
    const completionObserved = yield* Deferred.make<void>();
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreesDir,
      worktreePath,
      workspaceRoot,
      fileSystem,
      realGuard: true,
      failReadsAfterRunning: true,
      runSetup: () =>
        withWorkspaceLease(worktreePath, Deferred.succeed(setupStarted, undefined)).pipe(
          Effect.orDie,
          Effect.as({
            status: "started",
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "setup",
            terminalId: "setup-test",
            cwd: worktreePath,
            async: input.async,
            completion: Deferred.await(setupDone).pipe(
              Effect.tap(() => Deferred.succeed(completionObserved, undefined)),
            ),
          }),
        ),
    });
    harness.createWorktree.mockImplementation(() =>
      addLiveWorktree(workspaceRoot, worktreePath).pipe(Effect.as({} as never)),
    );

    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(setupStarted);
    if (input.async) yield* Fiber.join(startup);
    else expect(harness.open).not.toHaveBeenCalled();
    yield* Deferred.succeed(setupDone, { exitCode: input.exitCode, durationMs: 0 });
    yield* Deferred.await(completionObserved);
    yield* Fiber.join(startup);

    const failed = !input.async && input.exitCode !== 0;
    expect(harness.projection().runs.at(-1)?.status).toBe(failed ? "failed" : "running");
    expect(harness.open).toHaveBeenCalledTimes(failed ? 0 : 1);
    if (failed) {
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          title: "Couldn't set up restored workspace",
          failure: {
            message: `Setup script exited with ${input.exitCode} in '${worktreePath}'.`,
          },
        },
      ]);
    }
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

effectIt.effect("runs setup for a worktree a send recreated before dispatch", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sent-setup-" });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
    const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreesDir,
      worktreePath,
      fileSystem,
      failReadsAfterRunning: true,
      recreatedBeforeDispatch: true,
      runSetup,
    });
    yield* harness.start;
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(runSetup).toHaveBeenCalledWith(expect.objectContaining({ worktreePath }));
    expect(harness.open).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

effectIt.live.each([
  "deleted branch",
  "owner recreated the branch",
  "legacy base setting",
  "singleton deleted branch",
  "singleton owner recreated the branch",
  "local base ref",
  "significant Unicode branch suffix",
  "significant Unicode base suffix",
] as const)(
  "preserves the recorded pull request base from CLI release through provider start: %s",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const root = yield* releasePath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-release-pr-base-" }),
      );
      const workspaceRoot = path.join(root, "project");
      const baseDir = path.join(root, "server");
      const { dbPath, stateDir, worktreesDir } = yield* ServerConfig.deriveServerPaths(
        baseDir,
        undefined,
      );
      const worktreePath = path.join(worktreesDir, "project", "feature-restore");
      const plainBranch = "feature/restore";
      const unicode = scenario === "significant Unicode branch suffix";
      const branch = unicode ? plainBranch + "\u00a0" : plainBranch;
      const unicodeBase = scenario === "significant Unicode base suffix";
      const base = unicodeBase ? "release/1.2\u00a0" : "release/1.2";
      const baseRef =
        scenario === "local base ref" ? "refs/heads/" + base : "refs/remotes/upstream/" + base;
      const archive = "refs/archive/pr-base-task";
      const git = (cwd: string, args: string[]) =>
        driver
          .execute({ operation: "test.releasePrBase", cwd, args })
          .pipe(Effect.map((result) => gitOutputLine(result.stdout)));
      const config = (key: string) => `branch.${branch}.${key}`;
      const readBase = () =>
        Effect.forEach(["t3-merge-base", "t3-merge-base-ref"], (key) =>
          driver
            .execute({
              operation: "test.readPrBase",
              cwd: workspaceRoot,
              args: ["config", "--local", "--get-all", config(key)],
              allowNonZeroExit: true,
            })
            .pipe(
              Effect.map(({ exitCode, stdout }) => {
                expect([0, 1]).toContain(exitCode);
                return exitCode === 1 ? null : gitOutputLine(stdout);
              }),
            ),
        );
      yield* git(root, ["init", "-b", "main", workspaceRoot]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* fs.writeFileString(path.join(workspaceRoot, "README"), "shared history\n");
      yield* git(workspaceRoot, ["add", "README"]);
      yield* git(workspaceRoot, ["commit", "-m", "common root"]);
      const common = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      yield* git(root, ["init", "--bare", path.join(root, "upstream.git")]);
      yield* git(workspaceRoot, ["remote", "add", "upstream", path.join(root, "upstream.git")]);
      yield* git(workspaceRoot, ["switch", "-c", base]);
      yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "release branch base"]);
      yield* git(workspaceRoot, ["push", "upstream", base]);
      yield* git(workspaceRoot, ["switch", "main"]);
      yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "diverged default"]);
      const main = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      if (unicode) yield* git(workspaceRoot, ["branch", plainBranch, main]);
      if (unicodeBase) {
        yield* git(workspaceRoot, ["push", "upstream", "main:refs/heads/release/1.2"]);
      }
      yield* gitWorkflow.createWorktree({
        cwd: workspaceRoot,
        refName: baseRef,
        baseRefName: baseRef,
        newRefName: branch,
        path: worktreePath,
      });
      // The new checkout's background index refresh briefly holds index.lock to swap in its copy,
      // which fails this commit as it would any Git process that meets it.
      yield* driver.awaitWorktreeIndexRefresh(path.join(workspaceRoot, ".git"));
      yield* git(worktreePath, ["commit", "--allow-empty", "-m", "archived pull request"]);
      const tip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["update-ref", archive, tip]);
      expect(yield* git(workspaceRoot, ["merge-base", "main", archive])).toBe(common);
      if (scenario === "local base ref")
        yield* git(workspaceRoot, ["config", config("t3-merge-base-ref"), baseRef]);
      expect(yield* readBase()).toEqual([base, baseRef]);
      const legacy = scenario === "legacy base setting";
      if (legacy) {
        yield* git(workspaceRoot, ["config", "--unset", config("t3-merge-base")]);
        yield* git(workspaceRoot, ["config", "--unset", config("t3-merge-base-ref")]);
        yield* git(workspaceRoot, ["config", config("gh-merge-base"), base]);
      }

      const harness = makeLocalCommandHarness({
        text: "Continue",
        nativeTurn: true,
        workspaceRoot,
        worktreePath,
        worktreesDir,
        stateDir,
        fileSystem: fs,
        gitWorkflow,
        runSetup: () => Effect.succeed({ status: "no-script" as const }),
      });
      const { thread } = harness.projection();
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
        (db) => Effect.sync(() => db.close()),
      );
      db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, payload_json TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, ordinal INTEGER);
    `);
      for (const stmt of WORKTREE_OWNERSHIP_SCHEMA_SQL) db.exec(stmt);
      const singleton = scenario.startsWith("singleton ");
      for (const id of singleton ? [thread.id] : [thread.id, "child"]) {
        db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL)").run(
          id,
          thread.projectId,
          JSON.stringify({
            worktreePath,
            branch: unicode ? plainBranch : branch,
            lineage:
              id === thread.id
                ? thread.lineage
                : {
                    rootThreadId: thread.id,
                    parentThreadId: thread.id,
                    relationshipToParent: "subagent",
                  },
          }),
        );
        db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1)").run(
          id,
          id + "-finished",
        );
      }
      const queueRelease = Command.runWith(threadCommand, { version: "0.0.0" })([
        "release-worktree",
        thread.id,
        "--run",
        thread.id + "-finished",
        "--worktree",
        worktreePath,
        "--durable-ref",
        archive,
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.provide(
          Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        ),
      );
      if (unicode) {
        // Both refs exist. An old projection cannot authorize the differently named checkout.
        const hold = yield* Effect.flip(queueRelease);
        expect(hold).toMatchObject({
          detail: "Only the root of the exact checkout family can release its current run.",
        });
        expect(yield* getWorkspaceInDatabase(dbPath, worktreePath)).toBeNull();
        const update = yield* decodeCommand({
          type: "thread.metadata.update",
          commandId: "save-exact-branch",
          threadId: thread.id,
          branch,
        });
        if (update.type !== "thread.metadata.update") throw new Error("Expected a branch update");
        const storedBranch = yield* encodeShellBranch(update.branch ?? null);
        db.prepare(
          "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.branch',?)",
        ).run(storedBranch);
        harness.setProjection({
          ...harness.projection(),
          thread: {
            ...thread,
            branch: yield* decodeAppBranch(storedBranch),
          },
        });
      }
      yield* queueRelease;
      const queuedRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
      expect(queuedRow?.releaseStage).toBe("queued");
      const request = yield* decodeReleaseRequest(queuedRow!.requestJson!);
      expect(request.branch).toBe(branch);
      if (singleton) expect(request.family).toBeUndefined();
      else expect(request.family).toHaveLength(2);
      expect(yield* releaseHold(request, workspaceRoot)).toBeNull();
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "quarantined",
        releaseStage: "releasing",
      });
      yield* git(workspaceRoot, ["worktree", "remove", worktreePath]);
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "released",
        releaseStage: "released",
      });
      if (unicode) {
        const saved = harness.projection();
        harness.setProjection({ ...saved, thread: { ...saved.thread, branch: plainBranch } });
        yield* harness.start;
        expect(harness.open).not.toHaveBeenCalled();
        expect(yield* fs.exists(worktreePath)).toBe(false);
        expect((yield* getWorkspaceInDatabase(dbPath, worktreePath))?.releaseStage).toBe(
          "released",
        );
        harness.setProjection(saved);
      } else {
        yield* git(workspaceRoot, ["branch", "-D", branch]);
        expect(yield* readBase()).toEqual([null, null]);
        expect(yield* git(workspaceRoot, ["branch", "--list", branch])).toBe("");
      }

      const expectedBase = scenario.endsWith("owner recreated the branch")
        ? (["release/2.0", "refs/remotes/upstream/release/2.0"] as const)
        : ([base, baseRef] as const);
      if (scenario.endsWith("owner recreated the branch")) {
        yield* git(workspaceRoot, ["push", "upstream", "main:refs/heads/release/2.0"]);
        yield* git(workspaceRoot, ["branch", branch, archive]);
        yield* git(workspaceRoot, ["config", config("t3-merge-base"), expectedBase[0]]);
        yield* git(workspaceRoot, ["config", config("t3-merge-base-ref"), expectedBase[1]]);
      }
      yield* harness.start;
      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.startTurn).toHaveBeenCalledOnce();
      expect(yield* git(worktreePath, ["rev-parse", "HEAD"])).toBe(main);
      expect(yield* git(worktreePath, ["symbolic-ref", "HEAD"])).toBe("refs/heads/" + branch);
      if (unicode) {
        expect(yield* gitWorkflow.currentBranch(worktreePath)).toBe(branch);
        expect(yield* git(workspaceRoot, ["rev-parse", "refs/heads/" + plainBranch])).toBe(main);
      }
      expect(yield* readBase()).toEqual(legacy ? [null, null] : expectedBase);
      if (unicodeBase) expect(yield* driver.readBranchBase(workspaceRoot, branch)).toBe(base);
      expect(yield* driver.readConfigValue(workspaceRoot, config("gh-merge-base"))).toBe(
        legacy ? base : null,
      );
    }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);

for (const state of ["active", "quarantined"] as const) {
  effectIt.live(
    state === "active"
      ? "recreates a missing managed worktree when a release is only queued"
      : "keeps a quarantined queued release missing and locked instead of recreating it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const git = (cwd: string, args: string[]) =>
          driver
            .execute({ operation: "test.queuedMissing", cwd, args })
            .pipe(Effect.map((result) => gitOutputLine(result.stdout)));
        const root = yield* releasePath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-queued-missing-" }),
        );
        const workspaceRoot = path.join(root, "repo");
        const worktreesDir = path.join(root, "worktrees");
        const stateDir = path.join(root, "state");
        const worktreePath = path.join(worktreesDir, "repo", "queued-missing");
        const branch = "feat/queued-missing";
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
        yield* git(workspaceRoot, ["init", "-b", "main"]);
        yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
        yield* git(workspaceRoot, ["config", "user.name", "Test User"]);
        yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "initial"]);
        yield* gitWorkflow.createWorktree({
          cwd: workspaceRoot,
          refName: "main",
          newRefName: branch,
          path: worktreePath,
        });
        yield* driver.awaitWorktreeIndexRefresh(path.join(workspaceRoot, ".git"));
        yield* git(workspaceRoot, [
          "worktree",
          "lock",
          "--reason",
          WorkspaceGuard.MANAGED_WORKTREE_LOCK_REASON,
          worktreePath,
        ]);
        const harness = makeLocalCommandHarness({
          text: "Continue",
          nativeTurn: true,
          workspaceRoot,
          worktreePath,
          worktreesDir,
          stateDir,
          fileSystem: fs,
          gitWorkflow,
          runSetup: () => Effect.succeed({ status: "no-script" as const }),
        });
        const { thread } = harness.projection();
        harness.setProjection({
          ...harness.projection(),
          thread: { ...thread, branch },
        });
        const dbPath = yield* initOwnershipDb(stateDir);
        const canonical = yield* releasePath(worktreePath);
        const head = yield* git(worktreePath, ["rev-parse", "HEAD"]);
        yield* seedReleaseStageInDatabase(dbPath, {
          worktreePath: canonical,
          state,
          releaseStage: "queued",
          request: {
            threadId: thread.id,
            runId: RunId.make("queued-missing-run"),
            worktreePath: canonical,
            branch,
            durableRef: "refs/heads/main",
            head,
            identity: "1/2/3/4",
          },
        });
        yield* fs.remove(worktreePath, { recursive: true });

        yield* harness.start;

        if (state === "active") {
          expect(harness.open).toHaveBeenCalledOnce();
          expect(harness.startTurn).toHaveBeenCalledOnce();
          expect(yield* fs.exists(path.join(worktreePath, ".git"))).toBe(true);
          expect(yield* git(worktreePath, ["branch", "--show-current"])).toBe(branch);
          return;
        }
        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.startTurn).not.toHaveBeenCalled();
        expect(yield* fs.exists(worktreePath)).toBe(false);
        expect(harness.settledRuns).toEqual(["failed"]);
        const worktrees = yield* driver
          .execute({
            operation: "test.queuedMissing",
            cwd: workspaceRoot,
            args: ["worktree", "list", "--porcelain"],
          })
          .pipe(Effect.map((result) => result.stdout));
        expect(worktrees).toContain(`locked ${WorkspaceGuard.MANAGED_WORKTREE_LOCK_REASON}`);
      }).pipe(Effect.provide(layerRealGit), Effect.scoped),
  );
}

for (const scenario of [
  "new fork",
  "new side chat",
  "unrelated thread",
  "unrelated thread under an alias with a missing parent",
  "different lineage root",
  "setup pending for a new side chat",
  "setup pending for an unrelated thread",
  "setup pending in another repository",
  "complete checkout",
  "no checkout",
  "index without files",
  "partially restored tracked files",
  "partially restored with an edited file",
  "interrupted with local files",
  "unrelated repository",
  "released with a foreign checkout",
  "released with a local file",
  "project read failed before restore",
  "released with an empty directory",
  "removal interrupted with the original checkout",
  "removal interrupted with a saved backup",
  "removal interrupted with a missing saved file",
  "removal interrupted with a missing saved root",
  "removal interrupted with a missing tracked file",
  "removal interrupted with replaced Git metadata",
  "removal interrupted after the branch moved",
] as const) {
  effectIt.effect(`restores a released family checkout safely: ${scenario}`, () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-family-restore-" }),
      );
      const workspaceRoot = path.join(root, "project");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      const branch = "feature/restore";
      const git = (cwd: string, args: string[]) =>
        driver.execute({ operation: "test.familyRestore", cwd, args });
      yield* fileSystem.makeDirectory(workspaceRoot);
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* fileSystem.writeFileString(path.join(workspaceRoot, "tracked"), "from Git");
      yield* fileSystem.writeFileString(path.join(workspaceRoot, "remaining"), "second file");
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "base"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", branch, worktreePath]);

      const setupPending = scenario.startsWith("setup pending");
      const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
      const aliasWithMissingParent =
        scenario === "unrelated thread under an alias with a missing parent";
      const alias = path.join(root, "saved-worktrees");
      if (aliasWithMissingParent) yield* linkDirectory(worktreesDir, alias);
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreesDir,
        worktreePath: aliasWithMissingParent
          ? path.join(alias, "project", "restore")
          : worktreePath,
        workspaceRoot,
        fileSystem,
        gitWorkflow,
        runSetup,
        failReadsAfterRunning: true,
      });
      const projection = harness.projection();
      const actor = projection.thread.id;
      const owner = ThreadId.make("original-owner");
      const unrelatedThread =
        scenario === "unrelated thread" ||
        scenario === "setup pending for an unrelated thread" ||
        aliasWithMissingParent;
      const isNewThread =
        unrelatedThread ||
        [
          "new fork",
          "new side chat",
          "different lineage root",
          "setup pending for a new side chat",
        ].includes(scenario);
      const originalChild = isNewThread ? ThreadId.make("original-child") : actor;
      const childLineage = {
        parentThreadId: owner,
        relationshipToParent: "subagent" as const,
        rootThreadId: owner,
      };
      const hasBackup =
        scenario === "removal interrupted with a saved backup" ||
        scenario.startsWith("removal interrupted with a missing saved");
      const ignoredDir = path.join(worktreePath, "private-cache");
      if (hasBackup) {
        yield* fileSystem.writeFileString(
          path.join(workspaceRoot, ".git/info/exclude"),
          "private-cache/\n",
        );
        yield* fileSystem.makeDirectory(ignoredDir);
        yield* fileSystem.writeFileString(path.join(ignoredDir, "settings"), "private data");
        yield* fileSystem.writeFileString(path.join(ignoredDir, "cache"), "other data");
      }
      const stateDir = path.join(root, "state");
      const dbPath = yield* initOwnershipDb(stateDir);
      const { savedFiles } = yield* queueWorktreeRelease({
        threadId: owner,
        runId: "finished",
        worktreePath,
        durableRef: "refs/heads/main",
        stateDir,
        saveIgnored: hasBackup,
      });
      const queuedRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
      const request = yield* decodeReleaseRequest(queuedRow!.requestJson!);
      const removalInterrupted = scenario.startsWith("removal interrupted");
      const intactRemoval =
        scenario === "removal interrupted with the original checkout" ||
        scenario === "removal interrupted with a saved backup";
      if (hasBackup) {
        // An older release may hold the only pointer to the private backup in its claim.
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
          (db) => Effect.sync(() => db.prepare("DELETE FROM worktree_backups").run()),
          (db) => Effect.sync(() => db.close()),
        );
        if (scenario === "removal interrupted with a saved backup")
          yield* fileSystem.writeFileString(
            path.join(worktreePath, "new-note"),
            "owner's new note",
          );
        if (scenario === "removal interrupted with a missing saved file")
          yield* fileSystem.remove(path.join(ignoredDir, "settings"));
        if (scenario === "removal interrupted with a missing saved root")
          yield* removeFixtureDirectory(ignoredDir);
      }
      const partialRestore = scenario.startsWith("partially restored");
      const newlyReleased = isNewThread || scenario.startsWith("released with");
      const stage: ReleaseStage = setupPending
        ? "setup"
        : removalInterrupted
          ? "releasing"
          : newlyReleased
            ? "released"
            : "restoring";
      const stageState: WorkspaceState = setupPending
        ? "active"
        : removalInterrupted
          ? "quarantined"
          : "released";
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: stageState,
        releaseStage: stage,
        requestJson: JSON.stringify({
          ...request,
          family: [
            {
              threadId: owner,
              runId: "finished",
              projectId: projection.thread.projectId,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: owner },
            },
            {
              threadId: originalChild,
              runId: "child-run",
              projectId: projection.thread.projectId,
              lineage: childLineage,
            },
          ],
        }),
      });
      if (!removalInterrupted) yield* git(workspaceRoot, ["worktree", "remove", worktreePath]);
      if (aliasWithMissingParent) yield* removeFixtureDirectory(path.dirname(worktreePath));
      const lineage = !isNewThread
        ? childLineage
        : unrelatedThread
          ? projection.thread.lineage
          : {
              parentThreadId: owner,
              relationshipToParent: "fork" as const,
              rootThreadId: scenario === "different lineage root" ? actor : owner,
              ...(["new side chat", "setup pending for a new side chat"].includes(scenario)
                ? { sideChat: true }
                : {}),
            };
      harness.setProjection({ ...projection, thread: { ...projection.thread, lineage } });

      if (
        [
          "unrelated repository",
          "released with a foreign checkout",
          "setup pending in another repository",
        ].includes(scenario)
      ) {
        const otherRepo = path.join(root, "other-project");
        yield* git(root, ["clone", "--quiet", workspaceRoot, otherRepo]);
        yield* git(otherRepo, ["worktree", "add", "-b", branch, worktreePath]);
      } else if (
        scenario === "released with a local file" ||
        scenario === "released with an empty directory"
      ) {
        yield* fileSystem.makeDirectory(worktreePath);
        if (scenario === "released with a local file")
          yield* fileSystem.writeFileString(path.join(worktreePath, "tracked"), "local copy");
      } else if (setupPending || (!isNewThread && !removalInterrupted)) {
        yield* git(workspaceRoot, [
          "worktree",
          "add",
          ...(setupPending || scenario === "complete checkout" || partialRestore
            ? []
            : ["--no-checkout"]),
          worktreePath,
          branch,
        ]);
      }
      if (scenario === "setup pending for a new side chat")
        yield* fileSystem.writeFileString(path.join(worktreePath, "tracked"), "local setup edit");
      if (scenario === "index without files") yield* git(worktreePath, ["read-tree", "HEAD"]);
      if (scenario === "removal interrupted with a missing tracked file" || partialRestore)
        yield* fileSystem.remove(path.join(worktreePath, "remaining"));
      if (scenario === "removal interrupted with replaced Git metadata") {
        const pointer = path.join(worktreePath, ".git");
        yield* fileSystem.writeFileString(
          pointer + ".new",
          yield* fileSystem.readFileString(pointer),
        );
        yield* fileSystem.rename(pointer + ".new", pointer);
      }
      if (scenario === "removal interrupted after the branch moved")
        yield* git(worktreePath, ["commit", "--allow-empty", "-m", "later work"]);
      if (
        scenario === "interrupted with local files" ||
        scenario === "partially restored with an edited file"
      )
        yield* fileSystem.writeFileString(path.join(worktreePath, "tracked"), "local copy");
      if (scenario === "project read failed before restore") {
        harness.getProject.mockReturnValueOnce(
          Effect.fail(
            new ProjectService.ProjectOperationError({ operation: "read-project", cause: "busy" }),
          ),
        );
        const retry = yield* Effect.result(harness.startWithRetry);
        expect(retry).toMatchObject({
          _tag: "Failure",
          failure: {
            cause: { _tag: "WorktreeRecreateError", cause: { _tag: "ProjectOperationError" } },
          },
        });
        expect(harness.open).not.toHaveBeenCalled();
        expect((yield* getWorkspaceInDatabase(dbPath, worktreePath))?.releaseStage).toBe(stage);
      }
      yield* scenario === "released with a local file" ? harness.startWithRetry : harness.start;
      if (
        (removalInterrupted && !intactRemoval) ||
        scenario === "partially restored with an edited file" ||
        scenario === "released with a foreign checkout" ||
        scenario === "released with a local file" ||
        scenario === "unrelated repository" ||
        scenario === "setup pending in another repository" ||
        scenario === "interrupted with local files" ||
        unrelatedThread ||
        scenario === "different lineage root"
      ) {
        expect((yield* getWorkspaceInDatabase(dbPath, worktreePath))?.releaseStage).toBe(stage);
        expect(harness.open).not.toHaveBeenCalled();
        expect(runSetup).not.toHaveBeenCalled();
        if (aliasWithMissingParent) expect(yield* fileSystem.exists(worktreePath)).toBe(false);
        if (removalInterrupted || scenario.startsWith("released with")) {
          expect(harness.projection().turnItems.at(-1)).toMatchObject({
            failure: {
              message: expect.stringContaining(
                removalInterrupted ? "removal was interrupted" : "already occupied",
              ),
            },
          });
        }
        if (hasBackup) {
          expect(
            yield* fileSystem.readFileString(path.join(savedFiles!, "private-cache/settings")),
          ).toBe("private data");
          expect(yield* fileSystem.exists(path.join(ignoredDir, "settings"))).toBe(false);
        }
        if (scenario === "removal interrupted with a missing tracked file")
          expect(yield* fileSystem.exists(path.join(worktreePath, "remaining"))).toBe(false);
        if (
          scenario === "interrupted with local files" ||
          scenario === "partially restored with an edited file" ||
          scenario === "released with a local file"
        )
          expect(yield* fileSystem.readFileString(path.join(worktreePath, "tracked"))).toBe(
            "local copy",
          );
      } else {
        expect(yield* fileSystem.readFileString(path.join(worktreePath, "remaining"))).toBe(
          "second file",
        );
        expect(yield* fileSystem.readFileString(path.join(worktreePath, "tracked"))).toBe(
          scenario === "setup pending for a new side chat" ? "local setup edit" : "from Git",
        );
        expect(runSetup).toHaveBeenCalledTimes(intactRemoval ? 0 : 1);
        expect((yield* getWorkspaceInDatabase(dbPath, worktreePath))?.releaseStage).toBeNull();
        if (savedFiles) {
          expect(yield* fileSystem.readFileString(path.join(worktreePath, "new-note"))).toBe(
            "owner's new note",
          );
          expect(yield* listWorktreeBackups(stateDir)).toMatchObject([
            { savedFiles, threadId: owner, runId: "finished" },
          ]);
          expect(yield* fileSystem.readFileString(path.join(ignoredDir, "settings"))).toBe(
            "private data",
          );
        }
        expect(harness.open).toHaveBeenCalledOnce();
      }
    }).pipe(Effect.provide(layerRealGit), Effect.scoped),
  );
}

effectIt.effect(
  "starts a new checkout at a released family's path only for its own project and branch",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-reallocation-" }),
      );
      const project = path.join(root, "project");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "feature-restore");
      const git = (cwd: string, args: string[]) =>
        driver.execute({ operation: "test.reallocation", cwd, args });
      yield* fs.makeDirectory(project);
      yield* git(project, ["init", "-b", "main"]);
      yield* git(project, ["config", "user.name", "Test"]);
      yield* git(project, ["config", "user.email", "test@example.com"]);
      yield* fs.writeFileString(path.join(project, "tracked"), "base");
      yield* git(project, ["add", "tracked"]);
      yield* git(project, ["commit", "-m", "base"]);
      yield* git(project, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      const owner = ThreadId.make("released-owner");
      const stateDir = path.join(root, "state");
      const dbPath = yield* initOwnershipDb(stateDir);
      yield* queueWorktreeRelease({
        threadId: owner,
        runId: "finished",
        worktreePath,
        durableRef: "refs/heads/main",
        stateDir,
      });
      const queuedRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
      const request = yield* decodeReleaseRequest(queuedRow!.requestJson!);
      const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
      const makeHarness = (workspaceRoot: string) =>
        makeLocalCommandHarness({
          text: "Continue",
          nativeTurn: true,
          worktreesDir,
          worktreePath,
          workspaceRoot,
          fileSystem: fs,
          gitWorkflow,
          runSetup,
        });
      const { projectId } = makeHarness(project).projection().thread;
      const contents = JSON.stringify({
        ...request,
        family: [
          {
            threadId: owner,
            runId: "finished",
            projectId,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: owner },
          },
          {
            threadId: "released-child",
            runId: "finished-child",
            projectId,
            lineage: {
              parentThreadId: owner,
              relationshipToParent: "subagent",
              rootThreadId: owner,
            },
          },
        ],
      });
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "released",
        releaseStage: "released",
        requestJson: contents,
      });
      const start = Effect.fnUntraced(function* (
        workspaceRoot: string,
        branch: string,
        caller: "new owner" | "original family" | "read-only" = "new owner",
      ) {
        const harness = makeHarness(workspaceRoot);
        const projection = harness.projection();
        harness.setProjection({
          ...projection,
          thread: {
            ...projection.thread,
            branch,
            projectId: workspaceRoot === project ? projectId : ProjectId.make("new-project"),
            ...(caller === "original family"
              ? {
                  lineage: {
                    parentThreadId: owner,
                    relationshipToParent: "fork" as const,
                    rootThreadId: owner,
                  },
                }
              : {}),
          },
          runs: projection.runs.map((run) =>
            caller === "read-only" ? { ...run, readOnlyGuestShare: true } : run,
          ),
        });
        yield* harness.start;
        expect(harness.startTurn.mock.calls).toHaveLength(harness.open.mock.calls.length);
        return harness.startTurn.mock.calls.length;
      });
      yield* git(worktreePath, ["switch", "-c", "renamed-original"]);
      const pointer = path.join(worktreePath, ".git");
      // Git hides this file on Windows. Open the existing pointer without creating or truncating it.
      yield* fs.writeFile(pointer, yield* fs.readFile(pointer), { flag: "r+" });
      expect(yield* start(project, "renamed-original")).toBe(0);
      yield* git(project, ["worktree", "remove", worktreePath]);
      yield* git(project, ["worktree", "add", worktreePath, "feature/restore"]);
      expect(yield* start(project, "feature/restore")).toBe(0);
      yield* git(project, ["worktree", "remove", worktreePath]);
      yield* git(project, [
        "worktree",
        "add",
        "--no-checkout",
        "-b",
        "feature-restore",
        worktreePath,
      ]);
      expect(yield* start(project, "feature-restore")).toBe(0);
      expect(yield* fs.exists(path.join(worktreePath, "tracked"))).toBe(false);
      yield* git(worktreePath, ["reset", "--hard", "HEAD"]);
      yield* fs.writeFileString(path.join(worktreePath, "tracked"), "new owner's edit");
      const otherProject = path.join(root, "other-project");
      yield* git(root, ["clone", "--quiet", project, otherProject]);
      for (const [stage, state] of [
        ["releasing", "quarantined"],
        ["restoring", "released"],
        ["setup", "active"],
      ] as const) {
        yield* setReleaseStageInDatabase(dbPath, { worktreePath, state, releaseStage: stage });
        expect(yield* start(project, "feature-restore")).toBe(0);
        yield* setReleaseStageInDatabase(dbPath, {
          worktreePath,
          state: "released",
          releaseStage: "released",
        });
      }
      expect(yield* start(otherProject, "feature-restore")).toBe(0);
      expect(yield* start(project, "feature/restore")).toBe(0);
      expect(yield* start(project, "feature/restore", "original family")).toBe(0);
      expect(yield* start(project, "feature-restore", "original family")).toBe(0);
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "released",
        releaseStage: "released",
        requestJson: JSON.stringify({
          ...(yield* decodeReleaseRequest(contents)),
          identity: "unknown",
        }),
      });
      expect(yield* start(project, "feature-restore")).toBe(0);
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "released",
        releaseStage: "released",
        requestJson: contents,
      });
      expect(yield* start(project, "feature-restore")).toBe(1);
      expect(yield* start(project, "feature-restore", "read-only")).toBe(1);
      const admin = (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const head = (yield* git(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
      const hookRecord = head + "\n" + worktreePath;
      const pending = path.join(admin, pendingFamilyCheckoutHook);
      const running = path.join(admin, runningFamilyCheckoutHook);
      yield* fs.writeFileString(pending, hookRecord);
      yield* fs.writeFileString(running, hookRecord);
      expect(yield* start(project, "feature-restore", "read-only")).toBe(0);
      expect(yield* fs.readFileString(running)).toBe(hookRecord);
      expect(yield* fs.readFileString(pending)).toBe(hookRecord);
      yield* fs.remove(running);
      yield* fs.remove(pending);
      const releasedRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
      expect(releasedRow?.releaseStage).toBe("released");
      expect(releasedRow?.requestJson).toBe(contents);
      expect(yield* fs.readFileString(path.join(worktreePath, "tracked"))).toBe("new owner's edit");
      yield* git(worktreePath, ["add", "tracked"]);
      yield* git(worktreePath, ["commit", "-m", "new owner's work"]);
      yield* git(project, ["worktree", "remove", worktreePath]);
      yield* git(otherProject, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      expect(yield* start(otherProject, "feature/restore")).toBe(1);
      expect(yield* start(project, "feature/restore", "original family")).toBe(0);
      const finalRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
      expect(finalRow?.releaseStage).toBe("released");
      expect(finalRow?.requestJson).toBe(contents);
      expect(runSetup).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);

effectIt.effect.each([
  {
    name: "resumes the claimant after an intact removal interruption",
    state: "intact",
    owner: true,
    allowsStart: true,
  },
  {
    name: "holds the claimant after a partial removal",
    state: "partial",
    owner: true,
    allowsStart: false,
  },
  {
    name: "holds the claimant while the original Windows checkout is staged",
    state: "windows staged",
    owner: true,
    allowsStart: false,
  },
  {
    name: "finishes a verified partial Windows setup release after its durable ref advances",
    state: "verified partial setup",
    owner: true,
    allowsStart: true,
  },
  {
    name: "preserves a changed dependency in a staged Windows setup release",
    state: "verified changed setup",
    owner: true,
    allowsStart: false,
  },
  {
    name: "holds a staged Windows setup release after its durable ref is rewritten",
    state: "verified rewritten anchor",
    owner: true,
    allowsStart: false,
  },
  {
    name: "holds an unrelated chat while removal is claimed",
    state: "intact",
    owner: false,
    allowsStart: false,
  },
  {
    name: "recovers a missing checkout for its recorded owner",
    state: "missing",
    owner: true,
    allowsStart: true,
  },
  {
    name: "recreates an unregistered Windows checkout with an empty removal stage",
    state: "windows unregistered",
    owner: true,
    allowsStart: true,
  },
  {
    name: "recovers a missing checkout while another Windows release is staged",
    state: "sibling staged",
    owner: true,
    allowsStart: true,
  },
  {
    name: "holds an unrelated chat at the missing path",
    state: "missing",
    owner: false,
    allowsStart: false,
  },
  {
    name: "holds the former owner when a replacement occupies the path",
    state: "replacement",
    owner: true,
    allowsStart: false,
  },
  {
    name: "allows the unrelated owner of a complete replacement",
    state: "replacement",
    owner: false,
    allowsStart: true,
  },
  {
    name: "holds an unrelated owner of a checkout without an index",
    state: "no-index",
    owner: false,
    allowsStart: false,
  },
  {
    name: "holds setup before Git writes its index",
    state: "setup without index",
    owner: true,
    allowsStart: false,
  },
  {
    name: "holds setup during Git's initializing lock",
    state: "setup locked",
    owner: true,
    allowsStart: false,
  },
  {
    name: "holds setup with an index but missing tracked files",
    state: "setup missing file",
    owner: true,
    allowsStart: false,
  },
  {
    name: "retries setup with modified and untracked files",
    state: "setup retry",
    owner: true,
    allowsStart: true,
  },
] as const)("singleton release $name", ({ state, owner, allowsStart }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-singleton-restore-" }),
    );
    const workspaceRoot = path.join(root, "project");
    const worktreesDir = path.join(root, "worktrees");
    const worktreePath = path.join(worktreesDir, "project", "restore");
    const tracked = path.join(worktreePath, "tracked");
    const remaining = path.join(worktreePath, "remaining");
    const oldBranch = "feature/restore";
    const newBranch = "feature-restore";
    const git = (cwd: string, args: string[]) =>
      driver.execute({ operation: "test.singletonRestore", cwd, args });
    yield* fs.makeDirectory(workspaceRoot);
    yield* git(workspaceRoot, ["init", "-b", "main"]);
    yield* git(workspaceRoot, ["config", "user.name", "Test"]);
    yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
    yield* fs.writeFileString(path.join(workspaceRoot, "tracked"), "original");
    yield* fs.writeFileString(path.join(workspaceRoot, "remaining"), "preserved");
    const unregistered = state === "windows unregistered";
    const changedSetup = state === "verified changed setup";
    const rewrittenAnchor = state === "verified rewritten anchor";
    const interruptedSetup = state === "verified partial setup" || changedSetup || rewrittenAnchor;
    if (interruptedSetup)
      yield* fs.writeFileString(path.join(workspaceRoot, ".gitignore"), ".t3/\nnode_modules/\n");
    yield* git(workspaceRoot, ["add", "."]);
    yield* git(workspaceRoot, ["commit", "-m", "base"]);
    yield* git(workspaceRoot, ["worktree", "add", "-b", oldBranch, worktreePath]);
    const isSetup = state.startsWith("setup ");
    if (interruptedSetup) {
      const marker = "83c3b572-0640-4e21-bdc7-c24f84a7830c\n";
      yield* fs.makeDirectory(path.join(worktreePath, ".t3"));
      yield* fs.writeFileString(path.join(worktreePath, ".t3", "setup-done"), marker);
      yield* fs.makeDirectory(path.join(worktreePath, "node_modules"));
      yield* fs.writeFileString(path.join(worktreePath, "node_modules", "installed.js"), "module");
      const admin = gitOutputLine(
        (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).stdout,
      );
      const head = gitOutputLine((yield* git(worktreePath, ["rev-parse", "HEAD"])).stdout);
      yield* Effect.promise(async (signal) =>
        writeSetupProof(admin, path.join(admin, "pending-setup"), {
          root: await NodeFSP.realpath(workspaceRoot),
          checkout: setupFileStamp(
            await NodeFSP.lstat(path.join(worktreePath, ".git"), { bigint: true }),
          ),
          head,
          marker,
          ...(await sealSetupTrees(worktreePath, ["node_modules"], signal)),
          markerMetadataV1: await sealSetupMarkers(worktreePath, "setup-done", signal),
          links: [],
        }),
      );
    }
    if (isSetup) {
      yield* fs.writeFileString(path.join(workspaceRoot, ".git/info/exclude"), "private.txt\n");
      yield* fs.writeFileString(path.join(worktreePath, "private.txt"), "saved private data");
    }
    const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
    const harness = makeLocalCommandHarness({
      text: "Continue",
      nativeTurn: true,
      workspaceRoot,
      worktreesDir,
      worktreePath,
      fileSystem: fs,
      gitWorkflow,
      runSetup,
    });
    const stateDir = path.join(root, "state");
    const dbPath = yield* initOwnershipDb(stateDir);
    const queue = queueWorktreeRelease({
      threadId: owner ? harness.projection().thread.id : "old-owner",
      runId: "finished",
      worktreePath,
      durableRef: "refs/heads/main",
      stateDir,
      saveIgnored: isSetup,
    });
    const { savedFiles } = yield* unregistered
      ? queue.pipe(Effect.provideService(HostProcess.Platform, "win32"))
      : queue;
    const queuedRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
    const contents = queuedRow!.requestJson!;
    const release = yield* decodeReleaseRequest(contents);
    expect(release.family).toBeUndefined();
    const staged = state === "windows staged";
    const siblingStaged = state === "sibling staged";
    const missing = state === "missing" || siblingStaged || unregistered;
    const stage = windowsRemovalStage(worktreePath);
    const removing =
      state === "intact" || state === "partial" || staged || interruptedSetup || unregistered;
    const stageName: ReleaseStage = removing ? "releasing" : isSetup ? "setup" : "released";
    const stageState: WorkspaceState = removing ? "quarantined" : isSetup ? "active" : "released";
    yield* setReleaseStageInDatabase(dbPath, {
      worktreePath,
      state: stageState,
      releaseStage: stageName,
    });
    let lock: string | undefined;
    if (removing) {
      if (state === "partial") yield* fs.remove(tracked);
      if (staged || unregistered) yield* fs.rename(worktreePath, stage);
      if (unregistered) {
        yield* git(workspaceRoot, ["worktree", "remove", "--", worktreePath]);
        for (const name of ["tracked", "remaining", ".git"])
          yield* fs.remove(path.join(stage, name));
      }
      if (interruptedSetup) {
        expect(release.requiresSetupProof).toBe(true);
        const operation = "test.singletonRestore.interruptedSetup";
        const prepared = yield* prepareLinkedWorktreeRemoval({
          operation,
          cwd: workspaceRoot,
          worktreePath,
          force: false,
          release: { ...release, setupReceiptHash: releaseDigest(contents) },
          execute: driver.execute,
          awaitIndexRefresh: driver.awaitWorktreeIndexRefresh,
          run: (args) => driver.execute({ operation, cwd: workspaceRoot, args }),
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              target === path.join(stage, "node_modules", "installed.js")
                ? fs.remove(path.join(target, "locked"))
                : fs.remove(target, options),
          }),
        );
        yield* Effect.flip(prepared);
        expect(yield* fs.exists(path.join(stage, ".t3", "setup-done"))).toBe(false);
        expect(yield* fs.exists(path.join(stage, "node_modules", "installed.js"))).toBe(true);
        if (changedSetup)
          yield* fs.writeFileString(
            path.join(stage, "node_modules", "installed.js"),
            "owner edits",
          );
        if (rewrittenAnchor) {
          const unrelated = gitOutputLine(
            (yield* git(workspaceRoot, [
              "commit-tree",
              `${release.head}^{tree}`,
              "-m",
              "Rewrite durable ref",
            ])).stdout,
          );
          yield* git(workspaceRoot, ["update-ref", "refs/heads/main", unrelated]);
        } else if (!changedSetup) {
          yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "Advance durable ref"]);
        }
      }
    } else {
      yield* git(workspaceRoot, ["worktree", "remove", "--force", worktreePath]);
      if (!missing) {
        yield* git(workspaceRoot, [
          "worktree",
          "add",
          ...(state === "no-index" || state === "setup without index" ? ["--no-checkout"] : []),
          ...(isSetup ? [] : ["-b", newBranch]),
          worktreePath,
          ...(isSetup ? [oldBranch] : []),
        ]);
        if (isSetup) {
          const admin = (yield* git(worktreePath, [
            "rev-parse",
            "--absolute-git-dir",
          ])).stdout.trim();
          expect(yield* fs.exists(path.join(admin, "index"))).toBe(state !== "setup without index");
          yield* fs.writeFileString(
            path.join(worktreePath, "setup.local"),
            "retain local setup output",
          );
          if (state === "setup locked") {
            lock = path.join(admin, "locked");
            yield* fs.writeFileString(lock, "initializing\n");
          }
          if (state === "setup missing file") yield* fs.remove(tracked);
          if (state === "setup retry") yield* fs.writeFileString(tracked, "tracked setup edit");
        }
        if (state === "replacement") yield* fs.writeFileString(tracked, "new owner's edit");
        if (!owner) {
          const projection = harness.projection();
          harness.setProjection({
            ...projection,
            thread: { ...projection.thread, branch: newBranch },
          });
        }
      }
    }

    if (siblingStaged) {
      const sibling = path.join(worktreesDir, "project", "sibling");
      yield* git(workspaceRoot, ["worktree", "add", "-b", "sibling", sibling]);
      yield* queueWorktreeRelease({
        threadId: "sibling-owner",
        runId: "finished",
        worktreePath: sibling,
        durableRef: "refs/heads/main",
        stateDir,
      });
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath: sibling,
        state: "quarantined",
        releaseStage: "releasing",
      });
      yield* fs.rename(sibling, windowsRemovalStage(sibling));
      yield* harness.start.pipe(Effect.provideService(HostProcess.Platform, "win32"));
      const siblingRow = yield* getWorkspaceInDatabase(dbPath, sibling);
      const request = yield* decodeReleaseRequest(siblingRow!.requestJson!);
      expect(
        yield* restoreStagedWindowsCheckout(workspaceRoot, request).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        ),
      ).toBe(true);
      expect(yield* fs.readFileString(path.join(sibling, "remaining"))).toBe("preserved");
    } else if (staged || interruptedSetup || unregistered)
      yield* harness.start.pipe(Effect.provideService(HostProcess.Platform, "win32"));
    else yield* harness.start;

    expect(harness.open).toHaveBeenCalledTimes(allowsStart ? 1 : 0);
    expect(harness.startTurn).toHaveBeenCalledTimes(allowsStart ? 1 : 0);
    expect(runSetup).toHaveBeenCalledTimes(
      allowsStart && (missing || isSetup || interruptedSetup) ? 1 : 0,
    );
    const afterRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
    if (allowsStart && owner) expect(afterRow?.releaseStage).toBeNull();
    else {
      expect(afterRow?.releaseStage).toBe(stageName);
      expect(afterRow?.requestJson).toBe(contents);
    }
    expect(yield* fs.exists(worktreePath)).toBe(
      !staged && !changedSetup && !rewrittenAnchor && (!missing || allowsStart),
    );
    if (unregistered) expect(yield* fs.exists(stage)).toBe(false);
    if (changedSetup)
      expect(yield* fs.readFileString(path.join(stage, "node_modules", "installed.js"))).toBe(
        "owner edits",
      );
    if (rewrittenAnchor)
      expect(yield* fs.readFileString(path.join(stage, "node_modules", "installed.js"))).toBe(
        "module",
      );
    if (state === "replacement") expect(yield* fs.readFileString(tracked)).toBe("new owner's edit");
    if (
      state === "partial" ||
      state === "no-index" ||
      state === "setup without index" ||
      state === "setup missing file"
    )
      expect(yield* fs.exists(tracked)).toBe(false);
    if (removing && !changedSetup && !rewrittenAnchor)
      expect(yield* fs.readFileString(staged ? path.join(stage, "remaining") : remaining)).toBe(
        "preserved",
      );
    if (staged)
      expect((yield* git(workspaceRoot, ["worktree", "list", "--porcelain"])).stdout).toContain(
        "branch refs/heads/" + oldBranch,
      );
    if (isSetup) {
      if (savedFiles === undefined) return yield* Effect.die("Expected a private backup.");
      expect(yield* fs.readFileString(path.join(savedFiles, "private.txt"))).toBe(
        "saved private data",
      );
      expect(yield* listWorktreeBackups(path.join(root, "state"))).toMatchObject([
        { savedFiles, threadId: harness.projection().thread.id, runId: "finished" },
      ]);
      expect(yield* fs.readFileString(path.join(worktreePath, "setup.local"))).toBe(
        "retain local setup output",
      );
      if (lock !== undefined) expect(yield* fs.readFileString(lock)).toBe("initializing\n");
      if (state === "setup retry")
        expect(yield* fs.readFileString(tracked)).toBe("tracked setup edit");
    }
  }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);

effectIt.effect.each([
  { share: "open", checkout: "missing", blocked: true },
  { share: "closed", checkout: "setup pending", blocked: true },
  { share: "closed", checkout: "replacement receipt", blocked: false },
  { share: "open", checkout: "intact", blocked: false },
  { share: "unsupported", checkout: "missing", blocked: true },
] as const)(
  "keeps worktree startup read-only for $checkout when the guest link is $share",
  ({ share, checkout, blocked }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-read-only-turn-" }),
      );
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "checkout");
      const stateDir = path.join(root, "state");
      const pruneWorktrees = vi.fn(() => Effect.void);
      const createWorktree = vi.fn(() => Effect.succeed({} as never));
      const recoverInterruptedWorktree = vi.fn(() => Effect.void);
      const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
      const harness = makeLocalCommandHarness({
        text: "Continue",
        fileSystem: fs,
        worktreesDir,
        worktreePath,
        nativeTurn: true,
        realGuard: checkout === "missing",
        gitWorkflowMock: {
          pruneWorktrees,
          createWorktree,
          recoverInterruptedWorktree,
          listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
          currentBranch: () => Effect.succeed("feature/restore"),
        },
        runSetup,
      });
      const projection = harness.projection();
      if (checkout === "missing") {
        yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
      } else {
        yield* fs.makeDirectory(worktreePath, { recursive: true });
      }
      const stage: ReleaseStage | null =
        checkout === "setup pending"
          ? "setup"
          : checkout === "replacement receipt"
            ? "released"
            : null;
      let dbPath: string | undefined;
      let contents: string | undefined;
      if (stage !== null) {
        dbPath = yield* initOwnershipDb(stateDir);
        contents = yield* seedReleaseStageInDatabase(dbPath, {
          worktreePath,
          state: stage === "setup" ? "active" : "released",
          releaseStage: stage,
          request: {
            threadId:
              checkout === "replacement receipt"
                ? ThreadId.make("former-owner")
                : projection.thread.id,
            runId: RunId.make("finished"),
            worktreePath,
            branch: checkout === "replacement receipt" ? "old-branch" : projection.thread.branch!,
            durableRef: "refs/heads/main",
            head: "1".repeat(40),
            identity: "1/2/3/4",
          },
        });
      }
      harness.setProjection({
        ...projection,
        thread: {
          ...projection.thread,
          guestShare:
            share === "closed"
              ? null
              : {
                  id: GuestShareId.make("read-only-link"),
                  host: "example.test",
                  access: "read-only",
                  createdAt: "2026-09-04T11:00:00Z",
                  expiresAt: "2026-09-04T13:00:00Z",
                  guestName: "Guest",
                  messages: [],
                },
        },
        runs: projection.runs.map((run) =>
          share === "closed" ? { ...run, readOnlyGuestShare: true } : run,
        ),
      });
      if (share === "unsupported") {
        harness.resolveRuntimePolicy.mockReturnValue(
          Effect.fail(
            new RuntimePolicy.RuntimePolicyReadOnlyUnsupportedError({
              threadId: projection.thread.id,
              providerInstanceId: harness.newInstanceId,
            }),
          ),
        );
      }

      yield* harness.startWithRetry;

      expect(pruneWorktrees).not.toHaveBeenCalled();
      expect(createWorktree).not.toHaveBeenCalled();
      if (checkout === "replacement receipt") {
        expect(recoverInterruptedWorktree.mock.calls).toEqual([
          [
            worktreePath,
            expect.any(String),
            projection.thread.branch,
            { replacementOf: "1/2/3/4" },
          ],
        ]);
      } else {
        expect(recoverInterruptedWorktree).not.toHaveBeenCalled();
      }
      expect(runSetup).not.toHaveBeenCalled();
      if (stage !== null) {
        const row = yield* getWorkspaceInDatabase(dbPath!, worktreePath);
        expect(row?.releaseStage).toBe(stage);
        expect(row?.requestJson).toBe(contents);
      }
      if (blocked) {
        expect(harness.startTurn).not.toHaveBeenCalled();
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems.at(-1)).toMatchObject(
          share === "unsupported"
            ? { title: "Provider cannot run read-only" }
            : {
                failure: {
                  class: "permission_error",
                  message: expect.stringContaining("read-only"),
                },
              },
        );
      } else {
        expect(harness.startTurn).toHaveBeenCalledOnce();
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

effectIt.effect.each([
  { author: "owner on web", source: "web", retry: true },
  { author: "owner on mobile", source: "mobile", retry: true },
  { author: "approved guest", source: "web", retry: false },
  { author: "server follow-up", source: "server", retry: false },
  { author: "continuation of existing work", source: "web", retry: false },
] as const)(
  "uses only fresh owner input to retry a failed checkout hook ($author)",
  ({ author, source, retry }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-hook-retry-policy-" }),
      );
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "checkout");
      const stateDir = path.join(root, "state");
      const dbPath = yield* initOwnershipDb(stateDir);
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      yield* fs.writeFileString(path.join(worktreePath, ".git"), "Git registration fixture");
      const recoverInterruptedWorktree = vi.fn<
        GitWorkflow.GitWorkflowService["Service"]["recoverInterruptedWorktree"]
      >((_cwd, _project, _branch, options) =>
        options?.followUpAt === undefined
          ? Effect.fail(
              new GitCommandError({
                operation: familyHookOperation,
                command: "checkout hook",
                cwd: worktreePath,
                detail: "The checkout hook needs a new follow-up.",
              }),
            )
          : Effect.void,
      );
      const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
      const harness = makeLocalCommandHarness({
        text: "Continue",
        fileSystem: fs,
        worktreesDir,
        worktreePath,
        nativeTurn: true,
        gitWorkflowMock: { recoverInterruptedWorktree },
        runSetup,
      });
      const projection = harness.projection();
      yield* seedReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "released",
        releaseStage: "restoring",
        request: {
          threadId: projection.thread.id,
          runId: RunId.make("finished"),
          worktreePath,
          branch: projection.thread.branch!,
          durableRef: "refs/heads/main",
          head: "1".repeat(40),
          identity: "original",
        },
      });
      harness.setProjection({
        ...projection,
        runs: projection.runs.map((run) =>
          author === "continuation of existing work" ? { ...run, demandId: null } : run,
        ),
        messages: projection.messages.map((message) => ({
          ...message,
          creationSource: source,
          ...(author === "approved guest"
            ? {
                context: {
                  version: 1 as const,
                  records: [],
                  guest: {
                    guestMessageId: GuestMessageId.make("guest-message"),
                    name: "Guest",
                    text: message.text,
                  },
                },
              }
            : {}),
        })),
      });

      yield* harness.startWithRetry;

      expect(
        recoverInterruptedWorktree.mock.calls.map(([, , , options]) => options?.followUpAt),
      ).toEqual([retry ? DateTime.toEpochMillis(projection.messages[0]!.createdAt) : undefined]);
      expect(runSetup).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(harness.startTurn).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect((yield* getWorkspaceInDatabase(dbPath, worktreePath))?.releaseStage).toBe(
        retry ? null : "restoring",
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

effectIt.effect(
  "holds a damaged release receipt before setup and settles the start without retrying",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-invalid-receipt-" }),
      );
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "checkout");
      const stateDir = path.join(root, "state");
      const dbPath = yield* initOwnershipDb(stateDir);
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      yield* seedReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "released",
        releaseStage: "restoring",
        request: {
          threadId: ThreadId.make("thread-native-account-command"),
          runId: RunId.make("finished"),
          worktreePath,
          branch: "feature/restore",
          durableRef: "refs/heads/main",
          head: "1".repeat(40),
          identity: "original",
        },
      });
      const invalid = "unrecognized receipt content";
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "released",
        releaseStage: "restoring",
        requestJson: invalid,
      });
      const harness = makeLocalCommandHarness({
        text: "Continue",
        fileSystem: fs,
        worktreesDir,
        worktreePath,
      });
      yield* harness.startWithRetry;
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      const failure = harness.projection().turnItems.at(-1);
      expect(failure).toMatchObject({
        failure: { message: expect.stringContaining(worktreePath) },
      });
      expect(JSON.stringify(failure)).not.toContain(invalid);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.createWorktree).not.toHaveBeenCalled();
      const row = yield* getWorkspaceInDatabase(dbPath, worktreePath);
      expect(row?.releaseStage).toBe("restoring");
      expect(row?.requestJson).toBe(invalid);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

effectIt.effect("cancels recovered synchronous setup and unblocks the awaiting run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-recovered-setup-cancel-" }),
    );
    const project = path.join(root, "project");
    const worktreesDir = path.join(root, "worktrees");
    const checkout = path.join(worktreesDir, "project", "checkout");
    const stateDir = path.join(root, "state");
    const dbPath = yield* initOwnershipDb(stateDir);
    const git = (args: string[]) =>
      driver.execute({ operation: "test.setupCancellation", cwd: project, args });
    yield* fs.makeDirectory(project);
    yield* git(["init", "-b", "main"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "user.email", "test@example.com"]);
    yield* fs.writeFileString(path.join(project, "tracked"), "base");
    yield* git(["add", "tracked"]);
    yield* git(["commit", "-m", "base"]);
    yield* git(["worktree", "add", "-b", "feature/restore", checkout]);
    const worktreePath = yield* fs.realPath(checkout);
    yield* seedReleaseStageInDatabase(dbPath, {
      worktreePath,
      state: "active",
      releaseStage: "setup",
      request: {
        threadId: ThreadId.make("thread-native-account-command"),
        runId: RunId.make("finished"),
        worktreePath,
        branch: "feature/restore",
        durableRef: "refs/heads/main",
        identity: "removed checkout",
        head: "1".repeat(40),
      },
    });
    const cancel = vi.fn();
    const harness = makeLocalCommandHarness({
      text: "Continue",
      fileSystem: fs,
      worktreesDir,
      worktreePath,
      workspaceRoot: project,
      gitWorkflow,
      runSetup: () =>
        Effect.succeed({
          status: "started",
          scriptId: "install",
          scriptName: "Install",
          scriptCommand: "install",
          terminalId: "setup-install",
          cwd: worktreePath,
          async: false,
          completion: Effect.never,
          cancel: Effect.sync(cancel),
        }),
    });
    yield* harness.withRuntime(
      Effect.gen(function* () {
        const starter = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const { thread, runs } = harness.projection();
        const start = yield* starter
          .start({ threadId: thread.id, runId: runs[0]!.id, willRetry: true })
          .pipe(Effect.forkScoped);
        yield* tracker.stream(thread.id).pipe(
          Stream.filter((snapshot) => snapshot?.setupScript != null),
          Stream.runHead,
        );
        expect(yield* tracker.cancel(thread.id)).toBe(true);
        yield* Fiber.join(start);
        expect(cancel).toHaveBeenCalledOnce();
        expect((yield* tracker.get(thread.id))?.phase).toBe("cancelled");
        expect(harness.projection().runs.at(-1)?.status).toBe("cancelled");
        expect(harness.open).not.toHaveBeenCalled();
        expect((yield* getWorkspaceInDatabase(dbPath, worktreePath))?.releaseStage).toBe("setup");
        expect(yield* fs.exists(worktreePath)).toBe(true);
      }),
    );
  }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);

effectIt.effect(
  "preserves recreation interrupts and retries, then fails the final attempt before provider start",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-recreate-failure-",
      });
      const worktreePath = path.join(worktreesDir, "project", "restore");
      const workspaceRoot = path.join(worktreesDir, "repo");
      yield* fileSystem.makeDirectory(workspaceRoot);
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreesDir,
        worktreePath,
        workspaceRoot,
        fileSystem,
        realGuard: true,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementationOnce(() => Effect.interrupt);
      harness.createWorktree.mockImplementation(() =>
        Effect.fail(
          new GitCommandError({
            operation: "worktree-add",
            command: "git worktree add",
            cwd: "/tmp/native-account-project",
            detail: "fatal: private git diagnostic",
          }),
        ),
      );

      const interrupted = yield* Effect.exit(harness.start);
      expect(interrupted._tag).toBe("Failure");
      if (interrupted._tag === "Failure")
        expect(Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
      expect(harness.events).toEqual([]);
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      const retry = yield* Effect.result(harness.startWithRetry);
      expect(retry).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderTurnStartError" } });
      expect(harness.events).toEqual([]);
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      yield* harness.start;
      expect(harness.createWorktree).toHaveBeenCalledTimes(3);
      expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.turnItems).toMatchObject([
        {
          type: "error",
          failure: {
            message: `Could not recreate the worktree for branch 'feature/restore' at ${worktreePath}.`,
          },
        },
      ]);
      expect(JSON.stringify(harness.events)).not.toContain("private git diagnostic");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

effectIt.effect("recovers an abandoned failed turn before continuing its native conversation", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "failed", turnStatus: "running" },
    });

    yield* harness.start;

    expect(harness.interruptTurn).toHaveBeenCalledOnce();
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    expect(harness.projection().providerTurns[0]).toMatchObject({
      status: "interrupted",
      completedAt: expect.anything(),
    });
    // The restarted runtime can never report the end of the tool call the failed run left open.
    expect(
      harness.projection().turnItems.find((item) => item.id === "previous-tool-call"),
    ).toMatchObject({ status: "interrupted", completedAt: expect.anything() });
    expect(harness.startRootRun).toHaveBeenCalledOnce();
    expect(harness.startRootRun.mock.calls[0]?.[0].providerThread.nativeThreadRef?.nativeId).toBe(
      "existing-native-conversation",
    );
  }),
);

effectIt.effect(
  "recovers a running turn its interrupted run left behind on a superseded attempt",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        previousTurn: { runStatus: "interrupted", turnStatus: "running", supersededTurn: true },
      });

      yield* harness.start;

      expect(harness.interruptTurn).toHaveBeenCalledOnce();
      // The steered attempt's turn was already interrupted in the fixture; the
      // repair this asserts is the running turn left on the superseded attempt.
      const abandoned = harness
        .projection()
        .providerTurns.find((turn) => turn.id === ProviderTurnId.make("previous-provider-turn"));
      expect(abandoned).toMatchObject({
        status: "interrupted",
        completedAt: expect.anything(),
      });
      expect(harness.projection().runs.at(-1)?.status).toBe("running");
      expect(harness.startRootRun).toHaveBeenCalledOnce();
    }),
);

it("finds abandoned turns in a long history reading each record a bounded number of times", () => {
  let reads = 0;
  const counted = <T extends object>(record: T): T =>
    new Proxy(record, {
      get: (target, key, receiver) => {
        reads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
  const providerThreadId = ProviderThreadId.make("provider-thread-long-history");
  const endings = ["failed", "interrupted", "cancelled"] as const;
  const runs = [];
  const attempts = [];
  const providerTurns = [];
  for (let index = 0; index < 2_000; index += 1) {
    // Every tenth run ended without completing, after a steering restart.
    const status = index % 10 === 0 ? endings[(index / 10) % endings.length]! : "completed";
    const attemptIds = status === "completed" ? [`a${index}`] : [`a${index}-steered`, `a${index}`];
    runs.push({
      id: `r${index}`,
      ordinal: index + 1,
      status,
      providerThreadId,
      activeAttemptId: attemptIds.at(-1),
    });
    for (const attemptId of attemptIds) {
      attempts.push({ id: attemptId, runId: `r${index}` });
      const running = attemptId === "a10-steered" || attemptId === "a20" || attemptId === "a21";
      providerTurns.push({
        id: `t-${attemptId}`,
        providerThreadId,
        runAttemptId: attemptId,
        status: running ? "running" : "completed",
      });
    }
  }
  const projection = {
    runs: runs.map(counted),
    attempts: attempts.map(counted),
    providerTurns: providerTurns.map(counted),
  } as unknown as Parameters<typeof ProviderTurnStart.abandonedProviderTurns>[0];

  const abandoned = ProviderTurnStart.abandonedProviderTurns(
    projection,
    { ordinal: 2_001 },
    providerThreadId,
  );

  expect(abandoned.map(({ turn, run }) => [turn.id, run.id])).toEqual([
    ["t-a10-steered", "r10"],
    ["t-a20", "r20"],
  ]);
  const records = runs.length + attempts.length + providerTurns.length;
  expect(reads).toBeLessThanOrEqual(4 * records);
});

effectIt.effect("sends new steering text when restarting a manual continuation", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "New steering instruction",
      manualContinuation: true,
      steeringRestart: true,
      nativeResumeUnsupported: true,
      sideChat: { contextRun: "delivered" },
    });
    yield* harness.start;
    expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe("New steering instruction");
    expect(harness.startRootRun.mock.calls[0]?.[0].resume).toBe(false);
  }),
);

effectIt.effect.each([true, false])(
  "automatic recovery prompts only providers without native resume (unsupported: %s)",
  (nativeResumeUnsupported) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        automaticContinuation: true,
        nativeResumeUnsupported,
        sideChat: { contextRun: "delivered" },
      });
      yield* harness.start;
      expect(harness.settledRuns).toEqual([]);
      expect(harness.startTurn).toHaveBeenCalledOnce();
      const turn = harness.startTurn.mock.calls[0]?.[0];
      expect(turn?.resume === true).toBe(!nativeResumeUnsupported);
      expect(turn?.message.text).toBe(
        nativeResumeUnsupported ? "Continue where you left off." : "",
      );
    }),
);

effectIt.effect("refuses unsupported resume instead of manufacturing a user prompt", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "",
      manualContinuation: true,
      nativeResumeUnsupported: true,
      sideChat: { contextRun: "delivered" },
    });
    yield* harness.start;
    expect(harness.startTurn).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.settledRuns).toEqual(["failed"]);
    expect(harness.projection().turnItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "error",
          failure: expect.objectContaining({
            message:
              "This provider cannot resume without a new message. Send a message to continue.",
          }),
        }),
      ]),
    );
  }),
);

effectIt.effect.each([
  { contextRun: "current" },
  { contextRun: "failed", switchedProvider: true },
] as const)(
  "a resume that carries pending context asks a provider without native resume to continue: %j",
  (sideChat) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        nativeResumeUnsupported: true,
        sideChat,
      });
      yield* harness.start;
      expect(harness.settledRuns).toEqual([]);
      expect(harness.startTurn.mock.calls.map(([turn]) => turn.message.text)).toEqual([
        withInlineContext("SIDE_CHAT_CONTEXT", "Continue where you left off."),
      ]);
    }),
);

effectIt.effect.each([
  { contextRun: "current", runtimeMode: "full-access", context: "SIDE_CHAT_CONTEXT" },
  { contextRun: "failed", runtimeMode: "full-access", context: "SIDE_CHAT_CONTEXT" },
  { contextRun: "cancelled", runtimeMode: "full-access", context: "SIDE_CHAT_CONTEXT" },
  {
    contextRun: "failed",
    switchedProvider: true,
    runtimeMode: "full-access",
    context: "SIDE_CHAT_CONTEXT",
  },
  { contextRun: "delivered", runtimeMode: "full-access", context: "" },
  { contextRun: "delivered", runtimeMode: "full-access", context: "", unsentResume: true },
  {
    contextRun: "delivered",
    runtimeMode: "full-access",
    context: "",
    unsentResume: true,
    repeatedResume: true,
  },
  {
    contextRun: "delivered",
    runtimeMode: "full-access",
    context: "",
    unsentResume: true,
    acceptedResume: true,
  },
  {
    contextRun: "delivered",
    runtimeMode: "full-access",
    context: "",
    unsentResume: true,
    acceptedResume: true,
    restartedResume: true,
  },
  {
    contextRun: "current",
    threadRuntimeMode: "approval-required",
    runtimeMode: "approval-required",
    context: "SIDE_CHAT_CONTEXT",
  },
] as const)(
  "sends side chat context inline once, for the first turn that reaches the provider: %j",
  ({ runtimeMode, context, ...sideChat }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "",
        manualContinuation: true,
        sideChat,
      });

      yield* harness.start;

      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({ runtimePolicy: expect.objectContaining({ runtimeMode }) }),
      );
      const resendsOriginal =
        "unsentResume" in sideChat &&
        (!("acceptedResume" in sideChat) || "restartedResume" in sideChat);
      const texts = harness.startTurn.mock.calls.map(([turn]) => turn.message.text);
      expect(texts).toHaveLength(1);
      if (resendsOriginal || context === "") {
        expect(texts[0]).toBe(
          withInlineContext(context, resendsOriginal ? "Original request" : ""),
        );
      } else {
        // A resume that has to carry context still tells the agent to continue.
        const contextPrefix = withInlineContext(context, "");
        expect(texts[0]?.startsWith(contextPrefix)).toBe(true);
        expect(texts[0]?.slice(contextPrefix.length).trim()).not.toBe("");
      }
      expect(harness.startTurn.mock.calls[0]?.[0].resume === true).toBe(
        context === "" && !resendsOriginal,
      );
      expect(harness.projection().contextHandoffs).toMatchObject([
        {
          id: "side-chat-context",
          toProviderThreadId: "new-provider-thread",
          delivery: { nativeThreadId: "side-chat-native", status: "inline" },
        },
      ]);
    }),
);

effectIt.effect.each([
  { restartRetry: "unsent", note: "" },
  { restartRetry: "unconfirmed", note: RESTART_RESEND_NOTE },
] as const)(
  "warns the agent when a restart may have sent this message already: %j",
  ({ restartRetry, note }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Rebase onto main",
        nativeTurn: true,
        restartRetry,
      });

      yield* harness.start;

      expect(harness.startTurn.mock.calls.map(([turn]) => turn.message.text)).toEqual([
        withInlineContext(note, "Rebase onto main"),
      ]);
    }),
);
effectIt.effect.each([
  { told: true },
  // A session that was already running may drain what it buffered instead of sending this text.
  { wake: true, sessionLive: true, told: false },
  { wake: true, sessionLive: false, told: true },
  // A wake's text was written before this work was recorded.
  { continues: "lost-work", told: true },
  // A turn that only resumes may send no text at all.
  { continues: "cut-turn", told: false, resumesNatively: true },
  // Its agent learns the ids of the delegated tasks its cut turn started only from this text.
  { continues: "cut-turn", delegatedTasks: true, told: true },
] as const)(
  "tells its agent the background work a closing session recorded while this one opened: %j",
  ({ told, ...turn }) =>
    Effect.gen(function* () {
      const text = !("continues" in turn)
        ? "Is the build done?"
        : "delegatedTasks" in turn
          ? `${restartDelegatedTasksNote([
              {
                id: NodeId.make("node:delegated-task:cut"),
                childThreadId: ThreadId.make("thread:delegated-task:cut"),
                title: "Fix the build",
                prompt: "Fix the build",
                status: "running",
              },
            ])}\n\n${CONTINUE_PROMPT}`
          : CONTINUE_PROMPT;
      const harness = makeLocalCommandHarness({
        text,
        nativeTurn: true,
        sessionLive: "sessionLive" in turn && turn.sessionLive,
      });
      const seeded = harness.projection();
      const current = seeded.runs[0]!;
      const earlier = {
        ...current,
        id: RunId.make("run-lost-work"),
        ordinal: 1,
        userMessageId: MessageId.make("message-lost-work"),
        activeAttemptId: RunAttemptId.make("attempt-lost-work"),
        status: "completed" as const,
        completedAt: seeded.updatedAt,
      };
      const cut = { ...earlier, id: RunId.make("run-cut"), status: "cancelled" as const };
      const continues = "continues" in turn ? turn.continues : undefined;
      harness.setProjection({
        ...seeded,
        runs: [
          earlier,
          cut,
          {
            ...current,
            ...(continues === undefined
              ? {}
              : { restartContinuationOfRunId: continues === "cut-turn" ? cut.id : earlier.id }),
          },
        ],
        messages: seeded.messages.map((message) => ({
          ...message,
          ...("wake" in turn || continues !== undefined ? { createdBy: "agent" as const } : {}),
          ...("wake" in turn ? { creationSource: "provider" as const } : {}),
        })),
      });
      const work = [
        { kind: "shell" as const, label: "vp run build (id build)", id: "build" },
      ] as const;
      const openSession = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.suspend(() => {
          const opening = harness.projection();
          harness.setProjection({
            ...opening,
            runs: opening.runs.map((run) =>
              run.id === earlier.id ? { ...run, restartCancelledBackgroundWork: work } : run,
            ),
          });
          return openSession();
        }),
      );

      yield* harness.start;

      expect(
        harness.startTurn.mock.calls.map(([sent]) => [
          sent.message.text,
          sent.restartContinuationOfRunId,
        ]),
      ).toEqual([
        [
          withInlineContext(told ? restartCancelledBackgroundWorkNote(work) : "", text),
          "resumesNatively" in turn ? cut.id : undefined,
        ],
      ]);
      expect(
        harness.projection().attempts.find((attempt) => attempt.id === harness.attemptId)
          ?.backgroundWorkNote,
      ).toEqual(told ? [{ runId: earlier.id, work: ["id:build"] }] : []);
    }),
);
effectIt.effect.each([
  { scheduled: false, status: "superseded" },
  { scheduled: true, status: "ready" },
] as const)(
  "a fresh run starts without failed runs' side chat notes; an unscheduled one retires them: %j",
  ({ scheduled, status }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Start over",
        sideChat: { contextRun: "failed" },
      });
      const projection = harness.projection();
      const current = projection.runs.at(-1)!;
      const [note] = projection.contextHandoffs;
      harness.setProjection({
        ...projection,
        runs: projection.runs.map((run) =>
          run.id === current.id ? { ...run, freshContext: true } : run,
        ),
        // Each send that fails before the side chat's fork resolves leaves its own note.
        contextHandoffs: [
          ...projection.contextHandoffs,
          { ...note!, id: ContextHandoffId.make("side-chat-context-retry") },
        ],
        turnItems: scheduled
          ? [
              ...projection.turnItems,
              {
                type: "user_message",
                id: TurnItemId.make("scheduled-fresh-message"),
                threadId: projection.thread.id,
                runId: current.id,
                nodeId: null,
                providerThreadId: current.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "completed",
                title: null,
                startedAt: projection.updatedAt,
                completedAt: projection.updatedAt,
                updatedAt: projection.updatedAt,
                createdBy: "user",
                creationSource: "server",
                messageId: current.userMessageId,
                text: "Start over",
                inputIntent: "turn_start",
                attachments: [],
                scheduledTaskId: ScheduledTaskId.make("fresh-session-task"),
              },
            ]
          : projection.turnItems,
      });

      yield* harness.start;

      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe("Start over");
      expect(
        harness.projection().contextHandoffs.map((handoff) => [handoff.status, handoff.delivery]),
      ).toEqual([
        [status, undefined],
        [status, undefined],
      ]);
    }),
);

effectIt.effect.each([
  {
    nativeForkFrom: "idle",
    canForkWhileSourceRunning: false,
    sourceBoundary: "native",
    forkRefused: false,
    forks: true,
    transferStatus: "consumed",
    handoffIds: [],
  },
  {
    nativeForkFrom: "busy",
    canForkWhileSourceRunning: true,
    sourceBoundary: "native",
    forkRefused: false,
    forks: true,
    transferStatus: "consumed",
    handoffIds: [],
  },
  {
    nativeForkFrom: "busy",
    canForkWhileSourceRunning: false,
    sourceBoundary: "native",
    forkRefused: false,
    forks: false,
    transferStatus: "resolved_portable",
    handoffIds: ["side-chat-fork-context"],
  },
  {
    nativeForkFrom: "busy",
    canForkWhileSourceRunning: true,
    sourceBoundary: "synthetic",
    forkRefused: false,
    forks: false,
    transferStatus: "resolved_portable",
    handoffIds: ["side-chat-fork-context"],
  },
  {
    nativeForkFrom: "busy",
    canForkWhileSourceRunning: true,
    exposesNativeTurnId: false,
    sourceBoundary: "synthetic",
    forkRefused: false,
    forks: true,
    transferStatus: "consumed",
    handoffIds: [],
  },
  {
    nativeForkFrom: "idle",
    canForkWhileSourceRunning: false,
    sourceBoundary: "native",
    forkRefused: true,
    forks: true,
    transferStatus: "resolved_portable",
    handoffIds: ["side-chat-fork-context"],
  },
] as const)(
  "runs a planned native side chat fork when the parent is $nativeForkFrom with canForkWhileSourceRunning=$canForkWhileSourceRunning, sourceBoundary=$sourceBoundary, exposesNativeTurnId=$exposesNativeTurnId and forkRefused=$forkRefused",
  ({
    nativeForkFrom,
    sourceBoundary,
    forkRefused,
    forks,
    transferStatus,
    handoffIds,
    ...capability
  }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "What is the main thread doing?",
        sideChat: { contextRun: "current", nativeForkFrom, sourceBoundary, forkRefused },
        ...capability,
      });

      yield* harness.start;

      expect(harness.forkThread).toHaveBeenCalledTimes(forks ? 1 : 0);
      // The parent's rolled-back turn is gone from its native conversation.
      expect(
        harness.forkThread.mock.calls[0]?.[0].sourceProviderTurns?.map((turn) => turn.id),
      ).toEqual(forks ? ["side-chat-parent-turn-1"] : undefined);
      if (forks) {
        expect(harness.forkThread).toHaveBeenCalledWith(
          expect.objectContaining({ providerTurnId: "side-chat-parent-turn-1" }),
        );
      }
      expect(harness.projection().contextTransfers).toMatchObject([
        { id: "side-chat-fork", status: transferStatus },
      ]);
      expect(harness.startTurn.mock.calls[0]?.[0].message.text.includes("PARENT_HISTORY")).toBe(
        transferStatus === "resolved_portable",
      );
      expect(harness.projection().providerThreads[0]?.handoffIds).toEqual(handoffIds);
    }),
);

effectIt.effect.each(
  (
    [
      { goalDriver: "opencode", nativeGoals: false },
      { goalDriver: "opencode", nativeGoals: true },
      { goalDriver: "antigravity", nativeGoals: false },
      { goalDriver: "antigravity", nativeGoals: true },
    ] as const
  ).flatMap((choice) => [
    { ...choice, resuming: false },
    { ...choice, resuming: true },
  ]),
)(
  "$goalDriver goal prompts go verbatim whether or not goals are native: $nativeGoals, resuming: $resuming",
  ({ goalDriver, nativeGoals, resuming }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: resuming ? "" : "/goal all tests pass",
        manualContinuation: resuming,
        goalDriver,
        nativeGoals,
        sideChat: { contextRun: "failed", switchedProvider: true, unsentResume: resuming },
      });
      if (resuming) {
        const projection = harness.projection();
        harness.setProjection({
          ...projection,
          messages: projection.messages.map((message) =>
            message.id === "original-unsent-message"
              ? { ...message, text: "/goal all tests pass" }
              : message,
          ),
        });
      }
      harness.tryHandlePromptCommand.mockReturnValue(Effect.succeed(false));
      yield* harness.start;
      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe("/goal all tests pass");
    }),
);

effectIt.effect.each(["before-start", "during-fork"] as const)(
  "recovers a planned native fork after the parent rolls back %s",
  (rollback) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue from the selected turn",
        sideChat: {
          contextRun: "current",
          nativeForkFrom: "idle",
          sourceRolledBack: rollback === "before-start",
        },
      });
      const parentThreadId = ThreadId.make("side-chat-parent");
      let parent = {
        ...harness.projection(),
        ...(yield* harness.getThreadRecords(parentThreadId, [
          "runs",
          "attempts",
          "providerThreads",
          "providerTurns",
          "turnItems",
        ])),
      };
      const selectedRun = parent.runs[0]!;
      const earlierRun = {
        ...selectedRun,
        id: RunId.make("side-chat-kept-run"),
        ordinal: 1,
        activeAttemptId: null,
        status: "completed" as const,
      };
      const items = [earlierRun, selectedRun].map((sourceRun, ordinal) => ({
        type: "user_message" as const,
        id: TurnItemId.make(`parent-item-${ordinal}`),
        threadId: parentThreadId,
        runId: sourceRun.id,
        nodeId: null,
        providerThreadId: sourceRun.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: parent.updatedAt,
        completedAt: parent.updatedAt,
        updatedAt: parent.updatedAt,
        createdBy: "user" as const,
        creationSource: "server" as const,
        messageId: MessageId.make(`parent-message-${ordinal}`),
        text: ordinal === 0 ? "KEPT_HISTORY" : "ROLLED_BACK_HISTORY",
        inputIntent: "turn_start" as const,
        attachments: [],
      }));
      parent = {
        ...parent,
        runs: [
          earlierRun,
          ...parent.runs.map((sourceRun) => ({ ...sourceRun, ordinal: sourceRun.ordinal + 1 })),
        ],
        turnItems: items,
      };
      harness.getThreadRecords.mockImplementation((id) =>
        Effect.succeed(id === parentThreadId ? parent : harness.projection()),
      );
      harness.forkThread.mockImplementation(() =>
        Effect.sync(() => {
          parent = {
            ...parent,
            runs: parent.runs.map((sourceRun) =>
              sourceRun.id === selectedRun.id ? { ...sourceRun, status: "rolled_back" } : sourceRun,
            ),
          };
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: ProviderDriverKind.make("codex"),
                providerThreadId: ProviderThreadId.make("side-chat-parent-provider-thread"),
                cause: "Selected native turn was removed by rollback",
              }),
            ),
          ),
        ),
      );

      yield* harness.start;

      expect(harness.forkThread).toHaveBeenCalledTimes(rollback === "before-start" ? 0 : 1);
      expect(harness.projection().contextTransfers).toMatchObject([
        { id: "side-chat-fork", status: "resolved_portable" },
      ]);
      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain("PARENT_HISTORY");
      expect(harness.projection().providerThreads[0]?.handoffIds).toEqual([
        "side-chat-fork-context",
      ]);
      expect(harness.settledRuns).toEqual([]);
      expect(
        harness.prepareProviderHandoff.mock.calls[0]?.[0].items.map((item) => item.id),
      ).toEqual([items[0]!.id]);
    }),
);

effectIt.effect.each([
  { runStatus: "failed", turnStatus: "completed" },
  { runStatus: "completed", turnStatus: "completed" },
  { runStatus: "failed", turnStatus: "running", differentThread: true },
  { runStatus: "failed", turnStatus: "running", liveSession: false },
  { runStatus: "failed", turnStatus: "interrupted", interruptFailure: true },
] as const)("continues without interrupting when recovery does not apply: %j", (previousTurn) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", previousTurn });

    yield* harness.start;

    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
  }),
);

effectIt.effect("leaves delegated children to their own runs when the parent starts a turn", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "completed", turnStatus: "completed" },
    });
    const projection = harness.projection();
    const completedChild = (origin: "provider_native" | "app_owned") => ({
      id: NodeId.make(`node:${origin}`),
      threadId: projection.thread.id,
      runId: projection.runs[0]!.id,
      parentNodeId: NodeId.make(`node:${origin}:parent`),
      origin,
      createdBy: "agent" as const,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: ProviderThreadId.make(`provider-thread:${origin}`),
      childThreadId: ThreadId.make(`thread:${origin}`),
      nativeTaskRef: null,
      prompt: "work",
      title: null,
      model: null,
      status: "completed" as const,
      result: "done",
      startedAt: null,
      completedAt: null,
      updatedAt: projection.updatedAt,
    });
    harness.setProjection({
      ...projection,
      subagents: [completedChild("provider_native"), completedChild("app_owned")],
    });

    yield* harness.start;

    // A delegated child thread has its own run on the shared session; a parent run that also
    // owns it ingests every one of the child's later items a second time.
    expect(harness.startRootRun.mock.calls[0]?.[0]).toMatchObject({
      relatedThreadIds: [ThreadId.make("thread:provider_native")],
      relatedProviderThreadIds: [ProviderThreadId.make("provider-thread:provider_native")],
    });
  }),
);

effectIt.effect("does not start another turn when abandoned-turn cleanup fails", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "failed", turnStatus: "running", interruptFailure: true },
    });

    yield* harness.start;

    expect(harness.interruptTurn).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
  }),
);

effectIt.effect.each([
  { case: "a failure", interruptFailure: true, status: "starting" },
  // A retry meets the same refusal, so the run fails now instead of after every retry.
  { case: "a refused account", interruptFailure: { status: 403 }, status: "failed" },
] as const)(
  "retries abandoned-turn cleanup after $case only when a retry can help",
  ({ interruptFailure, status }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        previousTurn: { runStatus: "failed", turnStatus: "running", interruptFailure },
      });

      const retry = yield* Effect.result(harness.startWithRetry);

      expect(retry._tag).toBe(status === "starting" ? "Failure" : "Success");
      expect(harness.projection().runs.at(-1)?.status).toBe(status);
      expect(harness.open).not.toHaveBeenCalled();
    }),
);

effectIt.effect("does not start the continuation if recording recovery fails", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "failed", turnStatus: "running" },
      writeFailure: new Error("database unavailable"),
    });

    const error = yield* harness.start.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.projection().providerTurns[0]?.status).toBe("running");
    expect(harness.open).not.toHaveBeenCalled();
  }),
);

effectIt.effect("does not resume a continuation stopped while recovery was in flight", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "failed", turnStatus: "running", interruptCurrentRun: true },
    });

    yield* harness.start;

    expect(harness.projection().runs.at(-1)?.status).toBe("interrupted");
    expect(harness.open).not.toHaveBeenCalled();
  }),
);

effectIt.effect.each(["cleanup-first", "startup-first"])(
  "coordinates provider startup with %s across stored and canonical checkout paths",
  (order) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-start-" });
      const managed = path.join(yield* fileSystem.realPath(temp), "managed");
      yield* fileSystem.makeDirectory(managed);
      const workspaceRoot = path.join(temp, "saved-managed");
      yield* linkDirectory(managed, workspaceRoot);
      const worktreePath = path.join(workspaceRoot, "project", "worktree");
      const canonical = path.join(managed, "project", "worktree");
      makeGitProject(workspaceRoot);
      yield* addLiveWorktree(workspaceRoot, worktreePath);
      const release = yield* Deferred.make<void>();
      const openEntered = yield* Deferred.make<void>();
      const cleanupHeld = yield* Deferred.make<void>();
      const startupRequested = yield* Deferred.make<void>();
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreePath,
        worktreesDir: workspaceRoot,
        workspaceRoot,
        fileSystem,
        realGuard: true,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementation(({ path: savedPath }) => {
        expect(savedPath).toBe(worktreePath);
        return addLiveWorktree(workspaceRoot, worktreePath).pipe(Effect.as({} as never));
      });
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.gen(function* () {
          expect(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie)).toBe(true);
          yield* Deferred.succeed(openEntered, undefined);
          if (order === "startup-first") yield* Deferred.await(release);
          return yield* open();
        }),
      );
      let cleanupEntered = false;
      let cleanupFinished = false;
      if (order === "cleanup-first") {
        harness.getThreadRecords.mockImplementationOnce(() =>
          Deferred.succeed(startupRequested, undefined).pipe(Effect.as(harness.projection())),
        );
        const read = harness.getTurnStartContext.getMockImplementation()!;
        harness.getTurnStartContext.mockImplementation(() => {
          expect(cleanupFinished).toBe(true);
          return read();
        });
      }
      const cleanupEffect = withWorkspaceLease(
        canonical,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "startup-first") {
            expect(harness.projection().providerSessions).toHaveLength(1);
            expect(harness.projection().runs.at(-1)?.status).toBe("running");
          }
          // Both the leaf and the project directory can disappear before a family follow-up begins.
          yield* removeFixtureDirectory(path.dirname(canonical));
          yield* Deferred.succeed(cleanupHeld, undefined);
          if (order === "cleanup-first") yield* Deferred.await(release);
          cleanupFinished = true;
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (cleanup) yield* Deferred.await(cleanupHeld);
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") {
        yield* Deferred.await(startupRequested);
        expect(harness.open).not.toHaveBeenCalled();
      }
      if (order === "startup-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "startup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "startup-first") expect(cleanupEntered).toBe(false);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      yield* Fiber.join(startup);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      if (order === "cleanup-first") {
        expect(harness.createWorktree).toHaveBeenCalledWith(
          { cwd: workspaceRoot, refName: "feature/restore", path: worktreePath },
          { refreshIndexInBackground: true },
        );
      }
      expect(harness.resolveRuntimePolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          thread: expect.objectContaining({ worktreePath }),
        }),
      );
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
      expect(harness.startRootRun).toHaveBeenCalledWith(
        expect.objectContaining({
          appThread: expect.objectContaining({ worktreePath }),
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

// regression: #12341 a turn start overlapping a checkpoint restore wrote into the checkout
// The filesystem is synchronous so the turn start either reaches the provider or parks on the
// lease before the restore is released; realPath models the symlink alias and missing worktrees.
effectIt.effect.each([
  {
    overlap: "a project-root thread during a restore of the project checkout",
    restorePath: "/tmp/native-account-project",
    worktreePath: undefined,
    realPaths: {},
    missing: [],
  },
  {
    overlap: "a symlink alias of the restoring checkout",
    restorePath: "/tmp/restore-overlap/link",
    worktreePath: "/tmp/restore-overlap/checkout",
    realPaths: { "/tmp/restore-overlap/link": "/tmp/restore-overlap/checkout" },
    missing: [],
  },
  {
    overlap: "a directory inside the restoring checkout",
    restorePath: "/tmp/restore-overlap/checkout",
    worktreePath: "/tmp/restore-overlap/checkout/packages/app",
    realPaths: {},
    missing: [],
  },
  {
    overlap: "a not-yet-recreated worktree under a symlink alias of the restoring one",
    restorePath: "/tmp/restore-overlap/link/missing-child",
    worktreePath: "/tmp/restore-overlap/checkout/missing-child",
    realPaths: { "/tmp/restore-overlap/link": "/tmp/restore-overlap/checkout" },
    missing: [
      "/tmp/restore-overlap/link/missing-child",
      "/tmp/restore-overlap/checkout/missing-child",
    ],
  },
] as const)(
  "does not start provider work in $overlap until the restore finishes",
  ({ restorePath, worktreePath, realPaths, missing }) =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const releaseRestore = yield* Deferred.make<void>();
      const restoreEntered = yield* Deferred.make<void>();
      const fileSystem = FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        realPath: (candidate) =>
          (missing as ReadonlyArray<string>).includes(candidate)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "realPath",
                  pathOrDescriptor: candidate,
                }),
              )
            : Effect.succeed((realPaths as Record<string, string>)[candidate] ?? candidate),
      });
      const harness = makeLocalCommandHarness({
        text: "Continue",
        ...(worktreePath === undefined ? {} : { worktreePath }),
        fileSystem,
        failReadsAfterRunning: true,
      });
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.sync(() => order.push("provider session opened")).pipe(Effect.andThen(open())),
      );
      // The reservation CheckpointRollbackServiceV2.execute holds around its
      // isolation check, provider rollback, and git restore of `restorePath`.
      const restore = yield* withCheckpointRestoreReservation(
        fileSystem,
        yield* Path.Path,
        restorePath,
        Deferred.succeed(restoreEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRestore)),
          Effect.andThen(Effect.sync(() => order.push("checkpoint files restored"))),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(restoreEntered);
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseRestore, undefined);
      yield* Fiber.join(restore);
      yield* Fiber.join(startup);
      expect(order).toEqual(["checkpoint files restored", "provider session opened"]);
    }).pipe(Effect.provide(Path.layer)),
);

effectIt.effect("reads current startup state after waiting for the workspace lease", () =>
  Effect.gen(function* () {
    const worktreePath = "/tmp/provider-start-fresh-state";
    const release = yield* Deferred.make<void>();
    const readEntered = yield* Deferred.make<void>();
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      failReadsAfterRunning: true,
    });
    harness.getThreadRecords.mockImplementationOnce(() =>
      Deferred.succeed(readEntered, undefined).pipe(Effect.as(harness.projection())),
    );
    // The service keys its lease by the resolved path, which gains a drive letter on Windows.
    const resolvedPath = (yield* Path.Path).resolve(worktreePath);
    const holderEntered = yield* Deferred.make<void>();
    const holder = yield* withWorkspaceLease(
      resolvedPath,
      Deferred.succeed(holderEntered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(holderEntered);
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(readEntered);
    expect(harness.getTurnStartContext).not.toHaveBeenCalled();
    const projection = harness.projection();
    harness.setProjection({
      ...projection,
      runs: projection.runs.map((run) => ({ ...run, status: "running" })),
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    yield* Fiber.join(startup);
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
  }).pipe(Effect.provide(NodePath.layer)),
);

// regression: #15784 superseded provider startups kept running
effectIt.effect.each([
  { boundary: "policy resolution", loss: "replaced" },
  { boundary: "session opening", loss: "interrupted" },
])("does not continue startup when $loss during $boundary", ({ boundary, loss }) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const gate = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
    const harness = makeLocalCommandHarness({ text: "Continue" });
    const projection = harness.projection();
    const providerThread = projection.providerThreads[0]!;
    const ensureThread = vi.fn(() => Effect.succeed(providerThread));
    const resumeThread = vi.fn(() => Effect.succeed(providerThread));
    const forkThread = vi.fn(() => Effect.succeed(providerThread));
    harness.open.mockReturnValue(
      (boundary === "session opening" ? gate : Effect.void).pipe(
        Effect.as({
          driver: providerThread.driver,
          ensureThread,
          resumeThread,
          forkThread,
        } as never),
      ),
    );
    if (boundary === "policy resolution") {
      harness.resolveRuntimePolicy.mockReturnValue(
        gate.pipe(Effect.as({ cwd: "/tmp/native-account-command" } as never)),
      );
    }

    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(entered);
    const current = harness.projection();
    const replacementId = RunAttemptId.make("replacement-attempt");
    const updated = {
      ...current,
      runs: current.runs.map((candidate) =>
        loss === "replaced"
          ? { ...candidate, activeAttemptId: replacementId }
          : { ...candidate, status: "interrupted" as const, completedAt: current.updatedAt },
      ),
      attempts:
        loss === "replaced"
          ? [...current.attempts, { ...current.attempts[0]!, id: replacementId, attemptOrdinal: 2 }]
          : current.attempts,
    };
    harness.setProjection(updated);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(startup);

    expect(harness.open).toHaveBeenCalledTimes(boundary === "session opening" ? 1 : 0);
    expect(ensureThread).not.toHaveBeenCalled();
    expect(resumeThread).not.toHaveBeenCalled();
    expect(forkThread).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.events).toEqual([]);
    expect(harness.projection()).toEqual(updated);
  }),
);

effectIt.effect("starts another provider in the same checkout while a turn is pending", () =>
  Effect.gen(function* () {
    const worktreePath = "/tmp/provider-start-shared-checkout";
    const turnEntered = yield* Deferred.make<void>();
    const releaseTurn = yield* Deferred.make<void>();
    const first = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      failReadsAfterRunning: true,
    });
    const second = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      failReadsAfterRunning: true,
    });
    first.startRootRun.mockImplementation(() =>
      Deferred.succeed(turnEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseTurn))),
    );
    const pending = yield* first.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(turnEntered);
    yield* second.start;
    expect(second.startRootRun).toHaveBeenCalledOnce();
    expect(second.projection().runs.at(-1)?.status).toBe("running");
    yield* Deferred.succeed(releaseTurn, undefined);
    yield* Fiber.join(pending);
  }),
);

effectIt.effect.each(["unavailable", "tooLarge"] as const)(
  "settles a shared skill %s failure before starting the model",
  (reason) =>
    Effect.gen(function* () {
      const skillFailure = new ProviderSkills.ProviderSkillInvocationError({
        skillName: "review",
        reason,
      });
      const harness = makeLocalCommandHarness({ text: "$review", nativeTurn: true, skillFailure });
      yield* harness.start;
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          title: "Shared skill could not be loaded",
          failure: { message: skillFailure.message },
        },
      ]);
    }),
);

effectIt.effect("fails a starting run when its recovery state cannot be read", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      recoveryReadFailure: "stored turn item no longer decodes",
    });

    yield* harness.start.pipe(Effect.ignore);

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([{ type: "error", status: "failed" }]);
  }),
);

effectIt.effect("terminalizes a starting run when its provider session cannot open", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("DESCRIPTION is not valid ACP JSON"),
    });

    yield* harness.start;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        activeAttemptId: harness.attemptId,
        expectedStatus: "starting",
      }),
    );
    const projection = harness.projection();
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(harness.settledRuns).toEqual(["failed"]);
    expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "DESCRIPTION is not valid ACP JSON",
        },
      },
    ]);
  }),
);

effectIt.effect("starts a restricted review without loading a shared skill", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "$review",
      nativeTurn: true,
      reviewAssignment: true,
      skillFailure: new ProviderSkills.ProviderSkillInvocationError({
        skillName: "review",
        reason: "unavailable",
      }),
    });
    yield* harness.start;
    expect(harness.startRootRun).toHaveBeenCalledTimes(1);
    expect(harness.projection().turnItems).not.toContainEqual(
      expect.objectContaining({ title: "Shared skill could not be loaded" }),
    );
  }),
);

effectIt.effect(
  "passes guest skill mentions as plain text without loading the owner's skills",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Explain $review",
        nativeTurn: true,
        skillFailure: new ProviderSkills.ProviderSkillInvocationError({
          skillName: "review",
          reason: "unavailable",
        }),
      });
      harness.resolveRuntimePolicy.mockReturnValue(
        Effect.succeed({ cwd: "/tmp/native-account-command", readOnlyGuestShare: true } as never),
      );
      yield* harness.start;
      expect(harness.startTurn.mock.calls.map(([turn]) => turn.message.text)).toEqual([
        "Explain $review",
      ]);
    }),
);

effectIt.effect.each([
  {
    message: "DESCRIPTION is not valid ACP JSON",
    pause: undefined,
    sinceWakeMs: undefined,
    class: "provider_error",
    code: null,
  },
  {
    message: "getaddrinfo ENOTFOUND api.anthropic.com",
    pause: undefined,
    sinceWakeMs: undefined,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  },
  // Under a wrapper whose own text does not name the lost connection.
  {
    message: "Provider session failed",
    cause: "getaddrinfo ENOTFOUND api.anthropic.com",
    pause: undefined,
    sinceWakeMs: undefined,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  },
  // A provider's own wall-clock deadline that expired while the computer slept.
  {
    message: "MCP server initialization timed out",
    pause: "sleep",
    sinceWakeMs: undefined,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  },
  // Or while the server, which the provider's MCP tools call, was stalled.
  {
    message: "MCP server initialization timed out",
    pause: "stall",
    sinceWakeMs: undefined,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
    shown:
      "MCP server initialization timed out. The server stalled while this turn started. Its stalls are logged to event-loop-stalls.ndjson in the server's logs folder, ~/.t3/userdata/logs by default.",
  },
  // A start right after a wake, before the network and sign-ins are back.
  {
    message: "DESCRIPTION is not valid ACP JSON",
    pause: undefined,
    sinceWakeMs: 30_000,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  },
  {
    message: "DESCRIPTION is not valid ACP JSON",
    pause: undefined,
    sinceWakeMs: 10 * 60_000,
    class: "provider_error",
    code: null,
  },
  // Only the user can fix a refusal, so a wake does not make it worth another try.
  {
    message:
      "This thread's workspace folder no longer exists or is not a directory: /gone. Restore the folder at this path before retrying.",
    missingWorkspace: "/gone",
    pause: undefined,
    sinceWakeMs: 30_000,
    class: "provider_error",
    code: null,
  },
] as const)(
  "terminalizes a starting run when its provider session cannot open: $message after $pause, $sinceWakeMs ms after a wake",
  (row) =>
    Effect.gen(function* () {
      const mac = yield* sleepingTestClock;
      const { pause } = row;
      const harness = makeLocalCommandHarness({
        text: "Continue",
        openFailure:
          "missingWorkspace" in row
            ? new ProviderWorkspaceMissingError({ threadId: "thread", cwd: row.missingWorkspace })
            : new Error(row.message, "cause" in row ? { cause: new Error(row.cause) } : undefined),
        ...(pause === undefined ? {} : { beforeOpenFailure: () => mac[pause]("8 hours") }),
      });

      yield* harness.start.pipe(
        Effect.provideService(AwakeSinceWake, Effect.succeed(row.sinceWakeMs)),
        mac.provide,
      );

      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
        expect.objectContaining({
          activeAttemptId: harness.attemptId,
          expectedStatus: "starting",
        }),
      );
      const projection = harness.projection();
      expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.settledRuns).toEqual(["failed"]);
      expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: {
            class: row.class,
            code: row.code,
            message: "shown" in row ? row.shown : row.message,
          },
        },
      ]);
    }),
);

effectIt.effect.each(["owned", "restored", "pinned"] as const)(
  "prepares a subsequent %s turn from the durable thread owner",
  (kind) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "Next question", nativeTurn: true });
      const projection = harness.projection();
      const current = projection.runs.at(-1)!;
      const owner = {
        ...current,
        id: RunId.make("original-auto-owner"),
        ordinal: current.ordinal - 1,
        status: "completed" as const,
        autoRoute: {
          version: 1 as const,
          selection: current.modelSelection,
          driver: ProviderDriverKind.make("codex"),
          entitlement: null,
          workClass: "interactive" as const,
          decidedAt: "2026-11-01T00:00:00Z",
          reason: "only_available" as const,
          alternative: null,
          observedAt: null,
          resetsAt: null,
          inventory: "unknown" as const,
        },
      };
      harness.setProjection({
        ...projection,
        thread: {
          ...projection.thread,
          ...(kind === "pinned" ? {} : { autoRouteOwnerRunId: owner.id }),
        },
        providerThreads: projection.providerThreads.map((thread) =>
          kind === "restored"
            ? {
                ...thread,
                nativeThreadRef: {
                  driver: thread.driver,
                  nativeId: "restored",
                  strength: "strong",
                },
              }
            : thread,
        ),
        runs: [owner, current],
      });
      yield* harness.start;
      const sent = harness.startTurn.mock.calls[0]![0];
      expect(sent.expectedExecutionProfile).toEqual(
        kind === "pinned"
          ? undefined
          : {
              ...current.modelSelection,
              options: [],
            },
      );
      expect(sent.verifyAutoFunding !== undefined).toBe(kind !== "pinned");
      if (kind === "restored")
        expect(sent.providerThread.nativeThreadRef?.nativeId).toBe("restored");
    }),
);

const routeThroughAuto = (
  harness: ReturnType<typeof makeLocalCommandHarness>,
  driver: ProviderDriverKind,
  workClass: "interactive" | "scheduled",
) => {
  const projection = harness.projection();
  const run = projection.runs.at(-1)!;
  const decision = {
    version: 1 as const,
    driver,
    selection: run.modelSelection,
    entitlement: null,
    workClass,
    decidedAt: "2026-11-01T00:00:00Z",
    reason: "only_available" as const,
    alternative: null,
    observedAt: null,
    resetsAt: null,
    inventory: "unknown" as const,
  };
  harness.setProjection({
    ...projection,
    runs: projection.runs.map((current) =>
      current.id === run.id ? { ...current, autoRoute: decision } : current,
    ),
  });
  return decision;
};

effectIt.effect.each([
  { step: "open", known: true, tag: "CursorModelUnavailableError" },
  { step: "load", known: true, tag: "CursorModelUnavailableError" },
  { step: "open", known: true, tag: "ProviderOptionSelectionError" },
  { step: "open", known: true, tag: "AcpCatalogUnavailableError" },
  { step: "load", known: true, tag: "AcpCatalogUnavailableError" },
  { step: "open", known: false, tag: undefined },
])(
  "records a native $step initialization refusal only when the provider identifies it ($tag)",
  (row) =>
    Effect.gen(function* () {
      const local = row.tag ? { _tag: row.tag } : new Error("transport disconnected");
      const retryAuto = vi.fn(() =>
        Effect.fail(new QuotaRouteUnavailable({ message: "No alternative" })),
      );
      const harness = makeLocalCommandHarness({
        text: "Continue",
        retryAuto,
        ...(row.step === "open" ? { openFailure: local } : { ensureThreadFailure: local }),
      });
      const decision = routeThroughAuto(harness, ProviderDriverKind.make("codex"), "interactive");
      yield* harness.start;
      expect(retryAuto).toHaveBeenCalledTimes(row.known ? 1 : 0);
      expect(harness.projection().runs.at(-1)?.autoRouteRefusals).toEqual(
        row.known ? [decision] : undefined,
      );
      expect(harness.startTurn).not.toHaveBeenCalled();
    }),
);

effectIt.effect.each([
  {
    name: "Claude account usage-limit refusal",
    driver: ProviderDriverKind.make("claudeAgent"),
    resetAt: "2099-01-01T00:00:00.000Z",
    code: "api_error_429",
    modelScope: undefined,
  },
  {
    name: "Antigravity third-party pool usage-limit refusal",
    driver: ProviderDriverKind.make("antigravity"),
    resetAt: null,
    code: "RESOURCE_EXHAUSTED",
    modelScope: "third-party",
  },
])(
  "persists a silent usage_limit refusal before retrying an Auto run after a pre-prompt $name (AB#10745)",
  ({ driver, resetAt, code, modelScope }) =>
    Effect.gen(function* () {
      const retryAuto = vi.fn(() =>
        Effect.fail(new QuotaRouteUnavailable({ message: "No alternative" })),
      );
      const harness = makeLocalCommandHarness({
        text: "Run scheduled check",
        retryAuto,
        ensureThreadFailure: new ProviderAdapter.ProviderAdapterTurnStartError({
          driver,
          threadId: ThreadId.make("thread-native-account-command"),
          providerThreadId: ProviderThreadId.make("new-provider-thread"),
          runId: RunId.make("run-native-account-command"),
          beforePrompt: true,
          cause: {
            class: "usage_limit",
            message: "Usage limit reached",
            code,
            retryable: true,
            resetAt,
            ...(modelScope === undefined ? {} : { modelScope }),
          },
        }),
      });
      routeThroughAuto(harness, driver, "scheduled");
      const run = harness.projection().runs.at(-1)!;
      yield* harness.start;
      expect(retryAuto).toHaveBeenCalledTimes(1);
      expect(harness.recordedSilentRefusals).toMatchObject([
        {
          providerInstanceId: run.providerInstanceId,
          resetAt,
          code,
          modelScope: modelScope ?? null,
        },
      ]);
    }),
);

const catalogNotLoaded = new ProviderSetupError({
  instanceId: ProviderInstanceId.make("codex-personal"),
  operation: "models",
  detail: "Could not load your ChatGPT models. Check your connection and retry.",
  retryable: true,
});

effectIt.effect.each([
  { name: "an unknown failure", openFailure: new Error("provider session rejected"), auto: false },
  { name: "a ChatGPT model list that did not load", openFailure: catalogNotLoaded, auto: false },
  { name: "a ChatGPT model list that did not load", openFailure: catalogNotLoaded, auto: true },
])(
  "leaves the run starting when $name at session open will be retried (Auto with no other route: $auto)",
  ({ openFailure, auto }) =>
    Effect.gen(function* () {
      const retryAuto = vi.fn(() =>
        Effect.fail(new QuotaRouteUnavailable({ message: "No alternative" })),
      );
      const harness = makeLocalCommandHarness({ text: "Continue", openFailure, retryAuto });
      if (auto) routeThroughAuto(harness, ProviderDriverKind.make("codex"), "interactive");

      const error = yield* harness.startWithRetry.pipe(Effect.flip);

      expect(error._tag).toBe("ProviderTurnStartError");
      expect(retryAuto).toHaveBeenCalledTimes(auto ? 1 : 0);
      expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    }),
);

effectIt.effect(
  "retries pinned AcpCatalogUnavailableError starts and settles them as retryable transport prompt_not_sent",
  () =>
    Effect.gen(function* () {
      const catalogError = {
        _tag: "AcpCatalogUnavailableError",
        model: "gemini-4-neon",
        message:
          'The provider did not return its model catalog to verify "gemini-4-neon". This is usually a transient backend or connectivity issue; retry shortly.',
      };
      const retryingHarness = makeLocalCommandHarness({
        text: "Continue",
        openFailure: catalogError,
      });
      const retryError = yield* retryingHarness.startWithRetry.pipe(Effect.flip);
      expect(retryError._tag).toBe("ProviderTurnStartError");
      expect(retryingHarness.writeIfRunCurrent).not.toHaveBeenCalled();
      expect(retryingHarness.projection().runs.at(-1)?.status).toBe("starting");

      const finalHarness = makeLocalCommandHarness({
        text: "Continue",
        openFailure: catalogError,
      });
      yield* finalHarness.start;
      expect(finalHarness.settledRuns).toEqual(["failed"]);
      const errorItem = finalHarness.projection().turnItems.find((item) => item.type === "error");
      expect(errorItem).toMatchObject({
        type: "error",
        failure: {
          class: "transport_error",
          code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
          retryable: true,
          detail: "AcpCatalogUnavailableError",
        },
      });
    }),
);

effectIt.effect(
  "fails a run whose provider does not resume its conversation in time, without opening a fresh one",
  () =>
    Effect.gen(function* () {
      const resuming = yield* Deferred.make<void>();
      const harness = makeLocalCommandHarness({
        text: "Continue",
        resumeThread: () =>
          Deferred.succeed(resuming, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(resuming);

      yield* TestClock.adjust("5 minutes");
      yield* Fiber.join(startup);

      expect(harness.freshThread).not.toHaveBeenCalled();
      // Released before the run settles, so its retry cannot reopen the same process.
      expect(harness.releaseIfSilent).toHaveBeenCalledExactlyOnceWith({
        providerSessionId: harness.providerSessionId,
        silentForMs: 5 * 60_000,
        detail:
          "The provider sent nothing for 5 minutes while a turn waited on it, so it was stopped. The next turn starts a new one.",
      });
      expect(harness.releaseIfSilent.mock.invocationCallOrder[0]).toBeLessThan(
        harness.writeIfRunCurrent.mock.invocationCallOrder[0]!,
      );
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(
        harness
          .projection()
          .turnItems.flatMap((item) => (item.type === "error" ? [item.failure] : [])),
      ).toMatchObject([
        {
          code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
          retryable: true,
          message: "The provider did not resume the conversation within 5 minutes.",
        },
      ]);
    }),
);

effectIt.effect("gives a resume on a loaded host a deadline scaled by its load", () =>
  Effect.gen(function* () {
    const resuming = yield* Deferred.make<void>();
    const harness = makeLocalCommandHarness({
      text: "Continue",
      hostLoadPerCpu: 4,
      resumeThread: () => Deferred.succeed(resuming, undefined).pipe(Effect.andThen(Effect.never)),
    });
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(resuming);

    yield* TestClock.adjust("19 minutes");
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(startup);

    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
  }),
);

it.each([
  { transcriptBytes: 10_000, priorTimeouts: 0, loadPerCpu: 0.3, minutes: 5 },
  { transcriptBytes: 5_800_000, priorTimeouts: 0, loadPerCpu: 1, minutes: 10 },
  { transcriptBytes: 5_800_000, priorTimeouts: 1, loadPerCpu: 1, minutes: 21 },
  { transcriptBytes: 5_800_000, priorTimeouts: 5, loadPerCpu: 1, minutes: 60 },
  { transcriptBytes: 5_000_000, priorTimeouts: 0, loadPerCpu: 6.5, minutes: 60 },
  { transcriptBytes: 0, priorTimeouts: 0, loadPerCpu: 3, minutes: 15 },
])(
  "waits $minutes minutes to resume $transcriptBytes bytes at $loadPerCpu load per CPU after $priorTimeouts timeouts",
  ({ minutes, ...input }) => {
    expect(ProviderTurnStart.resumeTimeoutMinutes(input)).toBe(minutes);
  },
);

effectIt.effect.each([
  {
    pause: "sleep",
    message:
      "The provider did not resume the conversation within 5 minutes after the computer slept.",
  },
  {
    pause: "stall",
    message:
      "The provider did not resume the conversation within 5 minutes while the server stalled. Its stalls are logged to event-loop-stalls.ndjson in the server's logs folder, ~/.t3/userdata/logs by default.",
  },
] as const)("gives a provider start step its full awake time across a $pause", (row) =>
  Effect.gen(function* () {
    const resuming = yield* Deferred.make<void>();
    const harness = makeLocalCommandHarness({
      text: "Continue",
      resumeThread: () => Deferred.succeed(resuming, undefined).pipe(Effect.andThen(Effect.never)),
    });
    const mac = yield* sleepingTestClock;
    const startup = yield* harness.start.pipe(
      mac.provide,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(resuming);

    yield* TestClock.adjust("1 minute");
    mac[row.pause]("8 hours");
    yield* TestClock.adjust("4 minutes");
    // The second the pause interrupted does not count.
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(startup);

    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(
      harness
        .projection()
        .turnItems.flatMap((item) => (item.type === "error" ? [item.failure] : [])),
    ).toMatchObject([
      {
        class: "transport_error",
        code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
        message: row.message,
      },
    ]);
  }),
);

effectIt.effect(
  "fails the run without a retry when the provider needs sign-in, even across a sleep and after a wake",
  () =>
    Effect.gen(function* () {
      const mac = yield* sleepingTestClock;
      const harness = makeLocalCommandHarness({
        text: "Continue",
        openFailure: new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: ProviderDriverKind.make("antigravity"),
          providerSessionId: ProviderSessionId.make("new-provider-session"),
          requiresSignIn: true,
        }),
        beforeOpenFailure: () => mac.sleep("8 hours"),
      });

      yield* harness.startWithRetry.pipe(
        Effect.provideService(AwakeSinceWake, Effect.succeed(30_000)),
        mac.provide,
      );

      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: {
            class: "provider_error",
            message: "Failed to open antigravity provider session new-provider-session.",
          },
        },
      ]);
    }),
);

const START_FAILURE_MESSAGE =
  "The provider could not start this turn. Retry the turn; if it keeps failing, check the provider setup and server logs.";

effectIt.effect.each([
  {
    case: "30 seconds after a wake",
    cause: "Query closed before response received",
    beforePrompt: true,
    pause: undefined,
    sinceWakeMs: 30_000,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  },
  // The adapter cannot say the prompt never arrived, so resending it could run it twice.
  {
    case: "30 seconds after a wake, the prompt perhaps delivered",
    cause: "Query closed before response received",
    beforePrompt: undefined,
    pause: undefined,
    sinceWakeMs: 30_000,
    class: "provider_error",
    code: "turn_start_failed",
  },
  {
    case: "10 minutes after a wake",
    cause: "Query closed before response received",
    beforePrompt: true,
    pause: undefined,
    sinceWakeMs: 10 * 60_000,
    class: "provider_error",
    code: "turn_start_failed",
  },
  {
    case: "30 seconds after a wake, for a reason the provider named",
    cause: "previous_turn_active",
    beforePrompt: true,
    pause: undefined,
    sinceWakeMs: 30_000,
    class: "provider_error",
    code: "turn_start_failed",
  },
  // Explained, but MCP servers reconnecting after a wake miss the registration deadline.
  {
    case: "30 seconds after a wake, for MCP tools that did not register in time",
    cause: "MCP registration timed out",
    beforePrompt: undefined,
    pause: undefined,
    sinceWakeMs: 30_000,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  },
  {
    case: "10 minutes after a wake, for MCP tools that did not register in time",
    cause: "MCP registration timed out",
    beforePrompt: undefined,
    pause: undefined,
    sinceWakeMs: 10 * 60_000,
    class: "provider_error",
    code: null,
  },
  {
    case: "across a sleep",
    cause: "Query closed before response received",
    beforePrompt: true,
    pause: "sleep",
    sinceWakeMs: undefined,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  },
  {
    case: "for a lost connection",
    cause: "getaddrinfo ENOTFOUND api.anthropic.com",
    beforePrompt: true,
    pause: undefined,
    sinceWakeMs: undefined,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  },
  // regression: a settings read a busy machine held past its deadline settled the run as a refusal
  {
    case: "for Claude settings the account worker could not read in time",
    cause: "settings read timed out",
    beforePrompt: true,
    pause: undefined,
    sinceWakeMs: undefined,
    class: "transport_error",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  },
  {
    case: "for Claude settings the account worker failed to read",
    cause: "settings read failed",
    beforePrompt: true,
    pause: undefined,
    sinceWakeMs: undefined,
    class: "provider_error",
    code: null,
  },
  // Refusals only the user can fix win over a sleep or a wake.
  {
    case: "30 seconds after a wake, for an account the provider turned away",
    cause: "status 401",
    beforePrompt: true,
    pause: undefined,
    sinceWakeMs: 30_000,
    class: "provider_error",
    code: "turn_start_failed",
  },
  {
    case: "across a sleep, for a launch argument the user must fix",
    cause: "missing --append-system-prompt text",
    beforePrompt: true,
    pause: "sleep",
    sinceWakeMs: undefined,
    class: "provider_error",
    code: null,
  },
] as const)("records the cause of a provider turn that failed to start $case", (row) =>
  Effect.gen(function* () {
    const mac = yield* sleepingTestClock;
    const { pause } = row;
    const harness = makeLocalCommandHarness({ text: "Continue", nativeTurn: true });
    const failures: Array<OrchestrationV2ProviderFailure> = [];
    const driver = ProviderDriverKind.make("claudeAgent");
    const registrationTimeout = new ClaudeMcpRegistrationTimeoutError({
      slept: false,
      stalled: false,
    });
    const causes = {
      previous_turn_active: new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: "turn still active",
        reason: "previous_turn_active",
      }),
      "status 401": new ClaudeAgentSdkQueryRunnerError({ method: "query", cause: { status: 401 } }),
      "MCP registration timed out": new ClaudeAgentSdkQueryRunnerError({
        method: "setMcpServers",
        cause: registrationTimeout,
      }),
      "missing --append-system-prompt text": new ClaudeAppendSystemPromptMissingValueError({
        flag: "--append-system-prompt",
      }),
      "settings read timed out": new ClaudeSettingsResolveError({
        phase: "account-worker",
        kind: "timeout",
      }),
      "settings read failed": new ClaudeSettingsResolveError({
        phase: "account-worker",
        kind: "nonzero-exit",
      }),
    } as const;
    const cause = Object.hasOwn(causes, row.cause)
      ? causes[row.cause as keyof typeof causes]
      : new Error(row.cause);
    harness.startRootRun.mockImplementation((runInput) =>
      Effect.gen(function* () {
        if (pause !== undefined) mac[pause]("8 hours");
        const error = new ProviderAdapter.ProviderAdapterTurnStartError({
          driver,
          threadId: runInput.run.threadId,
          providerThreadId: ProviderThreadId.make("provider-thread:start-failure"),
          runId: runInput.run.id,
          ...(row.beforePrompt === undefined ? {} : { beforePrompt: row.beforePrompt }),
          cause,
        });
        failures.push(yield* runInput.startFailure(error));
      }),
    );

    yield* harness.start.pipe(
      Effect.provideService(AwakeSinceWake, Effect.succeed(row.sinceWakeMs)),
      mac.provide,
    );

    const shown = {
      previous_turn_active: {
        message:
          "The provider could not start this turn: the previous turn is still running. Retry the turn; if it keeps failing, check the provider setup and server logs.",
        detail: "ProviderAdapterTurnStartError > ProviderAdapterProtocolError",
      },
      "status 401": {
        message: START_FAILURE_MESSAGE,
        detail:
          "ProviderAdapterTurnStartError > ClaudeAgentSdkQueryRunnerError (method query) > (status 401)",
      },
      "MCP registration timed out": { message: registrationTimeout.message },
      "missing --append-system-prompt text": { message: cause.message },
      "settings read timed out": { message: cause.message },
      "settings read failed": { message: cause.message },
    } as const;
    expect(failures).toEqual([
      expect.objectContaining({
        class: row.class,
        code: row.code,
        ...(Object.hasOwn(shown, row.cause)
          ? shown[row.cause as keyof typeof shown]
          : { message: START_FAILURE_MESSAGE, detail: "ProviderAdapterTurnStartError > Error" }),
      }),
    ]);
  }),
);
effectIt.effect.each([
  {
    label: "transient",
    message: "workspace routing discovery failed",
    code: ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
    failureClass: "transport_error",
  },
  {
    label: "forbidden",
    message: "workspace routing discovery failed: HTTP 403 Forbidden",
    code: null,
    failureClass: "permission_error",
  },
  {
    label: "rejected login",
    message: "workspace routing discovery unauthorized (401)",
    code: "authentication_failed",
    failureClass: "provider_error",
  },
])("classifies a fresh Codex turn/start rejection ($label)", (test) =>
  Effect.gen(function* () {
    const prompt = "Keep the original prompt.";
    const harness = makeLocalCommandHarness({ text: prompt, nativeTurn: true });
    const rejection = CodexAppServerRequestError.fromProtocolError(
      { code: -32603, message: test.message },
      "turn/start",
      "1",
    );
    const startTurn = vi.fn<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>((turn) =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterTurnStartError({
          driver: turn.providerThread.driver,
          threadId: turn.threadId,
          providerThreadId: turn.providerThread.id,
          runId: turn.runId,
          beforePrompt: true,
          cause: rejection,
        }),
      ),
    );
    const executionLayer = RunExecutionService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          McpAppModelContext.layerEmpty,
          PreviewAgentActivity.layer,
          Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
          Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({}),
          Layer.mock(EventSink.EventSinkV2)({
            consumeProviderEvents: () => Effect.never,
            writeIfRunCurrent: harness.writeIfRunCurrent,
          }),
          IdAllocator.layer,
          ThreadCommandExecutor.layer,
          ServerSettings.layerTest(),
        ),
      ),
    );
    harness.startRootRun.mockImplementation((input) =>
      Effect.gen(function* () {
        const execution = yield* RunExecutionService.RunExecutionServiceV2;
        yield* execution.startRootRun({
          ...input,
          session: { ...input.session, events: Stream.never, startTurn },
        });
      }).pipe(Effect.provide(executionLayer.pipe(Layer.orDie))),
    );
    yield* harness.start;
    const projection = harness.projection();
    expect(projection.runs.at(-1)?.status).toBe("failed");
    expect(startTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.objectContaining({ text: prompt }) }),
    );
    const terminal = projection.turnItems.find((item) => item.type === "error");
    expect(terminal?.failure).toMatchObject({ class: test.failureClass, code: test.code });
    if (test.label === "rejected login")
      expect(terminal?.failure.message).toContain("Sign in again");
  }),
);

effectIt.effect(
  "commits one recovery effect with a delegated Codex continuation start rejection",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue the delegated task.",
        delegatedChild: true,
        ensureThreadFailure: CodexAppServerRequestError.fromProtocolError(
          { code: -32603, message: "workspace routing discovery failed" },
          "thread/start",
          "1",
        ),
      });
      const projection = harness.projection();
      const run = projection.runs[0]!;
      harness.setProjection({
        ...projection,
        runs: [{ ...run, restartContinuationOfRunId: RunId.make("cut-delegated-run") }],
      });
      yield* harness.start;
      expect(harness.startTurn).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      const writes = harness.writeIfRunCurrent.mock.calls.map(([write]) => write);
      const failed = writes.find((write) =>
        write.events.some(
          (event) => event.type === "run.updated" && event.payload.status === "failed",
        ),
      );
      expect(failed?.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "turn-item.updated",
            payload: expect.objectContaining({
              type: "error",
              failure: expect.objectContaining({
                class: "transport_error",
                code: "codex_workspace_routing_unavailable",
              }),
            }),
          }),
        ]),
      );
      expect(failed?.effects).toEqual([
        expect.objectContaining({
          request: { type: "provider-runtime.continue", processLossCount: 0, sourceRunId: run.id },
        }),
      ]);
    }),
);

effectIt.effect("fails rather than retries a provider thread request with an unknown outcome", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: { _tag: "CodexAppServerUnresponsiveError", method: "thread/start" },
    });

    yield* harness.startWithRetry;

    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
  }),
);

effectIt.effect("fails rather than starts a fresh thread when a resume outcome is unknown", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      resumeFailure: new ProviderAdapter.ProviderAdapterEventStreamError({
        driver: ProviderDriverKind.make("codex"),
        providerSessionId: ProviderSessionId.make("resume-provider-session"),
        cause: { _tag: "CodexAppServerUnresponsiveError", method: "thread/resume" },
      }),
    });

    const exit = yield* Effect.exit(harness.startWithRetry);

    expect(exit._tag).toBe("Success");
    expect(harness.freshThread).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
  }),
);

effectIt.effect.each([
  {
    name: "the provider needs sign-in",
    openFailure: new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver: ProviderDriverKind.make("antigravity"),
      providerSessionId: ProviderSessionId.make("new-provider-session"),
      requiresSignIn: true,
    }),
    message: "Failed to open antigravity provider session new-provider-session.",
  },
  {
    name: "provider setup refuses the session",
    openFailure: new ProviderSetupError({
      instanceId: ProviderInstanceId.make("codex"),
      operation: "models",
      detail: "Could not load your ChatGPT models. Check your connection and retry.",
      retryable: false,
    }),
    message: "Could not load your ChatGPT models. Check your connection and retry.",
  },
])("fails the run without a retry when $name", ({ openFailure, message }) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", openFailure });

    yield* harness.startWithRetry;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      { type: "error", status: "failed", failure: { class: "provider_error", message } },
    ]);
  }),
);

effectIt.effect("does not terminalize a provider-session open interruption", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", interruptOpen: true });

    const exit = yield* Effect.exit(harness.start);

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("does not overwrite a run interrupted while its provider session opens", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
      interruptRunBeforeOpenFailure: true,
    });

    yield* harness.start;

    expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.runs.at(-1)?.status).toBe("interrupted");
    expect(harness.settledRuns).toEqual([]);
    expect(projection.attempts[0]?.status).toBe("pending");
    expect(projection.nodes[0]?.status).toBe("pending");
    expect(projection.turnItems).toEqual([]);
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("checks the run's status without loading the thread's history", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "completed", turnStatus: "completed" },
    });

    yield* harness.start;

    const controls = harness.startRootRun.mock.calls[0]?.[0];
    expect(controls).toBeDefined();
    if (controls === undefined) return;
    expect(yield* controls.shouldStartProviderTurn!()).toBe(true);
    expect(yield* controls.shouldFinalizeRun!()).toBe(true);
    // Each check needs one run row; the recovery projection reads every run and open turn item.
    // The one read left is the start's inherited background items snapshot, not a status check.
    expect(
      harness.getRuntimeRecoveryProjection.mock.calls.length,
      "recovery projection reads beyond the inherited background items snapshot",
    ).toBe(1);
  }),
);

effectIt.effect("fails the run instead of replacing a native thread another client holds", () =>
  Effect.gen(function* () {
    const detail = "This conversation is open in another Codex client.";
    const harness = makeLocalCommandHarness({
      text: "Continue",
      resumeFailure: new ProviderAdapter.ProviderAdapterThreadInUseError({
        driver: ProviderDriverKind.make("codex"),
        providerThreadId: ProviderThreadId.make("new-provider-thread"),
        detail,
        cause: new Error("thread native-resume-thread already has an active writer"),
      }),
    });

    const exit = yield* Effect.exit(harness.start);

    expect(harness.freshThread).not.toHaveBeenCalled();
    expect(exit._tag).toBe("Success");
    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.providerThreads.at(-1)?.nativeThreadRef?.nativeId).toBe(
      "native-resume-thread",
    );
    expect(projection.contextHandoffs).toEqual([]);
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        title: "Provider turn failed to start",
        failure: { class: "provider_error", message: detail },
      },
    ]);
  }),
);

effectIt.effect("resumes the native thread once another session of this server lets go of it", () =>
  Effect.gen(function* () {
    const inUse = new ProviderAdapter.ProviderAdapterThreadInUseError({
      driver: ProviderDriverKind.make("codex"),
      providerThreadId: ProviderThreadId.make("new-provider-thread"),
      detail: "This conversation is open in another Codex client.",
      cause: new Error("thread native-resume-thread already has an active writer"),
    });
    let held = true;
    const releaseProviderThreadElsewhere = vi.fn(() =>
      Effect.sync(() => {
        held = false;
        return true;
      }),
    );
    let resumes = 0;
    const resumeThread = vi.fn(
      (
        resumeInput: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]>[0],
      ) =>
        Effect.suspend(() => {
          resumes += 1;
          return held ? Effect.fail(inUse) : Effect.succeed(resumeInput.providerThread);
        }),
    );
    const harness = makeLocalCommandHarness({
      text: "Continue",
      resumeThread,
      releaseProviderThreadElsewhere,
    });

    yield* harness.start;

    expect(releaseProviderThreadElsewhere).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: harness.projection().thread.id,
        providerThread: expect.objectContaining({
          nativeThreadRef: expect.objectContaining({ nativeId: "native-resume-thread" }),
        }),
      }),
    );
    expect(resumes).toBe(2);
    expect(harness.freshThread).not.toHaveBeenCalled();
    expect(harness.startRootRun).toHaveBeenCalledTimes(1);
    expect(harness.projection().turnItems.filter((item) => item.type === "error")).toEqual([]);
  }),
);

effectIt.effect("does not mistake a failed state read for a superseded run", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });

    yield* harness.start;

    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    const controls = harness.startRootRun.mock.calls[0]?.[0];
    expect(controls).toBeDefined();
    if (controls === undefined) return;
    const startCheck = yield* Effect.flip(controls.shouldStartProviderTurn!());
    const finalizeCheck = yield* Effect.flip(controls.shouldFinalizeRun!());
    expect(startCheck._tag).toBe("ProjectionStoreReadError");
    expect(finalizeCheck._tag).toBe("ProjectionStoreReadError");
  }),
);

effectIt.effect.each(["not_loaded", "error"] as const)(
  "signs out the existing native provider before opening the newly selected provider with status %s",
  (providerThreadStatus) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "/logout", previousNativeSession: true });
      const initial = harness.projection();
      harness.setProjection({
        ...initial,
        providerThreads: initial.providerThreads.map((thread) =>
          thread.id === "new-provider-thread"
            ? { ...thread, status: providerThreadStatus }
            : thread,
        ),
      });

      yield* harness.start;
      yield* harness.start;

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith({
        instanceId: harness.oldInstanceId,
        text: "/logout",
        hasAttachments: false,
        sentByPerson: true,
      });
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)?.status).toBe("completed");
      expect(projection.attempts[0]?.status).toBe("completed");
      expect(projection.nodes[0]?.status).toBe("completed");
      expect(projection.turnItems).toMatchObject([
        {
          type: "command_execution",
          title: "Provider signed out",
          output: "Provider signed out",
          status: "completed",
        },
      ]);
      expect(projection.providerTurns).toEqual([]);
      expect(projection.checkpoints).toEqual([]);
      expect(
        projection.providerThreads.find((thread) => thread.id === "new-provider-thread")?.status,
      ).toBe(providerThreadStatus);
    }),
);

effectIt.effect.each([
  { name: "an agent", createdBy: "agent" as const },
  // A scheduled delivery keeps its task author's createdBy.
  { name: "a scheduled task", scheduledTaskId: ScheduledTaskId.make("task") },
])("does not let $name sign a provider out", ({ name: _name, ...sender }) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "/logout",
      ...sender,
      previousNativeSession: true,
    });

    yield* harness.start;

    expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sentByPerson: false }),
    );
  }),
);

effectIt.effect(
  "stops an unresolved Auto selection before it can use its placeholder account",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Review the diff",
        nativeTurn: true,
        quotaAwareAuto: true,
      });
      yield* harness.start;
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        { type: "error", failure: { class: "validation_error", code: "auto_route_unresolved" } },
      ]);
    }),
);

effectIt.effect("refuses a turn that would spend prepaid credits the user did not allow", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Review the diff",
      nativeTurn: true,
      createdBy: "agent",
      creditRefusal: { credits: "out_of_scope", limitedUntil: "2026-09-08T00:00:00.000Z" },
    });

    yield* harness.start;

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        title: "Prepaid credits not allowed",
        // A usage limit would hold the account for the threads the user did allow.
        failure: { class: "permission_error", code: "prepaid_credits_not_allowed" },
      },
    ]);
  }),
);

for (const previousMessages of [[], ["/compact", " /COMPACT "]]) {
  effectIt.effect(
    `rejects compaction without conversation context after ${previousMessages.length} prior compactions`,
    () =>
      Effect.gen(function* () {
        const harness = makeLocalCommandHarness({ text: "/compact", previousMessages });

        yield* harness.start;

        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.tryHandlePromptCommand).not.toHaveBeenCalled();
        expect(harness.startRootRun).not.toHaveBeenCalled();
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          {
            type: "error",
            failure: {
              class: "validation_error",
              message: "Start a conversation before compacting this thread.",
            },
          },
        ]);
      }),
  );
}
effectIt.effect.each([undefined, "2099-01-01T00:00:00.000Z"])(
  "records a delegated startup usage refusal with reset %s",
  (resetAt) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Implement",
        delegatedChild: true,
        openFailure: new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: ProviderDriverKind.make("codex"),
          providerSessionId: ProviderSessionId.make("new-provider-session"),
          failure: {
            class: "usage_limit",
            code: "subscription_sharing_usage_limit_exceeded",
            message: "Usage limit reached",
            retryable: null,
            ...(resetAt === undefined ? {} : { resetAt }),
          },
        }),
      });
      yield* harness.start;
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: {
            class: "usage_limit",
            code: "subscription_sharing_usage_limit_exceeded",
            ...(resetAt === undefined ? {} : { resetAt }),
          },
        },
      ]);
    }),
);
effectIt.effect("rejects citation expansion before opening a provider session", () =>
  Effect.gen(function* () {
    const marker = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("assistant"),
      text: "\u0001".repeat(8_000),
      start: 0,
      end: 8_000,
      prefix: "",
      suffix: "",
    });
    const text = "x".repeat(80_000) + marker;
    expect(text.length).toBeLessThan(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
    expect(expandAssistantCitationsForProvider(text).length).toBeGreaterThan(
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
    );
    const harness = makeLocalCommandHarness({ text });
    yield* harness.start;
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startTurn).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        failure: { class: "validation_error", message: expect.stringContaining("120,000") },
      },
    ]);
    expect(harness.projection().messages[0]?.text).toBe(text);
  }),
);

function makeUsageLimitFailoverHarness(input: {
  readonly prompt?: string;
  readonly failoverLaunch?: AccountRouting.AccountRouting["Service"]["failoverLaunch"];
  readonly failoverLimitedThreads?: boolean;
  readonly providerInstances?: Record<
    string,
    {
      readonly driver: ProviderDriverKind;
      readonly enabled?: boolean;
      readonly allowBackground?: boolean;
    }
  >;
  readonly messageCreatedBy?: "user" | "agent";
  readonly messageCreationSource?: OrchestrationV2ThreadProjection["messages"][number]["creationSource"];
  readonly willRetry?: boolean;
  readonly startedThread?: {
    readonly nativeThreadId?: string;
    readonly itemIdentityVersion?: 2;
  };
  readonly accountsWithRoom?: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly mcpSignInsNeeded?: ReadonlyArray<string>;
    readonly onCredits?: boolean;
  }>;
  readonly openUsageLimitInstances?: ReadonlySet<ProviderInstanceId>;
  readonly ensureUsageLimitInstances?: ReadonlySet<ProviderInstanceId>;
  readonly resumeUsageLimitInstances?: ReadonlySet<ProviderInstanceId>;
  readonly usageLimitDetailsByInstance?: ReadonlyMap<
    ProviderInstanceId,
    {
      readonly code?: string;
      readonly message?: string;
      readonly resetAt?: string;
      readonly modelScope?: string;
    }
  >;
  readonly openNonLimitErrors?: ReadonlyMap<ProviderInstanceId, Error>;
  readonly ensureNonLimitErrors?: ReadonlyMap<ProviderInstanceId, Error>;
  readonly resumeNonLimitErrors?: ReadonlyMap<ProviderInstanceId, Error>;
  readonly creditRefusal?: (input: {
    readonly threadId: ThreadId;
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  }) => Effect.Effect<AccountRouting.CreditRefusal | null>;
  readonly adapterMetadataByInstance?: ReadonlyMap<
    ProviderInstanceId,
    {
      readonly driver?: ProviderDriverKind;
      readonly continuationKey: string;
      readonly supportsMultipleProviderThreadsPerSession?: boolean;
    }
  >;
  readonly modelContextWindowByInstance?: ReadonlyMap<ProviderInstanceId, number>;
  readonly prepareProviderHandoff?: ContextHandoffService.ContextHandoffServiceV2Shape["prepareProviderHandoff"];
  readonly getTurnStartHistory?: (
    callIndex: number,
  ) => Effect.Effect<
    ReadonlyArray<OrchestrationV2ThreadProjection["turnItems"][number]>,
    ProjectionStore.ProjectionStoreV2Error
  >;
  readonly onOpen?: (
    instanceId: ProviderInstanceId,
    mutateProjection: (
      updater: (current: OrchestrationV2ThreadProjection) => OrchestrationV2ThreadProjection,
    ) => void,
  ) => void;
  readonly rejectRunningCommit?: boolean;
  readonly failFirstRunningCommit?: boolean;
}) {
  let failFirstRunningCommitPending = input.failFirstRunningCommit === true;
  const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
  const threadId = ThreadId.make("thread-failover-1");
  const projectId = ProjectId.make("project-failover-1");
  const priorRunId = RunId.make("run-failover-0");
  const priorAttemptId = RunAttemptId.make("attempt-failover-0");
  const priorRootNodeId = NodeId.make("node-failover-0");
  const priorMessageId = MessageId.make("message-failover-0");
  const runId = RunId.make("run-failover-1");
  const attemptId = RunAttemptId.make("attempt-failover-1");
  const rootNodeId = NodeId.make("node-failover-1");
  const messageId = MessageId.make("message-failover-1");
  const checkpointScopeId = CheckpointScopeId.make("scope-failover-1");
  const providerThreadId = ProviderThreadId.make("provider-thread-failover-1");
  const initialSessionId = ProviderSessionId.make("provider-session-account-a");
  const driver = ProviderDriverKind.make("codex");
  const accountA = ProviderInstanceId.make("codex-account-a");
  const model = "gpt-5.4";
  const prompt = input.prompt ?? "Fix the parser bug";
  const isStarted = input.startedThread !== undefined;
  const runOrdinal = isStarted ? 2 : 1;

  const makeUsageLimitError = (instanceId: ProviderInstanceId, sessionId: ProviderSessionId) => {
    const details = input.usageLimitDetailsByInstance?.get(instanceId);
    return new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver,
      providerSessionId: sessionId,
      failure: {
        class: "usage_limit",
        code: details?.code ?? "usage_limit_reached",
        message: details?.message ?? `Usage limit reached on ${instanceId}`,
        retryable: null,
        resetAt: details?.resetAt ?? "2099-01-01T00:00:00.000Z",
        ...(details?.modelScope === undefined ? {} : { modelScope: details.modelScope }),
      },
    });
  };

  const priorRun: OrchestrationV2ThreadProjection["runs"][number] = {
    id: priorRunId,
    threadId,
    ordinal: 1,
    providerInstanceId: accountA,
    modelSelection: {
      instanceId: accountA,
      model,
    },
    providerThreadId,
    userMessageId: priorMessageId,
    rootNodeId: priorRootNodeId,
    activeAttemptId: priorAttemptId,
    status: "completed",
    requestedAt: DateTime.subtract(now, { minutes: 5 }),
    startedAt: DateTime.subtract(now, { minutes: 5 }),
    completedAt: DateTime.subtract(now, { minutes: 4 }),
    checkpointId: null,
    contextHandoffId: null,
  };
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    id: runId,
    threadId,
    ordinal: runOrdinal,
    providerInstanceId: accountA,
    modelSelection: {
      instanceId: accountA,
      model,
    },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver,
    providerInstanceId: accountA,
    providerSessionId: initialSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: isStarted
      ? {
          driver,
          nativeId: input.startedThread.nativeThreadId ?? "native-account-a",
          strength: "strong",
        }
      : null,
    nativeConversationHeadRef: null,
    ...(input.startedThread?.itemIdentityVersion === undefined
      ? {}
      : {
          nativeMetadata: {
            itemIdentityVersion: input.startedThread.itemIdentityVersion,
          },
        }),
    status: isStarted ? "active" : "not_loaded",
    firstRunOrdinal: 1,
    lastRunOrdinal: runOrdinal,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };

  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      projectId,
      title: "Failover test thread",
      providerInstanceId: accountA,
      modelSelection: {
        instanceId: accountA,
        model,
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: {
        parentThreadId: null,
        rootThreadId: threadId,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    messages: [
      ...(isStarted
        ? [
            {
              id: priorMessageId,
              threadId,
              runId: priorRunId,
              nodeId: priorRootNodeId,
              role: "user" as const,
              text: "Earlier prompt from run 1",
              attachments: [],
              streaming: false,
              createdBy: "user" as const,
              creationSource: "web" as const,
              createdAt: DateTime.subtract(now, { minutes: 5 }),
              updatedAt: DateTime.subtract(now, { minutes: 5 }),
            },
          ]
        : []),
      {
        id: messageId,
        threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: prompt,
        attachments: [],
        streaming: false,
        createdBy: input.messageCreatedBy ?? "user",
        creationSource: input.messageCreationSource ?? "web",
        createdAt: now,
        updatedAt: now,
      },
    ],
    runs: isStarted ? [priorRun, run] : [run],
    attempts: [
      {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: accountA,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerSessions: [],
    providerThreads: [providerThread],
    providerTurns: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    contextHandoffs: [],
    contextTransfers: [],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/failover-workspace",
        createdAt: now,
      },
    ],
    checkpoints: [],
    updatedAt: now,
  };

  const events: Array<OrchestrationV2DomainEvent> = [];
  const openedInstances: Array<ProviderInstanceId> = [];
  const openCalls: Array<{
    readonly instanceId: ProviderInstanceId;
    readonly providerSessionId: ProviderSessionId;
    readonly initialNativeThreadId?: string;
    readonly initialProviderItemIdentityVersion?: number;
  }> = [];
  const resumedInstances: Array<{
    readonly instanceId: ProviderInstanceId;
    readonly nativeThreadId: string | null;
  }> = [];
  const startedTurns: Array<{
    readonly instanceId: ProviderInstanceId;
    readonly text: string;
  }> = [];
  const recordedSilentRefusals: Array<
    Parameters<ProjectionStore.ProjectionStoreV2Shape["recordUsageLimitRefusal"]>[0]
  > = [];
  const refreshedInstances: Array<ProviderInstanceId> = [];
  const refreshDeferreds = new Map<ProviderInstanceId, Deferred.Deferred<void>>();
  const getRefreshDeferred = (instanceId: ProviderInstanceId) => {
    let deferred = refreshDeferreds.get(instanceId);
    if (deferred === undefined) {
      deferred = Deferred.makeUnsafe<void>();
      refreshDeferreds.set(instanceId, deferred);
    }
    return deferred;
  };
  const detach = vi.fn<ProviderSessionManager.ProviderSessionManagerV2Shape["detach"]>(
    () => Effect.void,
  );
  const refreshInstance = vi.fn((instanceId: ProviderInstanceId) => {
    refreshedInstances.push(instanceId);
    return Deferred.succeed(getRefreshDeferred(instanceId), undefined).pipe(Effect.as([]));
  });
  const recordUsageLimitRefusal = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["recordUsageLimitRefusal"]
  >((refusal) =>
    Effect.sync(() => {
      recordedSilentRefusals.push(refusal);
    }),
  );
  const accountsWithRoom = vi.fn(() =>
    Effect.succeed(
      (input.accountsWithRoom ?? []).map((candidate) => ({
        instanceId: candidate.instanceId,
        model: candidate.model,
        mcpSignInsNeeded: candidate.mcpSignInsNeeded ?? [],
        onCredits: candidate.onCredits ?? false,
      })),
    ),
  );
  let historyCallCount = 0;

  const open = vi.fn<ProviderSessionManager.ProviderSessionManagerV2Shape["open"]>(
    ({
      providerSessionId,
      modelSelection,
      initialNativeThreadId,
      initialProviderItemIdentityVersion,
    }) => {
      const instanceId = modelSelection.instanceId;
      openedInstances.push(instanceId);
      openCalls.push({
        instanceId,
        providerSessionId,
        ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
        ...(initialProviderItemIdentityVersion === undefined
          ? {}
          : { initialProviderItemIdentityVersion }),
      });
      input.onOpen?.(instanceId, (updater) => {
        projection = updater(projection);
      });
      const openNonLimitError = input.openNonLimitErrors?.get(instanceId);
      if (openNonLimitError !== undefined) {
        return Effect.fail(
          new ProviderSessionManager.ProviderSessionOpenError({
            instanceId,
            providerSessionId,
            cause: openNonLimitError,
          }),
        );
      }
      if (input.openUsageLimitInstances?.has(instanceId)) {
        return Effect.fail(
          new ProviderSessionManager.ProviderSessionOpenError({
            instanceId,
            providerSessionId,
            cause: makeUsageLimitError(instanceId, providerSessionId),
          }),
        );
      }
      const ensureThread = vi.fn(
        (ensureInput: {
          readonly existingProviderThread?: OrchestrationV2ThreadProjection["providerThreads"][number];
        }) => {
          const ensureNonLimitError = input.ensureNonLimitErrors?.get(instanceId);
          if (ensureNonLimitError !== undefined) {
            return Effect.fail(ensureNonLimitError as never);
          }
          if (input.ensureUsageLimitInstances?.has(instanceId)) {
            return Effect.fail(makeUsageLimitError(instanceId, providerSessionId));
          }
          const baseThread = ensureInput.existingProviderThread ?? providerThread;
          return Effect.succeed({
            ...baseThread,
            providerInstanceId: instanceId,
            providerSessionId,
            nativeThreadRef: {
              driver,
              nativeId: `native-${instanceId}`,
              strength: "strong" as const,
            },
            status: "active" as const,
          });
        },
      );
      const resumeThread = vi.fn(
        (resumeInput: {
          readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number];
        }) => {
          resumedInstances.push({
            instanceId,
            nativeThreadId: resumeInput.providerThread.nativeThreadRef?.nativeId ?? null,
          });
          const resumeNonLimitError = input.resumeNonLimitErrors?.get(instanceId);
          if (resumeNonLimitError !== undefined) {
            return Effect.fail(resumeNonLimitError as never);
          }
          if (input.resumeUsageLimitInstances?.has(instanceId)) {
            return Effect.fail(makeUsageLimitError(instanceId, providerSessionId));
          }
          return Effect.succeed({
            ...resumeInput.providerThread,
            providerInstanceId: instanceId,
            providerSessionId,
            status: "active" as const,
          });
        },
      );
      const startTurn = vi.fn((turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) => {
        startedTurns.push({ instanceId, text: turnInput.message.text });
        return Effect.void;
      });
      const contextWindow = input.modelContextWindowByInstance?.get(instanceId);
      return Effect.succeed({
        driver,
        providerSession: {
          id: providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready" as const,
          cwd: "/tmp/failover-workspace",
          model: null,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        ...(contextWindow === undefined ? {} : { getModelContextWindow: () => contextWindow }),
        ensureThread,
        resumeThread,
        startTurn,
      } as never);
    },
  );

  const startRootRun = vi.fn<
    (runInput: RunExecutionService.RunExecutionServiceV2StartRootRunInput) => Effect.Effect<void>
  >((runInput) =>
    Effect.gen(function* () {
      const turn = yield* runInput.prepareTurn!(
        {
          ...runInput,
        } as never,
        false,
      );
      yield* runInput.session
        .startTurn(turn.turnInput)
        .pipe(Effect.tapError(turn.notAccepted), Effect.andThen(turn.accepted));
    }).pipe(Effect.orDie),
  );

  const writeIfRunCurrent = vi.fn(({ events: incoming, activeAttemptId, expectedStatus }) =>
    Effect.suspend(() => {
      const current = projection.runs.find((candidate) => candidate.id === runId);
      const isRunningTransition = incoming.some(
        (event: OrchestrationV2DomainEvent) =>
          event.type === "run.updated" && event.payload.status === "running",
      );
      if (isRunningTransition && failFirstRunningCommitPending) {
        failFirstRunningCommitPending = false;
        return Effect.fail(
          new EventSink.EventSinkWriteError({
            eventCount: incoming.length,
            cause: "transient sqlite busy",
          }),
        );
      }
      const committed =
        !(input.rejectRunningCommit === true && isRunningTransition) &&
        current !== undefined &&
        current.activeAttemptId === activeAttemptId &&
        current.status === expectedStatus;
      if (committed) {
        for (const event of incoming) {
          expect(isDomainEvent(event)).toBe(true);
          events.push(event);
          projection = ProjectionStore.applyToProjection(projection, event);
        }
      }
      return Effect.succeed({ committed, storedEvents: [] });
    }),
  );

  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff:
            input.prepareProviderHandoff ??
            ((handoff) =>
              isStarted
                ? Effect.succeed({
                    ...handoff,
                    id: ContextHandoffId.make(`failover-handoff-${handoff.toProviderInstanceId}`),
                    createdByProviderInstanceId: handoff.toProviderInstanceId,
                    status: "ready",
                    summaryMessageId: null,
                    summaryText: "SUMMARY_FROM_RUN_1",
                    updatedAt: handoff.createdAt,
                  })
                : Effect.die("unexpected handoff on first turn")),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        IdAllocator.layer,
        NodePath.layer,
        Layer.mock(ServerConfig.ServerConfig)({
          worktreesDir: managedWorktreesDir,
          stateDir: `${managedWorktreesDir}/../state`,
          dbPath: `${managedWorktreesDir}/../state/statev2.sqlite`,
        } as ServerConfig.ServerConfig["Service"]),
        ServerSettings.layerTest({
          failoverLimitedThreads: input.failoverLimitedThreads ?? true,
          ...(input.providerInstances === undefined
            ? {}
            : { providerInstances: input.providerInstances }),
        }),
        ProviderSkillsTestkit.layer,
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          refreshInstance,
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
          getMetadata: (instanceId) => {
            const meta = input.adapterMetadataByInstance?.get(instanceId);
            return Effect.succeed({
              driver: meta?.driver ?? driver,
              continuationKey: meta?.continuationKey ?? `key:${instanceId}`,
              enabled: true,
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                sessions: {
                  ...CodexProviderCapabilitiesV2.sessions,
                  supportsMultipleProviderThreadsPerSession:
                    meta?.supportsMultipleProviderThreadsPerSession ??
                    CodexProviderCapabilitiesV2.sessions.supportsMultipleProviderThreadsPerSession,
                },
              },
            });
          },
        }),
        Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom,
          creditRefusal: input.creditRefusal ?? (() => Effect.succeed(null)),
          ...(input.failoverLaunch === undefined ? {} : { failoverLaunch: input.failoverLaunch }),
        }),
        FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ workspaceRoot: "/tmp/failover-workspace" } as never),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          getForkSourceRunIds: () => Effect.succeed([]),
          recordUsageLimitRefusal,
          getThreadRecords: () => Effect.succeed(projection),
          getTurnStartContext: () => Effect.succeed({ ...projection, hasConversation: true }),
          getRuntimeRecoveryProjection: () =>
            Effect.succeed({ ...projection, hasConversation: true }),
          getRun: (_threadId, id) =>
            Effect.succeed(projection.runs.find((candidate) => candidate.id === id)),
          getTurnStartHistory: () =>
            input.getTurnStartHistory
              ? input.getTurnStartHistory(historyCallCount++)
              : Effect.succeed([]),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          detach,
          releaseIfSilent: () => Effect.succeed(false),
          isLive: () => Effect.succeed(false),
          get: () => Effect.succeedNone,
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: () => Effect.void,
        }),
        WorktreeSetupTracker.layer,
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          activeWorkspaces: Effect.succeed([]),
        }),
        Layer.mock(WorkspaceGuard.WorkspaceGuard)({
          ensure: () => Effect.succeed({ _tag: "unmanaged" }),
          takeRecreated: () => Effect.undefined,
        }),
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
          allocate: () => Effect.succeed(1),
        }),
        layerNoTaskFolders,
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: ({ thread }) =>
            Effect.succeed({
              cwd: "/tmp/failover-workspace",
              runtimeMode: thread.runtimeMode,
            } as never),
        }),
      ),
    ),
  );

  const runWithService = <A, E>(
    fn: (service: ProviderTurnStart.ProviderTurnStartServiceV2["Service"]) => Effect.Effect<A, E>,
  ) =>
    Effect.flatMap(ProviderTurnStart.ProviderTurnStartServiceV2, fn).pipe(
      Effect.provide(layer),
      Effect.provideService(ProviderTurnStart.HostLoadPerCpu, Effect.succeed(0)),
      Effect.provideService(AwakeSinceWake, Effect.void),
    );

  return {
    threadId,
    runId,
    providerThreadId,
    accountA,
    initialSessionId,
    open,
    openCalls,
    detach,
    refreshInstance,
    awaitRefresh: (instanceId: ProviderInstanceId) =>
      Deferred.await(getRefreshDeferred(instanceId)),
    recordUsageLimitRefusal,
    recordedSilentRefusals,
    refreshedInstances,
    accountsWithRoom,
    startRootRun,
    openedInstances,
    resumedInstances,
    startedTurns,
    events,
    projection: () => projection,
    runWithService,
    start: runWithService((service) =>
      service.start({
        threadId,
        runId,
        ...(input.willRetry === undefined ? {} : { willRetry: input.willRetry }),
      }),
    ),
  };
}

effectIt.effect(
  "transparently fails over to an eligible alternate account on immediate open usage_limit refusal without emitting a failure item",
  () =>
    Effect.gen(function* () {
      const accountB = ProviderInstanceId.make("codex-account-b");
      const harness = makeUsageLimitFailoverHarness({
        prompt: "Fix the parser bug",
        willRetry: true,
        openUsageLimitInstances: new Set([ProviderInstanceId.make("codex-account-a")]),
        accountsWithRoom: [
          { instanceId: ProviderInstanceId.make("codex-account-a"), model: "gpt-5.4" },
          { instanceId: accountB, model: "gpt-5.4" },
        ],
      });

      yield* harness.start;
      yield* harness.awaitRefresh(harness.accountA);

      expect(harness.openedInstances).toEqual([harness.accountA, accountB]);
      expect(harness.startedTurns).toEqual([{ instanceId: accountB, text: "Fix the parser bug" }]);
      expect(harness.startedTurns[0]?.text).not.toContain(CONTINUE_PROMPT);
      expect(harness.projection().thread.providerInstanceId).toBe(accountB);
      expect(harness.projection().thread.modelSelection.instanceId).toBe(accountB);
      expect(harness.projection().runs[0]?.status).toBe("running");
      expect(harness.projection().runs[0]?.providerInstanceId).toBe(accountB);
      expect(harness.projection().turnItems.filter((item) => item.type === "error")).toEqual([]);
      expect(harness.events.some((event) => event.type === "thread.provider-switched")).toBe(true);
      expect(harness.refreshInstance).toHaveBeenCalledWith(harness.accountA);
      expect(harness.recordedSilentRefusals).toMatchObject([
        {
          providerInstanceId: harness.accountA,
          resetAt: "2099-01-01T00:00:00.000Z",
          code: "usage_limit_reached",
        },
      ]);
    }),
);

effectIt.effect(
  "detaches the refusing account session and fails over transparently when ensureThread refuses with usage_limit",
  () =>
    Effect.gen(function* () {
      const accountB = ProviderInstanceId.make("codex-account-b");
      const harness = makeUsageLimitFailoverHarness({
        prompt: "Refactor the cache",
        ensureUsageLimitInstances: new Set([ProviderInstanceId.make("codex-account-a")]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
      });

      yield* harness.start;

      expect(harness.openedInstances).toEqual([harness.accountA, accountB]);
      expect(harness.detach).toHaveBeenCalledWith(
        expect.objectContaining({
          providerSessionId: harness.initialSessionId,
          revokeMcpCredential: false,
        }),
      );
      expect(harness.startedTurns).toEqual([{ instanceId: accountB, text: "Refactor the cache" }]);
      expect(harness.projection().runs[0]?.status).toBe("running");
      expect(harness.projection().runs[0]?.providerInstanceId).toBe(accountB);
      expect(harness.projection().turnItems.filter((item) => item.type === "error")).toEqual([]);
    }),
);

effectIt.effect(
  "retries across up to two alternate accounts without retrying already-tried instances",
  () =>
    Effect.gen(function* () {
      const accountB = ProviderInstanceId.make("codex-account-b");
      const accountC = ProviderInstanceId.make("codex-account-c");
      const harness = makeUsageLimitFailoverHarness({
        prompt: "Run the migration",
        openUsageLimitInstances: new Set([ProviderInstanceId.make("codex-account-a"), accountB]),
        accountsWithRoom: [
          { instanceId: ProviderInstanceId.make("codex-account-a"), model: "gpt-5.4" },
          { instanceId: accountB, model: "gpt-5.4" },
          { instanceId: accountC, model: "gpt-5.4" },
        ],
      });

      yield* harness.start;

      expect(harness.openedInstances).toEqual([harness.accountA, accountB, accountC]);
      expect(harness.startedTurns).toEqual([{ instanceId: accountC, text: "Run the migration" }]);
      expect(harness.projection().thread.providerInstanceId).toBe(accountC);
      expect(harness.projection().runs[0]?.status).toBe("running");
      expect(harness.projection().turnItems.filter((item) => item.type === "error")).toEqual([]);
      expect(harness.recordedSilentRefusals.map((r) => r.providerInstanceId)).toEqual([
        harness.accountA,
        accountB,
      ]);
    }),
);

effectIt.effect(
  "cools down an alternate account whose sign-in fails to renew after a usage-limit failover (AB#11710)",
  () =>
    Effect.gen(function* () {
      const accountB = ProviderInstanceId.make("codex-account-b");
      const harness = makeUsageLimitFailoverHarness({
        prompt: "Run the migration",
        openUsageLimitInstances: new Set([ProviderInstanceId.make("codex-account-a")]),
        openNonLimitErrors: new Map([
          [
            accountB,
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: ProviderDriverKind.make("codex"),
              providerSessionId: ProviderSessionId.make("provider-session-refresh-b"),
              failure: {
                class: "provider_error",
                code: AUTH_REFRESH_FAILED_FAILURE_CODE,
                message: "Could not renew the ChatGPT connection.",
                retryable: true,
              },
            }),
          ],
        ]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
      });

      yield* harness.start;

      expect(harness.openedInstances).toEqual([harness.accountA, accountB]);
      expect(harness.recordedSilentRefusals).toContainEqual(
        expect.objectContaining({
          providerInstanceId: accountB,
          code: AUTH_REFRESH_FAILED_FAILURE_CODE,
        }),
      );
    }),
);

effectIt.effect(
  "caps transparent in-run usage_limit failovers at two retries and settles cleanly on the original account with its original error",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const accountC = ProviderInstanceId.make("codex-account-c");
      const accountD = ProviderInstanceId.make("codex-account-d");
      const harness = makeUsageLimitFailoverHarness({
        openUsageLimitInstances: new Set([accountA, accountB, accountC]),
        usageLimitDetailsByInstance: new Map([
          [
            accountA,
            {
              code: "account_a_limit",
              message: "Account A primary quota reached",
              resetAt: "2099-01-01T01:00:00.000Z",
            },
          ],
          [
            accountB,
            {
              code: "account_b_limit",
              message: "Account B quota reached",
              resetAt: "2099-01-01T02:00:00.000Z",
            },
          ],
          [
            accountC,
            {
              code: "account_c_limit",
              message: "Account C quota reached",
              resetAt: "2099-01-01T03:00:00.000Z",
            },
          ],
        ]),
        accountsWithRoom: [
          { instanceId: accountB, model: "gpt-5.4" },
          { instanceId: accountC, model: "gpt-5.4" },
          { instanceId: accountD, model: "gpt-5.4" },
        ],
      });

      yield* harness.start;
      yield* harness.awaitRefresh(accountA);
      yield* harness.awaitRefresh(accountB);
      yield* harness.awaitRefresh(accountC);

      expect(harness.openedInstances).toEqual([accountA, accountB, accountC]);
      expect(harness.startedTurns).toEqual([]);
      expect(harness.events.some((event) => event.type === "thread.provider-switched")).toBe(false);
      expect(harness.projection().thread.providerInstanceId).toBe(accountA);
      expect(harness.projection().runs[0]?.status).toBe("failed");
      expect(harness.projection().runs[0]?.providerInstanceId).toBe(accountA);
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: {
            class: "usage_limit",
            code: "account_a_limit",
            message: "Account A primary quota reached",
            resetAt: "2099-01-01T01:00:00.000Z",
          },
        },
      ]);
      // Alternate accounts B and C had their refusals durably recorded even though settlement blames A.
      expect(harness.recordedSilentRefusals).toMatchObject([
        { providerInstanceId: accountA, code: "account_a_limit" },
        { providerInstanceId: accountB, code: "account_b_limit" },
        { providerInstanceId: accountC, code: "account_c_limit" },
      ]);
    }),
);

effectIt.effect(
  "preserves the original account usage_limit error and detaches the alternate session when failover hits a non-limit error",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const harness = makeUsageLimitFailoverHarness({
        willRetry: true,
        openUsageLimitInstances: new Set([accountA]),
        usageLimitDetailsByInstance: new Map([
          [
            accountA,
            {
              code: "account_a_limit",
              message: "Account A reached its limit",
              resetAt: "2099-01-01T04:00:00.000Z",
            },
          ],
        ]),
        ensureNonLimitErrors: new Map([
          [
            accountB,
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: ProviderDriverKind.make("codex"),
              threadId: ThreadId.make("thread-failover-1"),
              providerThreadId: ProviderThreadId.make("provider-thread-failover-1"),
              runId: RunId.make("run-failover-1"),
              cause: new Error("ECONNRESET on account B"),
            }),
          ],
        ]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
      });

      yield* harness.start;

      const bSessionId = harness.openCalls.find(
        (call) => call.instanceId === accountB,
      )?.providerSessionId;
      expect(bSessionId).toBeDefined();
      expect(harness.detach).toHaveBeenCalledWith(
        expect.objectContaining({
          providerSessionId: bSessionId,
          revokeMcpCredential: false,
        }),
      );
      expect(harness.events.some((event) => event.type === "thread.provider-switched")).toBe(false);
      expect(harness.projection().thread.providerInstanceId).toBe(accountA);
      expect(harness.projection().runs[0]?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: {
            class: "usage_limit",
            code: "account_a_limit",
            message: "Account A reached its limit",
            resetAt: "2099-01-01T04:00:00.000Z",
          },
        },
      ]);
      // B failed with a non-limit error, so B must not be recorded as usage-limited.
      expect(harness.recordedSilentRefusals.map((r) => r.providerInstanceId)).toEqual([accountA]);
    }),
);

effectIt.effect(
  "preserves concurrent thread edits and newer next-turn modelSelection when emitting thread.provider-switched",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const accountZ = ProviderInstanceId.make("codex-account-z");
      const pinnedAt = DateTime.makeUnsafe("2026-11-27T00:01:00.000Z");
      const archivedAt = DateTime.makeUnsafe("2026-11-27T00:02:00.000Z");
      const snoozedUntil = DateTime.makeUnsafe("2026-11-27T05:00:00.000Z");

      const harness = makeUsageLimitFailoverHarness({
        openUsageLimitInstances: new Set([accountA]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
        onOpen: (instanceId, mutateProjection) => {
          if (instanceId !== accountB) return;
          mutateProjection((current) => ({
            ...current,
            thread: {
              ...current.thread,
              title: "User renamed thread in flight",
              pinnedAt,
              archivedAt,
              snoozedUntil,
              runtimeMode: "approval-required",
              modelSelection: { instanceId: accountZ, model: "gpt-5.4-mini" },
            },
          }));
        },
      });

      yield* harness.start;

      const switchedEvent = harness.events.find(
        (event) => event.type === "thread.provider-switched",
      );
      expect(switchedEvent).toBeDefined();
      expect(harness.projection().thread.title).toBe("User renamed thread in flight");
      expect(harness.projection().thread.pinnedAt).toEqual(pinnedAt);
      expect(harness.projection().thread.archivedAt).toEqual(archivedAt);
      expect(harness.projection().thread.snoozedUntil).toEqual(snoozedUntil);
      expect(harness.projection().thread.runtimeMode).toBe("approval-required");
      expect(harness.projection().thread.modelSelection).toEqual({
        instanceId: accountZ,
        model: "gpt-5.4-mini",
      });
      expect(harness.projection().runs[0]?.providerInstanceId).toBe(accountB);
      expect(harness.startedTurns).toEqual([{ instanceId: accountB, text: "Fix the parser bug" }]);
    }),
);

effectIt.effect(
  "creates a separate providerThread row with recovery handoff on a started thread without native resume and preserves the original account row",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const harness = makeUsageLimitFailoverHarness({
        prompt: "Continue working on the parser",
        startedThread: {
          nativeThreadId: "native-account-a",
          itemIdentityVersion: 2,
        },
        resumeUsageLimitInstances: new Set([accountA]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
        adapterMetadataByInstance: new Map([
          [accountA, { continuationKey: "codex-home-a" }],
          [accountB, { continuationKey: "codex-home-b" }],
        ]),
      });

      yield* harness.start;

      const bOpenCall = harness.openCalls.find((call) => call.instanceId === accountB);
      expect(bOpenCall?.initialNativeThreadId).toBeUndefined();
      expect(bOpenCall?.initialProviderItemIdentityVersion).toBeUndefined();

      const finalProjection = harness.projection();
      const rowA = finalProjection.providerThreads.find(
        (row) => row.id === harness.providerThreadId,
      );
      const rowB = finalProjection.providerThreads.find(
        (row) => row.providerInstanceId === accountB,
      );
      expect(rowA?.providerInstanceId).toBe(accountA);
      expect(rowA?.nativeThreadRef?.nativeId).toBe("native-account-a");
      expect(rowB).toBeDefined();
      expect(rowB?.id).not.toBe(harness.providerThreadId);
      expect(finalProjection.thread.activeProviderThreadId).toBe(rowB?.id);
      const activeRun = finalProjection.runs.find((r) => r.id === harness.runId);
      expect(activeRun?.providerThreadId).toBe(rowB?.id);
      expect(finalProjection.attempts[0]?.providerThreadId).toBe(rowB?.id);
      expect(finalProjection.nodes[0]?.providerThreadId).toBe(rowB?.id);
      expect(harness.startedTurns).toHaveLength(1);
      expect(harness.startedTurns[0]?.instanceId).toBe(accountB);
      expect(harness.startedTurns[0]?.text).toContain("SUMMARY_FROM_RUN_1");
    }),
);

effectIt.effect(
  "never runs a started thread on a blank session when recovery handoff preparation fails",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const harness = makeUsageLimitFailoverHarness({
        startedThread: { nativeThreadId: "native-account-a" },
        resumeUsageLimitInstances: new Set([accountA]),
        usageLimitDetailsByInstance: new Map([
          [
            accountA,
            {
              code: "account_a_limit",
              message: "Account A limit reached",
              resetAt: "2099-01-01T06:00:00.000Z",
            },
          ],
        ]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
        adapterMetadataByInstance: new Map([
          [accountA, { continuationKey: "codex-home-a" }],
          [accountB, { continuationKey: "codex-home-b" }],
        ]),
        prepareProviderHandoff: (handoff) =>
          Effect.fail(
            new ContextHandoffService.ContextHandoffPrepareError({
              threadId: handoff.threadId,
              targetRunId: handoff.targetRunId,
              fromProviderThreadIds: [...handoff.fromProviderThreadIds],
              toProviderThreadId: handoff.toProviderThreadId,
              cause: "handoff storage unavailable",
            }),
          ),
      });

      yield* harness.start;

      const bSessionId = harness.openCalls.find(
        (call) => call.instanceId === accountB,
      )?.providerSessionId;
      expect(bSessionId).toBeDefined();
      expect(harness.detach).toHaveBeenCalledWith(
        expect.objectContaining({
          providerSessionId: bSessionId,
          revokeMcpCredential: false,
        }),
      );
      expect(harness.startedTurns).toEqual([]);
      expect(harness.events.some((event) => event.type === "thread.provider-switched")).toBe(false);
      expect(harness.projection().runs.find((r) => r.id === harness.runId)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: {
            class: "usage_limit",
            code: "account_a_limit",
            message: "Account A limit reached",
          },
        },
      ]);
    }),
);

effectIt.effect.each([
  { path: "an account switch before the turn", limited: false },
  { path: "a usage-limit switch during the turn", limited: true },
])("continues fresh with a handoff when history may not be replayed after $path", ({ limited }) =>
  Effect.gen(function* () {
    const accountA = ProviderInstanceId.make("codex-account-a");
    const accountB = ProviderInstanceId.make("codex-account-b");
    const refusing = limited ? accountB : accountA;
    const harness = makeUsageLimitFailoverHarness({
      startedThread: { nativeThreadId: "native-account-a" },
      ...(limited ? { resumeUsageLimitInstances: new Set([accountA]) } : {}),
      resumeNonLimitErrors: new Map([
        [refusing, new Error("resume refused", { cause: foreignHistoryCause() })],
      ]),
      accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
      adapterMetadataByInstance: new Map([
        [accountA, { continuationKey: "shared-home" }],
        [accountB, { continuationKey: "shared-home" }],
      ]),
    });

    yield* harness.start;

    expect(harness.startedTurns).toHaveLength(1);
    expect(harness.startedTurns[0]?.instanceId).toBe(refusing);
    expect(harness.startedTurns[0]?.text).toContain("SUMMARY_FROM_RUN_1");
    expect(
      harness.projection().providerThreads.find((row) => row.id === harness.providerThreadId)
        ?.nativeThreadRef?.nativeId,
    ).toBe(`native-${refusing}`);
  }),
);

effectIt.effect.each([
  { first: "cannot resume", firstRefuses: false, nativeAlternate: "resumes it", refuses: false },
  {
    first: "cannot resume",
    firstRefuses: false,
    nativeAlternate: "may not replay it",
    refuses: true,
  },
  {
    first: "may not replay the history",
    firstRefuses: true,
    nativeAlternate: "resumes it",
    refuses: false,
  },
])(
  "detaches an alternate that $first and cannot fit the handoff, then tries a natively-resumable one that $nativeAlternate",
  ({ firstRefuses, refuses }) =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const accountC = ProviderInstanceId.make("codex-account-c");
      const harness = makeUsageLimitFailoverHarness({
        startedThread: { nativeThreadId: "native-account-a" },
        resumeUsageLimitInstances: new Set([accountA]),
        accountsWithRoom: [
          { instanceId: accountB, model: "gpt-5.4" },
          { instanceId: accountC, model: "gpt-5.4" },
        ],
        adapterMetadataByInstance: new Map([
          [accountA, { continuationKey: "shared-codex-home" }],
          [
            accountB,
            { continuationKey: firstRefuses ? "shared-codex-home" : "isolated-codex-home" },
          ],
          [accountC, { continuationKey: "shared-codex-home" }],
        ]),
        resumeNonLimitErrors: new Map(
          [...(firstRefuses ? [accountB] : []), ...(refuses ? [accountC] : [])].map(
            (instanceId) =>
              [instanceId, new Error("resume refused", { cause: foreignHistoryCause() })] as const,
          ),
        ),
        // Make B's context window too small to fit the recovery handoff.
        modelContextWindowByInstance: new Map([[accountB, 10]]),
        prepareProviderHandoff: (handoff) =>
          Effect.succeed({
            ...handoff,
            id: ContextHandoffId.make(`oversized-handoff-${handoff.toProviderInstanceId}`),
            createdByProviderInstanceId: handoff.toProviderInstanceId,
            status: "ready",
            summaryMessageId: null,
            summaryText: "X".repeat(20_000),
            updatedAt: handoff.createdAt,
          }),
      });

      yield* harness.start;

      const bSessionId = harness.openCalls.find(
        (call) => call.instanceId === accountB,
      )?.providerSessionId;
      expect(bSessionId).toBeDefined();
      expect(harness.detach).toHaveBeenCalledWith(
        expect.objectContaining({
          providerSessionId: bSessionId,
          revokeMcpCredential: false,
        }),
      );
      expect(harness.resumedInstances).toEqual([
        { instanceId: accountA, nativeThreadId: "native-account-a" },
        ...(firstRefuses ? [{ instanceId: accountB, nativeThreadId: "native-account-a" }] : []),
        { instanceId: accountC, nativeThreadId: "native-account-a" },
      ]);
      // Nothing of the abandoned switch is saved.
      expect(
        harness.events.filter(
          (event) =>
            event.type === "context-handoff.updated" && event.providerInstanceId === accountB,
        ),
      ).toEqual([]);
      // C was chosen to keep the history, so a refusal must not start it on an empty session.
      expect(harness.startedTurns).toEqual(
        refuses ? [] : [{ instanceId: accountC, text: "Fix the parser bug" }],
      );
      expect(harness.projection().runs.find((r) => r.id === harness.runId)).toMatchObject(
        refuses ? { status: "failed" } : { providerInstanceId: accountC },
      );
    }),
);

effectIt.effect(
  "skips an alternate candidate when creditRefusal fails or defects instead of allowing spend",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const accountC = ProviderInstanceId.make("codex-account-c");
      const harness = makeUsageLimitFailoverHarness({
        openUsageLimitInstances: new Set([accountA]),
        accountsWithRoom: [
          { instanceId: accountB, model: "gpt-5.4" },
          { instanceId: accountC, model: "gpt-5.4" },
        ],
        creditRefusal: ({ instanceId }) =>
          instanceId === accountB
            ? Effect.die(new Error("settings store unavailable"))
            : Effect.succeed(null),
      });

      yield* harness.start;

      expect(harness.openedInstances).toEqual([accountA, accountC]);
      expect(harness.startedTurns).toEqual([{ instanceId: accountC, text: "Fix the parser bug" }]);
    }),
);

effectIt.effect(
  "tracks failover state across start() retries so willRetry cannot reset the two-retry cap",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const accountC = ProviderInstanceId.make("codex-account-c");
      const accountD = ProviderInstanceId.make("codex-account-d");
      const harness = makeUsageLimitFailoverHarness({
        willRetry: true,
        openUsageLimitInstances: new Set([accountA, accountC]),
        accountsWithRoom: [
          { instanceId: accountB, model: "gpt-5.4" },
          { instanceId: accountC, model: "gpt-5.4" },
          { instanceId: accountD, model: "gpt-5.4" },
        ],
        // On attempt 1, A fails over to B (failover retry #1), then committing the running transition
        // fails transiently. On attempt 2 (start() retried by caller), failover state remembers B was
        // tried and retry count = 1, so A fails over to C (failover retry #2) and hits the cap without
        // ever touching D.
        failFirstRunningCommit: true,
      });

      yield* harness.runWithService((service) =>
        Effect.gen(function* () {
          const first = yield* Effect.result(
            service.start({
              threadId: harness.threadId,
              runId: harness.runId,
              willRetry: true,
            }),
          );
          expect(first._tag).toBe("Failure");

          // Second call on the same runId must keep triedInstanceIds (including B) and retry count = 1.
          yield* service.start({
            threadId: harness.threadId,
            runId: harness.runId,
            willRetry: true,
          });
        }),
      );

      const bSessionId = harness.openCalls.find(
        (call) => call.instanceId === accountB,
      )?.providerSessionId;
      expect(bSessionId).toBeDefined();
      expect(harness.detach).toHaveBeenCalledWith(
        expect.objectContaining({
          providerSessionId: bSessionId,
          revokeMcpCredential: false,
        }),
      );
      expect(harness.openedInstances).toEqual([accountA, accountB, accountA, accountC]);
      expect(harness.openedInstances).not.toContain(accountD);
      expect(harness.projection().runs[0]?.status).toBe("failed");
      expect(harness.projection().runs[0]?.providerInstanceId).toBe(accountA);
    }),
);

effectIt.effect(
  "derives a shared ProviderSessionId when the alternate adapter supports multiple provider threads per session",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const harness = makeUsageLimitFailoverHarness({
        openUsageLimitInstances: new Set([accountA]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
        adapterMetadataByInstance: new Map([
          [
            accountB,
            { continuationKey: "shared-b", supportsMultipleProviderThreadsPerSession: true },
          ],
        ]),
      });

      const expectedSharedSessionId = yield* Effect.map(IdAllocator.IdAllocatorV2, (allocator) =>
        allocator.derive.providerSession({ providerInstanceId: accountB }),
      ).pipe(Effect.provide(IdAllocator.layer));

      yield* harness.start;

      const bOpenCall = harness.openCalls.find((call) => call.instanceId === accountB);
      expect(bOpenCall?.providerSessionId).toBe(expectedSharedSessionId);
    }),
);

effectIt.effect(
  "detaches the opened alternate session when committing the running transition is rejected",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const harness = makeUsageLimitFailoverHarness({
        openUsageLimitInstances: new Set([accountA]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
        rejectRunningCommit: true,
      });

      yield* harness.start;

      const bSessionId = harness.openCalls.find(
        (call) => call.instanceId === accountB,
      )?.providerSessionId;
      expect(bSessionId).toBeDefined();
      expect(harness.detach).toHaveBeenCalledWith(
        expect.objectContaining({
          providerSessionId: bSessionId,
          revokeMcpCredential: false,
        }),
      );
      expect(harness.startRootRun).not.toHaveBeenCalled();
    }),
);

effectIt.effect(
  "falls through to the existing usage_limit failure when no alternate account has room",
  () =>
    Effect.gen(function* () {
      const harness = makeUsageLimitFailoverHarness({
        openUsageLimitInstances: new Set([ProviderInstanceId.make("codex-account-a")]),
        accountsWithRoom: [
          { instanceId: ProviderInstanceId.make("codex-account-a"), model: "gpt-5.4" },
        ],
      });

      yield* harness.start;

      expect(harness.openedInstances).toEqual([harness.accountA]);
      expect(harness.startedTurns).toEqual([]);
      expect(harness.events.some((event) => event.type === "thread.provider-switched")).toBe(false);
      expect(harness.projection().runs[0]?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: { class: "usage_limit", code: "usage_limit_reached" },
        },
      ]);
    }),
);

effectIt.effect(
  "does not switch accounts on immediate usage_limit refusal when failoverLimitedThreads is false",
  () =>
    Effect.gen(function* () {
      const accountB = ProviderInstanceId.make("codex-account-b");
      const harness = makeUsageLimitFailoverHarness({
        failoverLimitedThreads: false,
        openUsageLimitInstances: new Set([ProviderInstanceId.make("codex-account-a")]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
      });

      yield* harness.start;

      expect(harness.accountsWithRoom).not.toHaveBeenCalled();
      expect(harness.openedInstances).toEqual([harness.accountA]);
      expect(harness.startedTurns).toEqual([]);
      expect(harness.events.some((event) => event.type === "thread.provider-switched")).toBe(false);
      expect(harness.projection().runs[0]?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: { class: "usage_limit", code: "usage_limit_reached" },
        },
      ]);
    }),
);

effectIt.effect(
  "settles unstarted background runs targeting allowBackground: false without opening a session, while interactive runs proceed",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const codexDriver = ProviderDriverKind.make("codex");

      const backgroundHarness = makeUsageLimitFailoverHarness({
        messageCreatedBy: "agent",
        messageCreationSource: "mcp",
        providerInstances: {
          [accountA]: { driver: codexDriver, enabled: true, allowBackground: false },
          [accountB]: { driver: codexDriver, enabled: true },
        },
      });
      yield* backgroundHarness.start;
      expect(backgroundHarness.openedInstances).toEqual([]);
      expect(backgroundHarness.startedTurns).toEqual([]);
      expect(backgroundHarness.projection().runs[0]?.status).toBe("failed");
      expect(backgroundHarness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          failure: { code: "provider_instance_background_disallowed" },
        },
      ]);

      const interactiveHarness = makeUsageLimitFailoverHarness({
        messageCreatedBy: "user",
        messageCreationSource: "web",
        providerInstances: {
          [accountA]: { driver: codexDriver, enabled: true, allowBackground: false },
          [accountB]: { driver: codexDriver, enabled: true },
        },
      });
      yield* interactiveHarness.start;
      expect(interactiveHarness.openedInstances).toEqual([accountA]);
      expect(interactiveHarness.startedTurns).toEqual([
        { instanceId: accountA, text: "Fix the parser bug" },
      ]);

      // In-run failover queries accountsWithRoom with background: true so reserved accounts are never chosen.
      const failoverHarness = makeUsageLimitFailoverHarness({
        openUsageLimitInstances: new Set([accountA]),
        accountsWithRoom: [{ instanceId: accountB, model: "gpt-5.4" }],
      });
      yield* failoverHarness.start;
      expect(failoverHarness.accountsWithRoom).toHaveBeenCalledWith(
        expect.objectContaining({ background: true }),
      );
    }),
);

effectIt.effect.each(["terminal", "command", "process start"] as const)(
  "blocks Windows staged setup deletion during turn start when %s is active inside the stage",
  (blocker) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-stage-admit-" }),
      );
      const workspaceRoot = path.join(root, "repo");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      const oldBranch = "feature/restore";
      const git = (cwd: string, args: string[]) =>
        driver.execute({ operation: "test.stageAdmit", cwd, args });
      yield* fs.makeDirectory(workspaceRoot);
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* fs.writeFileString(path.join(workspaceRoot, "tracked"), "original");
      yield* fs.writeFileString(path.join(workspaceRoot, ".gitignore"), ".t3/\nnode_modules/\n");
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "base"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", oldBranch, worktreePath]);
      const marker = "83c3b572-0640-4e21-bdc7-c24f84a7830c\n";
      yield* fs.makeDirectory(path.join(worktreePath, ".t3"));
      yield* fs.writeFileString(path.join(worktreePath, ".t3", "setup-done"), marker);
      yield* fs.makeDirectory(path.join(worktreePath, "node_modules"));
      yield* fs.writeFileString(path.join(worktreePath, "node_modules", "installed.js"), "module");
      const admin = gitOutputLine(
        (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).stdout,
      );
      const head = gitOutputLine((yield* git(worktreePath, ["rev-parse", "HEAD"])).stdout);
      yield* Effect.promise(async (signal) =>
        writeSetupProof(admin, path.join(admin, "pending-setup"), {
          root: await NodeFSP.realpath(workspaceRoot),
          checkout: setupFileStamp(
            await NodeFSP.lstat(path.join(worktreePath, ".git"), { bigint: true }),
          ),
          head,
          marker,
          ...(await sealSetupTrees(worktreePath, ["node_modules"], signal)),
          markerMetadataV1: await sealSetupMarkers(worktreePath, "setup-done", signal),
          links: [],
        }),
      );
      const stage = windowsRemovalStage(worktreePath);
      const harness = makeLocalCommandHarness({
        text: "Continue",
        nativeTurn: true,
        workspaceRoot,
        worktreesDir,
        worktreePath,
        fileSystem: fs,
        gitWorkflow,
        runSetup: () => Effect.succeed({ status: "no-script" as const }),
        ...(blocker === "terminal"
          ? { activeTerminalWorkspaces: [path.join(stage, "node_modules")] }
          : {}),
        ...(blocker === "command" ? { activeCommandCwds: [path.join(stage, "node_modules")] } : {}),
      });
      const stateDir = path.join(root, "state");
      const dbPath = yield* initOwnershipDb(stateDir);
      yield* queueWorktreeRelease({
        threadId: harness.projection().thread.id,
        runId: "finished",
        worktreePath,
        durableRef: "refs/heads/main",
        stateDir,
      });
      const queuedRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
      const contents = queuedRow!.requestJson!;
      const release = yield* decodeReleaseRequest(contents);
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "quarantined",
        releaseStage: "releasing",
      });
      const operation = "test.stageAdmit.prepare";
      const prepared = yield* prepareLinkedWorktreeRemoval({
        operation,
        cwd: workspaceRoot,
        worktreePath,
        force: false,
        release: { ...release, setupReceiptHash: releaseDigest(contents) },
        execute: driver.execute,
        awaitIndexRefresh: driver.awaitWorktreeIndexRefresh,
        run: (args) => driver.execute({ operation, cwd: workspaceRoot, args }),
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (target, options) =>
            target === path.join(stage, "node_modules", "installed.js")
              ? fs.remove(path.join(target, "locked"))
              : fs.remove(target, options),
        }),
      );
      yield* Effect.flip(prepared);
      expect(yield* fs.exists(path.join(stage, "node_modules", "installed.js"))).toBe(true);

      const startTurnOnWin = harness.start.pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      if (blocker === "process start") {
        const started = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        const fiber = yield* withWorkspaceProcessStart(
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(done))),
          [path.join(stage, "node_modules")],
        ).pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.forkScoped);
        yield* Deferred.await(started);
        yield* startTurnOnWin;
        yield* Deferred.succeed(done, undefined);
        yield* Fiber.join(fiber);
      } else {
        yield* startTurnOnWin;
      }

      expect(harness.open).toHaveBeenCalledTimes(0);
      expect(harness.startTurn).toHaveBeenCalledTimes(0);
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          status: "failed",
          title: "Couldn't recreate thread workspace",
          failure: {
            message: `Worktree removal was interrupted at ${worktreePath}. The existing checkout must be inspected before this thread can start.`,
          },
        },
      ]);
      expect(yield* fs.exists(path.join(stage, "node_modules", "installed.js"))).toBe(true);
      const blockedRow = yield* getWorkspaceInDatabase(dbPath, worktreePath);
      expect(blockedRow?.releaseStage).toBe("releasing");
      expect(blockedRow?.requestJson).toBe(contents);

      // Once the active blocker clears, a fresh turn start finishes the staged Windows removal.
      const unblocked = makeLocalCommandHarness({
        text: "Continue",
        nativeTurn: true,
        workspaceRoot,
        worktreesDir,
        worktreePath,
        fileSystem: fs,
        gitWorkflow,
        runSetup: () => Effect.succeed({ status: "no-script" as const }),
      });
      yield* unblocked.start.pipe(Effect.provideService(HostProcess.Platform, "win32"));
      expect(unblocked.open).toHaveBeenCalledTimes(1);
      expect(unblocked.startTurn).toHaveBeenCalledTimes(1);
      expect(yield* fs.exists(stage)).toBe(false);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(layerRealGit),
      Effect.scoped,
    ),
);

effectIt.effect(
  "recovers a missing registered checkout while a different sibling is staged unpinned on Windows",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-prune-pin-" });
      const workspaceRoot = path.join(root, "repo");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      const sibling = path.join(worktreesDir, "project", "sibling");
      const git = (cwd: string, args: string[]) =>
        driver.execute({ operation: "test.prunePin", cwd, args });
      yield* fs.makeDirectory(workspaceRoot);
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* fs.writeFileString(path.join(workspaceRoot, "tracked"), "original");
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "base"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "sibling", sibling]);

      // Delete A on disk while still registered; stage B unpinned.
      yield* removeFixtureDirectory(worktreePath);
      yield* fs.rename(sibling, windowsRemovalStage(sibling));

      const harness = makeLocalCommandHarness({
        text: "Continue",
        nativeTurn: true,
        workspaceRoot,
        worktreesDir,
        worktreePath,
        fileSystem: fs,
        gitWorkflow,
      });
      yield* harness.start.pipe(Effect.provideService(HostProcess.Platform, "win32"));

      expect(harness.open).toHaveBeenCalledTimes(1);
      expect(harness.startTurn).toHaveBeenCalledTimes(1);
      expect(yield* fs.exists(worktreePath)).toBe(true);
      const registered = (yield* git(workspaceRoot, ["worktree", "list", "--porcelain"])).stdout;
      expect(registered).toContain("branch refs/heads/feature/restore");
      expect(registered).toContain("branch refs/heads/sibling");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(layerRealGit),
      Effect.scoped,
    ),
);

effectIt.effect(
  "restores a released checkout from a checked-out project branch starting with '(' instead of origin/HEAD",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-paren-branch-" });
      const remoteRoot = path.join(root, "remote.git");
      const workspaceRoot = path.join(root, "repo");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "restore");
      const oldBranch = "feature/restore";
      const git = (cwd: string, args: string[]) =>
        driver.execute({ operation: "test.parenBranch", cwd, args });

      yield* fs.makeDirectory(remoteRoot);
      yield* git(remoteRoot, ["init", "--bare", "-b", "main"]);
      yield* fs.makeDirectory(workspaceRoot);
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
      yield* fs.writeFileString(path.join(workspaceRoot, "base.txt"), "delivered\n");
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "delivered"]);
      yield* git(workspaceRoot, ["remote", "add", "origin", remoteRoot]);
      yield* git(workspaceRoot, ["push", "-u", "origin", "main"]);
      yield* git(workspaceRoot, ["remote", "set-head", "origin", "main"]);

      // Create worktree at delivered commit, then advance origin/main and local (release) differently.
      yield* git(workspaceRoot, ["worktree", "add", "-b", oldBranch, worktreePath]);
      yield* git(workspaceRoot, ["checkout", "-b", "(release)"]);
      yield* fs.writeFileString(path.join(workspaceRoot, "tip.txt"), "from local (release)\n");
      yield* git(workspaceRoot, ["add", "tip.txt"]);
      yield* git(workspaceRoot, ["commit", "-m", "local paren branch tip"]);
      const localParenTip = gitOutputLine(
        (yield* git(workspaceRoot, ["rev-parse", "HEAD"])).stdout,
      );

      // Advance origin/main to a distinct commit that also contains the delivered commit.
      yield* git(workspaceRoot, ["checkout", "main"]);
      yield* fs.writeFileString(path.join(workspaceRoot, "tip.txt"), "from origin main\n");
      yield* git(workspaceRoot, ["add", "tip.txt"]);
      yield* git(workspaceRoot, ["commit", "-m", "origin main tip"]);
      yield* git(workspaceRoot, ["push", "origin", "main"]);
      yield* git(workspaceRoot, ["checkout", "(release)"]);

      const harness = makeLocalCommandHarness({
        text: "Continue",
        nativeTurn: true,
        workspaceRoot,
        worktreesDir,
        worktreePath,
        fileSystem: fs,
        gitWorkflow,
        runSetup: vi.fn(() => Effect.succeed({ status: "no-script" as const })),
      });
      const stateDir = path.join(root, "state");
      const dbPath = yield* initOwnershipDb(stateDir);
      yield* queueWorktreeRelease({
        threadId: harness.projection().thread.id,
        runId: "finished",
        worktreePath,
        durableRef: "refs/heads/(release)",
        stateDir,
      });
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath,
        state: "released",
        releaseStage: "released",
      });
      yield* git(workspaceRoot, ["worktree", "remove", "--force", worktreePath]);

      yield* harness.start;

      expect(harness.open).toHaveBeenCalledTimes(1);
      expect(harness.startTurn).toHaveBeenCalledTimes(1);
      expect(gitOutputLine((yield* git(worktreePath, ["rev-parse", "HEAD"])).stdout)).toBe(
        localParenTip,
      );
      expect(yield* fs.readFileString(path.join(worktreePath, "tip.txt"))).toBe(
        "from local (release)\n",
      );
    }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);

effectIt.effect(
  "AB#7416: manual named effort stays binding on confirmed pre-send option rejection and never retries or sends a prompt",
  () =>
    Effect.gen(function* () {
      const accountA = ProviderInstanceId.make("codex-account-a");
      const accountB = ProviderInstanceId.make("codex-account-b");
      const failoverLaunch = vi.fn<AccountRouting.AccountRouting["Service"]["failoverLaunch"]>(() =>
        Effect.succeed({
          selection: { instanceId: accountB, model: "gpt-6.2-astra" },
          failover: { reason: "usageLimit", crossProviderFrom: accountA },
        }),
      );
      const harness = makeUsageLimitFailoverHarness({
        prompt: "Binding named effort request",
        failoverLaunch,
        openNonLimitErrors: new Map([
          [
            accountA,
            new ProviderOptionSelectionError({
              model: "gemini-4-neon",
              optionId: "thought_level",
              value: "xhigh",
              reason: "rejected",
            }),
          ],
        ]),
      });

      yield* harness.start;

      expect(failoverLaunch).not.toHaveBeenCalled();
      expect(harness.openedInstances).toEqual([accountA]);
      expect(harness.startedTurns).toEqual([]);
      const errorItem = harness.projection().turnItems.find((item) => item.type === "error");
      expect(errorItem?.type === "error" ? errorItem.failure.code : undefined).toBe(
        OPTION_NOT_SUPPORTED_FAILURE_CODE,
      );
    }),
);
const pinnedHead = "a".repeat(40);

effectIt.effect.each([
  { label: "a checkout at another commit", worktreePath: "/tmp/review", head: "b".repeat(40) },
  { label: "no checkout of its own", worktreePath: undefined, head: pinnedHead },
] as const)("never starts a pinned reviewer with $label", ({ worktreePath, head }) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Review the commit",
      nativeTurn: true,
      delegatedChild: true,
      pinnedReviewHead: pinnedHead,
      ...(worktreePath === undefined ? {} : { worktreePath }),
      gitWorkflowMock: {
        currentBranch: () => Effect.succeed("feature/restore"),
        resolveCommit: () => Effect.succeed({ commitSha: head }),
      },
    });

    yield* harness.start;

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.settledRuns).toEqual(["failed"]);
  }),
);

effectIt.effect.each([
  { head: pinnedHead, starts: 1 },
  { head: "b".repeat(40), starts: 0 },
] as const)(
  "starts a linked environment's pinned reviewer only on a checkout at $head",
  ({ head, starts }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Review the commit",
        nativeTurn: true,
        linkedReviewHead: pinnedHead,
        worktreePath: "/tmp/review",
        gitWorkflowMock: {
          currentBranch: () => Effect.succeed("feature/restore"),
          resolveCommit: () => Effect.succeed({ commitSha: head }),
        },
      });

      yield* harness.start;

      expect(harness.startRootRun).toHaveBeenCalledTimes(starts);
      expect(harness.settledRuns).toEqual(starts === 1 ? [] : ["failed"]);
    }),
);

effectIt.effect("starts a pinned reviewer whose checkout is at the commit", () =>
  Effect.gen(function* () {
    const resolveCommit = vi.fn(() => Effect.succeed({ commitSha: pinnedHead }));
    const harness = makeLocalCommandHarness({
      text: "Review the commit",
      nativeTurn: true,
      delegatedChild: true,
      pinnedReviewHead: pinnedHead,
      worktreePath: "/tmp/review",
      gitWorkflowMock: {
        currentBranch: () => Effect.succeed("feature/restore"),
        resolveCommit,
      },
    });

    yield* harness.start;

    expect(resolveCommit).toHaveBeenCalledWith({ cwd: "/tmp/review", revision: "HEAD" });
    expect(harness.startRootRun).toHaveBeenCalledTimes(1);
  }),
);

effectIt.effect.each([
  { head: pinnedHead, dirty: false, starts: 1 },
  { head: "b".repeat(40), dirty: false, starts: 0 },
  { head: pinnedHead, dirty: true, starts: 0 },
])(
  "checks a shared review's target checkout before starting ($starts, dirty=$dirty)",
  ({ head, dirty, starts }) =>
    Effect.gen(function* () {
      const targetPath = "/tmp/review-target";
      const resolveCommit = vi.fn((_input: { cwd: string; revision: string }) =>
        Effect.succeed({ commitSha: head }),
      );
      const harness = makeLocalCommandHarness({
        text: "Review the commit",
        nativeTurn: true,
        delegatedChild: true,
        pinnedReviewHead: pinnedHead,
        pinnedReviewPath: targetPath,
        reviewCheckoutProblem: ({ path, head: expected }) =>
          resolveCommit({ cwd: path, revision: "HEAD" }).pipe(
            Effect.map(({ commitSha }) =>
              commitSha !== expected
                ? "The review target HEAD moved."
                : dirty
                  ? "Uncommitted tracked changes."
                  : null,
            ),
          ),
        worktreePath: "/tmp/coordinator",
        gitWorkflowMock: {
          currentBranch: () => Effect.succeed("feature/restore"),
          resolveCommit,
        },
      });

      yield* harness.start;

      expect(resolveCommit).toHaveBeenCalledWith({ cwd: targetPath, revision: "HEAD" });
      expect(harness.startRootRun).toHaveBeenCalledTimes(starts);
    }),
);

effectIt.effect("refuses an isolated targeted review when its own checkout has moved", () =>
  Effect.gen(function* () {
    const targetPath = "/tmp/review-target";
    const worktreePath = "/tmp/reviewer";
    const resolveCommit = vi.fn(({ cwd }: { cwd: string }) =>
      Effect.succeed({ commitSha: cwd === targetPath ? pinnedHead : "d".repeat(40) }),
    );
    const harness = makeLocalCommandHarness({
      text: "Review the commit",
      nativeTurn: true,
      delegatedChild: true,
      pinnedReviewHead: pinnedHead,
      pinnedReviewPath: targetPath,
      pinnedReviewWorktree: true,
      worktreePath,
      gitWorkflowMock: {
        currentBranch: () => Effect.succeed("feature/restore"),
        resolveCommit,
      },
    });

    yield* harness.start;

    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(resolveCommit).toHaveBeenCalledWith({ cwd: worktreePath, revision: "HEAD" });
    expect(harness.settledRuns).toEqual(["failed"]);
  }),
);

effectIt.effect.each(["missing", "leftover"] as const)(
  "recovers a %s managed worktree with branch null from the project recreate base",
  (state) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-branchless-restore-" }),
      );
      const workspaceRoot = path.join(root, "project");
      const worktreesDir = path.join(root, "worktrees");
      const worktreePath = path.join(worktreesDir, "project", "feat-branchless");
      const git = (cwd: string, args: string[]) =>
        driver.execute({ operation: "test.branchlessRestore", cwd, args });

      yield* fs.makeDirectory(workspaceRoot, { recursive: true });
      yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.test"]);
      yield* fs.writeFileString(path.join(workspaceRoot, "tracked.txt"), "base content\n");
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "base"]);
      const baseSha = (yield* git(workspaceRoot, ["rev-parse", "HEAD"])).stdout.trim();

      if (state === "leftover") {
        yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
      }

      const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
      const harness = makeLocalCommandHarness({
        text: "Continue",
        nativeTurn: true,
        requireWorkspaceOnOpen: true,
        branch: null,
        worktreesDir,
        worktreePath,
        workspaceRoot,
        fileSystem: fs,
        gitWorkflow,
        runSetup,
      });

      yield* harness.start;

      expect(yield* fs.exists(path.join(worktreePath, "tracked.txt"))).toBe(true);
      expect((yield* git(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(baseSha);
      expect(yield* gitWorkflow.currentBranch(worktreePath)).toBeNull();
      expect(runSetup).toHaveBeenCalledTimes(1);
      expect(harness.open).toHaveBeenCalledTimes(1);
      expect(harness.startTurn).toHaveBeenCalledTimes(1);
      expect(harness.settledRuns).toEqual([]);
    }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);

effectIt.effect.each(["read-only", "release-receipt"] as const)(
  "respects %s guard when a branchless managed worktree is missing",
  (guard) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-branchless-guard-" }),
      );
      const worktreesDir = path.join(root, "worktrees");
      const stateDir = path.join(root, "state");
      const worktreePath = path.join(worktreesDir, "project", "feat-guarded");
      yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });

      const createWorktree = vi.fn(() => Effect.succeed({} as never));
      const harness = makeLocalCommandHarness({
        text: "Continue",
        nativeTurn: true,
        requireWorkspaceOnOpen: true,
        branch: null,
        worktreesDir,
        stateDir,
        worktreePath,
        fileSystem: fs,
        realGuard: true,
        gitWorkflowMock: {
          pruneWorktrees: () => Effect.void,
          createWorktree,
          currentBranch: () => Effect.succeed("main"),
          hasCommit: () => Effect.succeed(true),
          resolveCommit: () => Effect.succeed({ commitSha: "a".repeat(40) }),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
        },
      });

      if (guard === "read-only") {
        const projection = harness.projection();
        harness.setProjection({
          ...projection,
          thread: {
            ...projection.thread,
            guestShare: {
              id: GuestShareId.make("share-branchless-ro"),
              host: "example.test",
              access: "read-only",
              createdAt: "2026-09-04T11:00:00Z",
              expiresAt: "2026-09-04T13:00:00Z",
              guestName: "Guest",
              messages: [],
            },
          },
        });
      } else {
        const dbPath = yield* initOwnershipDb(stateDir);
        yield* seedReleaseStageInDatabase(dbPath, {
          worktreePath,
          state: "released",
          releaseStage: "released",
          request: {
            threadId: ThreadId.make("other-owner"),
            runId: RunId.make("finished"),
            worktreePath,
            branch: "other-branch",
            durableRef: "refs/heads/main",
            head: "1".repeat(40),
            identity: "1/2/3/4",
          },
        });
      }

      yield* harness.start;

      expect(createWorktree).not.toHaveBeenCalled();
      expect(harness.open).not.toHaveBeenCalled();
      expect(yield* fs.exists(worktreePath)).toBe(false);
      expect(harness.settledRuns).toEqual(["failed"]);
      const errorItem = harness.projection().turnItems.find((item) => item.type === "error");
      expect(errorItem?.type).toBe("error");
      if (guard === "read-only") {
        expect(errorItem?.title).toBe("Workspace needs recovery");
      } else {
        expect(errorItem?.title).toBe("Couldn't recreate thread workspace");
      }
    }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);

effectIt.effect(
  "still fails with ProviderWorkspaceMissingError when a non-managed branchless directory is missing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-unmanaged-missing-" }),
      );
      const worktreesDir = path.join(root, "worktrees");
      const missingUnmanagedPath = path.join(root, "outside", "deleted-folder");
      const createWorktree = vi.fn(() => Effect.succeed({} as never));
      const harness = makeLocalCommandHarness({
        text: "Continue",
        nativeTurn: true,
        requireWorkspaceOnOpen: true,
        branch: null,
        worktreesDir,
        worktreePath: missingUnmanagedPath,
        workspaceRoot: path.join(root, "project"),
        fileSystem: fs,
        gitWorkflowMock: {
          pruneWorktrees: () => Effect.void,
          createWorktree,
        },
      });

      yield* harness.start;

      expect(createWorktree).not.toHaveBeenCalled();
      expect(yield* fs.exists(missingUnmanagedPath)).toBe(false);
      expect(harness.open).toHaveBeenCalledTimes(1);
      expect(harness.startTurn).not.toHaveBeenCalled();
      expect(harness.settledRuns).toEqual(["failed"]);
      const errorItem = harness.projection().turnItems.find((item) => item.type === "error");
      expect(errorItem).toMatchObject({
        type: "error",
        failure: {
          message: `This thread's workspace folder no longer exists or is not a directory: ${missingUnmanagedPath}. Restore the folder at this path before retrying.`,
        },
      });
    }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);
