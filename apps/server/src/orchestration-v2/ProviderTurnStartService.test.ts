import * as NodeOS from "node:os";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextHandoffId,
  ContextTransferId,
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
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { expect, vi } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  layerThreadWorktreeRestore,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { layerNoTaskFolders, layerRealGit } from "./ProviderTurnStartService.testkit.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
// fs.realpath applies `..` and `.` before following symlinks.
const normalize = (target: string) => {
  const parts: Array<string> = [];
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
};
const layerWorktreeLocation = (worktreesDir = managedWorktreesDir) =>
  Layer.mergeAll(
    Path.layer,
    NodeCrypto.layer,
    Layer.mock(ServerConfig.ServerConfig)({
      worktreesDir,
      stateDir: "/tmp/provider-turn-start-state",
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest(),
  );

effectIt.effect("hands a checkout left by a failed recreate to the next restore for setup", () => {
  const worktreePath = `${managedWorktreesDir}/project/feature-restore`;
  let checkedOut = false;
  const pendingSetupMarkers = new Set<string>();
  const createWorktree = vi.fn(() => {
    checkedOut = true;
    return Effect.fail(
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: "/tmp/provider-turn-start-project",
        detail: "git worktree add failed: the post-checkout hook failed",
      }),
    );
  });
  return Effect.gen(function* () {
    const { restore, pendingSetup, setupDone } = yield* ThreadWorktreeRestore;
    const projectId = ProjectId.make("project_failed_hook_restore");
    const retry = {
      id: ThreadId.make("thread_failed_hook_restore"),
      projectId,
      worktreePath,
      branch: "feature/restore",
    };
    const failed = yield* restore(retry).pipe(Effect.flip);
    expect(failed._tag).toBe("WorktreeRecreateError");
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    // The kept checkout is reused, never removed or created again.
    yield* restore(retry);
    expect(createWorktree).toHaveBeenCalledTimes(1);
    expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
    yield* setupDone(worktreePath);
    yield* restore(retry);
    expect(yield* pendingSetup({ projectId, worktreePath })).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadWorktreeRestore.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerNoTaskFolders,
            Layer.succeed(FileSystem.FileSystem, {
              exists: (target: string) =>
                Effect.sync(() =>
                  target.startsWith(worktreePath) ? checkedOut : pendingSetupMarkers.has(target),
                ),
              realPath: (target: string) => Effect.succeed(normalize(target)),
              readFileString: (target: string) =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: target,
                  }),
                ),
              readLink: (target: string) =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readLink",
                    pathOrDescriptor: target,
                  }),
                ),
              makeDirectory: () => Effect.void,
              writeFileString: (target: string) =>
                Effect.sync(() => pendingSetupMarkers.add(target)),
              remove: (target: string) => Effect.sync(() => pendingSetupMarkers.delete(target)),
            } as never),
            layerWorktreeLocation(),
            Layer.mock(GitWorkflow.GitWorkflowService)({
              repositoryRoot: (cwd) => Effect.succeed(cwd),
              pruneWorktrees: () => Effect.void,
              createWorktree,
              findSavedWorktreeHead: () =>
                Effect.succeed({ refName: "feature/restore", savedRef: null } as never),
              localBranchExists: () => Effect.succeed(true),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/tmp/provider-turn-start-project",
                  trackedFolders: [],
                } as never),
            }),
          ),
        ),
      ),
    ),
  );
});

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly manualContinuation?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly nativeGoals?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly exposesNativeTurnId?: boolean;
  readonly goalDriver?: "opencode" | "antigravity";
  readonly worktreePath?: string;
  readonly worktreesDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly recreatedBeforeDispatch?: boolean;
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  /** Automated messages that joined this queued turn when it started. */
  readonly riders?: ReadonlyArray<string>;
  readonly createdBy?: "agent" | "system";
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  readonly ensureThreadFailure?: unknown;
  readonly historyReadFailureAfterFallback?: unknown;
  /**
   * Resumes a thread that has a native ref and a handoff its last turn sent but did not record
   * as delivered, as a restart between the two leaves it. `inject` gives the session native
   * history injection; without it the handoff went inline, in the message text.
   */
  readonly pendingHandoff?: { readonly inject: boolean };
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterError;
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  readonly failReadsAfterRunning?: boolean;
  /**
   * Starts a real provider turn whose text `deliveredTexts` records, in a temporary directory.
   * `earlierTurn` gives the native conversation one accepted turn already.
   */
  readonly deliverTurn?: { readonly earlierTurn: boolean };
  readonly missingProviderSession?: boolean;
  readonly recoveryReadFailure?: string;
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly differentThread?: boolean;
    readonly liveSession?: boolean;
    readonly interruptFailure?: boolean;
    readonly interruptCurrentRun?: boolean;
    /** Puts the running turn on an attempt a steering restart superseded. */
    readonly supersededTurn?: boolean;
  };
  /**
   * Run 1 completed and run 2 was rolled back; rollback replaced the native session with a fresh
   * one holding none of the kept turns, and the provider cannot roll its conversation back.
   */
  readonly recoveryAfterRollback?: boolean;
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
    readonly switchedProvider?: boolean;
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
}) {
  const settledRuns: Array<string> = [];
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
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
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
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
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
      ...(input.riders ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`rider-message-${index}`),
        text,
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
      })),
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
    turnItems: [],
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
  if (
    "historyReadFailureAfterFallback" in input ||
    "resumeFailure" in input ||
    input.pendingHandoff !== undefined
  ) {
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
      contextHandoffs:
        input.pendingHandoff === undefined
          ? []
          : [
              {
                id: ContextHandoffId.make("handoff-sent-before-restart"),
                threadId,
                targetRunId: RunId.make("run-before-restart"),
                fromProviderThreadIds: [providerThreadId],
                toProviderThreadId: providerThreadId,
                coveredRunOrdinals: { from: 1, to: 1 },
                strategy: "delta_since_target_last_seen",
                status: "ready",
                summaryMessageId: null,
                summaryText: "",
                createdByProviderInstanceId: null,
                delivery: {
                  nativeThreadId: nativeThreadRef.nativeId,
                  status: "pending",
                  itemIds: [],
                },
                createdAt: now,
                updatedAt: now,
              },
            ],
    };
  }
  if (input.deliverTurn?.earlierTurn === true) {
    const earlierRunId = RunId.make("run-earlier-native-turn");
    const earlierAttemptId = RunAttemptId.make("attempt-earlier-native-turn");
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-cloud-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: earlierRunId,
          ordinal: 1,
          status: "completed",
          activeAttemptId: earlierAttemptId,
        },
        ...projection.runs,
      ],
      attempts: [
        {
          ...projection.attempts[0]!,
          id: earlierAttemptId,
          runId: earlierRunId,
          status: "completed",
          nativeThreadId: nativeThreadRef.nativeId,
        },
        ...projection.attempts,
      ],
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
      providerTurns: [
        {
          id: ProviderTurnId.make("provider-turn-earlier-native-turn"),
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: earlierAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      ],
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
    };
  }
  const deliveredTexts: Array<string> = [];
  const resumedNativeIds: Array<string> = [];
  let recoveryHistoryItems: Array<OrchestrationV2TurnItem> = [];
  if (input.recoveryAfterRollback === true) {
    const priorSpecs = [
      { ordinal: 1, status: "completed" as const },
      { ordinal: 2, status: "rolled_back" as const },
    ];
    const priors = priorSpecs.map((spec) => {
      const priorRunId = RunId.make(`recovery-run-${spec.ordinal}`);
      const priorAttemptId = RunAttemptId.make(`recovery-attempt-${spec.ordinal}`);
      const priorRootNodeId = NodeId.make(`recovery-root-${spec.ordinal}`);
      const priorMessageId = MessageId.make(`recovery-message-${spec.ordinal}`);
      const priorText =
        spec.status === "completed"
          ? `Kept request ${spec.ordinal}`
          : `Rolled back request ${spec.ordinal}`;
      return {
        run: {
          ...run,
          id: priorRunId,
          ordinal: spec.ordinal,
          userMessageId: priorMessageId,
          rootNodeId: priorRootNodeId,
          activeAttemptId: priorAttemptId,
          status: spec.status,
          startedAt: now,
          completedAt: now,
        },
        attempt: {
          ...projection.attempts[0]!,
          id: priorAttemptId,
          runId: priorRunId,
          rootNodeId: priorRootNodeId,
          attemptOrdinal: 1,
          providerTurnId: null,
          status: "completed" as const,
          nativeThreadId: "pre-rollback-native-session",
          startedAt: now,
          completedAt: now,
        },
        turn: {
          id: ProviderTurnId.make(`recovery-turn-${spec.ordinal}`),
          providerThreadId,
          nodeId: priorRootNodeId,
          runAttemptId: priorAttemptId,
          nativeTurnRef: {
            driver: providerThread.driver,
            nativeId: `pre-rollback-turn-${spec.ordinal}`,
            strength: "strong" as const,
          },
          ordinal: spec.ordinal,
          status: "completed" as const,
          startedAt: now,
          completedAt: now,
        },
        message: {
          ...message,
          id: priorMessageId,
          runId: priorRunId,
          nodeId: priorRootNodeId,
          text: priorText,
        },
        item: {
          id: TurnItemId.make(`recovery-item-${spec.ordinal}`),
          threadId,
          runId: priorRunId,
          nodeId: priorRootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: spec.ordinal * 1_000_000 + 1,
          status: "completed" as const,
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          createdBy: "user" as const,
          creationSource: "server" as const,
          type: "user_message" as const,
          messageId: priorMessageId,
          inputIntent: "turn_start" as const,
          text: priorText,
          attachments: [],
        } satisfies OrchestrationV2TurnItem,
      };
    });
    recoveryHistoryItems = priors.map((prior) => prior.item);
    projection = {
      ...projection,
      runs: [...priors.map((prior) => prior.run), { ...run, ordinal: 3 }],
      messages: [...priors.map((prior) => prior.message), ...projection.messages],
      attempts: [...priors.map((prior) => prior.attempt), ...projection.attempts],
      providerThreads: [
        {
          ...providerThread,
          status: "idle" as const,
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "replacement-native-session",
            strength: "strong" as const,
          },
          nativeMetadata: { itemIdentityVersion: 2 },
        },
      ],
      providerTurns: priors.map((prior) => prior.turn),
      turnItems: recoveryHistoryItems,
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterInterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause: "provider interrupt failed",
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
      ...CodexProviderCapabilities,
      threads: {
        ...CodexProviderCapabilities.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilities.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilities.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilities.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
      checkpointing: {
        ...CodexProviderCapabilities.checkpointing,
        providerCanRollbackConversation:
          input.recoveryAfterRollback === true
            ? false
            : CodexProviderCapabilities.checkpointing.providerCanRollbackConversation,
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread: (resume: { readonly providerThread: typeof providerThread }) =>
      input.pendingHandoff === undefined
        ? Effect.fail(
            input.resumeFailure ??
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver: providerThread.driver,
                providerSessionId,
                cause: "native thread is gone",
              }),
          )
        : Effect.sync(() => {
            resumedNativeIds.push(resume.providerThread.nativeThreadRef?.nativeId ?? "none");
            return resume.providerThread;
          }),
    ensureThread: fallbackEnsureThread,
    ...(input.pendingHandoff?.inject ? { injectHistory: () => Effect.succeed(true) } : {}),
  };
  const deliverySession = {
    driver: providerThread.driver,
    providerSession: {
      id: providerSessionId,
      driver: providerThread.driver,
      providerInstanceId: newInstanceId,
      status: "ready",
      cwd: NodeOS.tmpdir(),
      model: null,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
    ensureThread: () => Effect.succeed(providerThread),
    resumeThread: (resume: { readonly providerThread: typeof providerThread }) =>
      Effect.succeed(resume.providerThread),
    startTurn: (turn: { readonly message: { readonly text: string } }) =>
      Effect.sync(() => {
        deliveredTexts.push(turn.message.text);
      }),
  };
  const startTurn = vi.fn((_turn: ProviderAdapter.ProviderAdapterTurnInput) => Effect.void);
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterSessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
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
      : (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
          startTurn(ProviderAdapter.resumeTurnInput(input)),
  };
  const open = vi.fn(() =>
    input.deliverTurn !== undefined
      ? Effect.succeed(deliverySession as never)
      : input.sideChat !== undefined
        ? Effect.succeed(sideChatSession as never)
        : input.interruptOpen === true
          ? Effect.interrupt
          : "historyReadFailureAfterFallback" in input ||
              "resumeFailure" in input ||
              input.pendingHandoff !== undefined
            ? Effect.succeed(resumeFallbackSession as never)
            : "ensureThreadFailure" in input
              ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
              : "openFailure" in input
                ? Effect.sync(() => {
                    if (input.interruptRunBeforeOpenFailure === true) interruptRun();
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
                  : input.recoveryAfterRollback === true
                    ? Effect.succeed({
                        driver: providerThread.driver,
                        providerSession,
                        ensureThread: () => Effect.succeed(projection.providerThreads[0]!),
                        resumeThread: () => Effect.succeed(projection.providerThreads[0]!),
                        startTurn,
                        resumeTurn: (resumeInput: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                          startTurn(ProviderAdapter.resumeTurnInput(resumeInput)),
                      } as never)
                    : Effect.die("A local command must not open a native session."),
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.deliverTurn !== undefined ||
    input.sideChat !== undefined ||
    input.recoveryAfterRollback === true
      ? (runInput.resume
          ? runInput.session.resumeTurn!({
              ...runInput,
              messageId: runInput.message.messageId,
            } as never)
          : runInput.session.startTurn(runInput as never)
        ).pipe(Effect.orDie)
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
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        cwd:
          thread.worktreePath ??
          (input.deliverTurn === undefined ? "/tmp/native-account-command" : NodeOS.tmpdir()),
        runtimeMode: thread.runtimeMode,
      } as never),
  );
  const updateWorktreeSubmodules = vi.fn<
    GitWorkflow.GitWorkflowService["Service"]["updateWorktreeSubmodules"]
  >(() => Effect.void);
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(id === parentThreadId ? parentRecords : projection),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.pendingHandoff !== undefined
      ? Effect.succeed({
          id: ContextHandoffId.make("handoff-after-fallback"),
          threadId,
          targetRunId: handoff.targetRunId,
          fromProviderThreadIds: handoff.fromProviderThreadIds,
          toProviderThreadId: handoff.toProviderThreadId,
          coveredRunOrdinals: handoff.coveredRunOrdinals,
          strategy: handoff.strategy,
          status: "ready",
          summaryMessageId: null,
          summaryText: "",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
        })
      : input.sideChat?.nativeForkFrom === undefined && input.recoveryAfterRollback !== true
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
      routableSubagents: (projection.subagents ?? [])
        .filter(
          (subagent) => subagent.origin === "provider_native" && subagent.status === "completed",
        )
        .map(({ childThreadId, providerThreadId }) => ({
          childThreadId,
          providerThreadId,
        })),
      omittedCompletedRuns: false,
      hasConversation: projection.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
      ),
    }),
  );
  const getInheritedBackgroundTurnItems = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"]
  >((params) =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : Effect.as(
          failReadIfRunning,
          RunExecutionService.selectInheritedBackgroundTurnItems({
            threadId: params.threadId,
            currentProviderThreadId: params.currentProviderThreadId,
            currentRunOrdinal: params.currentRunOrdinal,
            runs: projection.runs,
            turnItems: projection.turnItems,
          }),
        ),
  );
  const getThread = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThread"]>(() =>
    Effect.as(failReadIfRunning, projection.thread),
  );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  const recreatedBeforeDispatch = { pending: input.recreatedBeforeDispatch === true };
  const markSetupPending = vi.fn(() => Effect.void);
  const setupDone = vi.fn<ThreadWorktreeRestore["Service"]["setupDone"]>(() => Effect.void);
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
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
        BackgroundCompactionService.layer,
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
          allocate: () => Effect.succeed(run.ordinal * 100 - 1),
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending,
          setupDone,
          runSetupOnce: (_worktreePath, setup) => setup,
          pendingSetup: () =>
            Effect.sync(() => {
              if (!recreatedBeforeDispatch.pending || input.worktreePath === undefined) return;
              recreatedBeforeDispatch.pending = false;
              return {
                project: {
                  workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
                  trackedFolders: [],
                } as never,
                worktreePath: input.worktreePath,
              };
            }),
        }),
        layerWorktreeLocation(input.worktreesDir),
        layerNoTaskFolders,
        input.fileSystem === undefined
          ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        input.gitWorkflow === undefined
          ? Layer.mock(GitWorkflow.GitWorkflowService)({
              repositoryRoot: (cwd) => Effect.succeed(cwd),
              pruneWorktrees: () => Effect.void,
              localBranchExists: () => Effect.succeed(true),
              createWorktree,
              updateWorktreeSubmodules,
            })
          : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
              trackedFolders: [],
            } as never),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
              trackedFolders: [],
            } as never),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getProviderWakeUpIds: () => Effect.succeed(new Set()),
          getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((run) => run.id)),
          getProviderSwitchHistory: (_threadId, runIds) =>
            Effect.sync(() =>
              projection.turnItems.filter(
                (item) => runIds === undefined || runIds.includes(item.runId),
              ),
            ),
          getThreadRecords,
          getTurnStartContext,
          getTurnItem: () => Effect.succeed(null),
          getInheritedBackgroundTurnItems,
          getThread,
          getRun,
          getTurnStartHistory: () =>
            input.recoveryAfterRollback === true
              ? Effect.succeed(recoveryHistoryItems)
              : input.pendingHandoff === undefined &&
                  input.deliverTurn === undefined &&
                  input.sideChat === undefined &&
                  input.previousTurn === undefined
                ? Effect.fail(
                    new ProjectionStore.ProjectionStoreReadError({
                      threadId,
                      cause: input.historyReadFailureAfterFallback,
                    }),
                  )
                : Effect.succeed([]),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          forgetLoadedProviderThread: () => Effect.void,
          get: () =>
            Effect.succeed(
              input.previousTurn?.liveSession === false
                ? Option.none()
                : Option.some({
                    driver: providerThread.driver,
                    providerSessionId,
                    interruptTurn,
                  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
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
    getThreadRecords,
    getTurnStartContext,
    getInheritedBackgroundTurnItems,
    getThread,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    updateWorktreeSubmodules,
    markSetupPending,
    setupDone,
    open,
    deliveredTexts,
    resumedNativeIds,
    fallbackEnsureThread,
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
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
  };
}

effectIt.effect("recreates a kept branch's worktree when local branch names pass 1 MB", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const { worktreesDir } = yield* ServerConfig.ServerConfig;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-recreate-repo-",
    });
    const worktreePath = path.join(worktreesDir, "project", "restore");
    const git = (cwd: string, args: ReadonlyArray<string>, stdin?: string) =>
      driver
        .execute({
          operation: "test.worktreeRecovery",
          cwd,
          args,
          ...(stdin === undefined ? {} : { stdin }),
        })
        .pipe(Effect.map((result) => result.stdout.trim()));
    yield* git(workspaceRoot, ["init", "-b", "main"]);
    yield* git(workspaceRoot, ["config", "user.name", "Test"]);
    yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
    yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "base"]);
    yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
    yield* git(worktreePath, ["commit", "--allow-empty", "-m", "thread tip"]);
    const threadTip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
    const defaultGitOutputLimitBytes = 1_000_000;
    const branchPadding = "x".repeat(220);
    const branchCount =
      Math.ceil(defaultGitOutputLimitBytes / `bulk-0000-${branchPadding}\n`.length) + 1;
    yield* git(
      workspaceRoot,
      ["update-ref", "--stdin"],
      Array.from(
        { length: branchCount },
        (_, index) =>
          `create refs/heads/bulk-${String(index).padStart(4, "0")}-${branchPadding} ${threadTip}\n`,
      ).join(""),
    );
    yield* fileSystem.remove(worktreePath, { recursive: true });

    yield* Effect.flatMap(ThreadWorktreeRestore, ({ restore }) =>
      restore({
        id: ThreadId.make("thread_bulk_branches_restore"),
        projectId: ProjectId.make("project_bulk_branches_restore"),
        worktreePath,
        branch: "feature/restore",
      }),
    ).pipe(
      Effect.provide(
        layerThreadWorktreeRestore.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerNoTaskFolders,
              ServerSettings.layerTest(),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome({ workspaceRoot } as never),
              }),
            ),
          ),
        ),
      ),
    );

    expect(yield* git(worktreePath, ["branch", "--show-current"])).toBe("feature/restore");
    expect(yield* git(worktreePath, ["rev-parse", "HEAD"])).toBe(threadTip);
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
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

effectIt.effect(
  "resumes the native session after a restart left an inline handoff unconfirmed",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        pendingHandoff: { inject: false },
      });

      yield* harness.start.pipe(Effect.exit);

      expect(harness.resumedNativeIds).toEqual(["native-resume-thread"]);
      expect(harness.projection().contextTransfers.map((transfer) => transfer.type)).not.toContain(
        "provider_handoff",
      );
    }),
);

effectIt.effect(
  "starts a fresh native session, and says so, when injected history may have half landed before a restart",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        pendingHandoff: { inject: true },
      });

      yield* harness.start.pipe(Effect.exit);

      expect(harness.resumedNativeIds).toEqual([]);
      expect(
        harness
          .projection()
          .turnItems.flatMap((item) =>
            item.type === "system_notice" ? [[item.title, item.message]] : [],
          ),
      ).toEqual([
        [
          "New agent session",
          "The agent's previous session could not be resumed, so it started a new one with this chat's history handed over. Details it held only in memory, such as files it read, may need to be read again.",
        ],
      ]);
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

effectIt.effect(
  "tells a cloud box's agent about forks when a new provider session starts, even mid-conversation",
  () =>
    Effect.gen(function* () {
      const onBox = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(HostProcess.Environment, { T3CODE_USAGE_HOST_ID: "request-1" }),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
      const first = makeLocalCommandHarness({
        text: "Run the evals",
        deliverTurn: { earlierTurn: false },
      });
      const later = makeLocalCommandHarness({
        text: "Run the evals",
        deliverTurn: { earlierTurn: true },
      });

      yield* onBox(first.start);
      yield* onBox(later.start);

      expect(first.deliveredTexts).toHaveLength(1);
      expect(first.deliveredTexts[0]).toMatch(
        /Note: you are on a cloud machine used only by this chat \(\d+ CPUs, .* `t3 fork-exec -- <command>`.* use t3_fork_run; .*\n\nUser message:\nRun the evals$/s,
      );
      expect(later.deliveredTexts).toHaveLength(1);
      expect(later.deliveredTexts[0]).toMatch(
        /Note: you are on a cloud machine used only by this chat \(\d+ CPUs, .* `t3 fork-exec -- <command>`.* use t3_fork_run; .*\n\nUser message:\nRun the evals$/s,
      );
    }),
);

effectIt.effect("sends the automated messages that joined a queued turn with its prompt", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Check the deploy",
      riders: ["Delegated task finished", "ALARM: queue depth high"],
      deliverTurn: { earlierTurn: false },
    });

    yield* harness.start;

    expect(harness.deliveredTexts).toHaveLength(1);
    const toolNote =
      "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";
    expect(harness.deliveredTexts[0]).toContain(
      `Check the deploy\n\n${toolNote}\n\nDelegated task finished\n\n${toolNote}\n\nALARM: queue depth high`,
    );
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
